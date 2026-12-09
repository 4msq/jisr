import { DateTime } from 'luxon';
import { expandTasksInRange, formatTime12Ar, type PcAlertDto } from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { newId } from '../crypto.js';
import {
  dispatchFreeInteractiveCall,
  getFreeCallSettings,
  hasExternalFreeCallConfigured,
} from '../calls/freeCallProvider.js';
import { rowToTaskRecord, type RawTaskRow } from '../routes/tasks.js';

export class ProactiveJarvisScheduler {
  private timer: NodeJS.Timeout | null = null;
  private announcedKeys = new Set<string>();

  constructor(
    private db: Db,
    private hub: WsHub,
    private push: PushService,
    private now: () => Date = () => new Date(),
    private config?: ServerConfig
  ) {}

  start() {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, 60_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    let accounts: Array<{ id: string; timezone: string }>;
    try {
      accounts = this.db.prepare('SELECT id, timezone FROM accounts').all() as Array<{
        id: string;
        timezone: string;
      }>;
    } catch {
      return;
    }

    const nowMs = this.now().getTime();
    for (const acc of accounts) {
      const tz = acc.timezone || 'Asia/Riyadh';
      const nowDt = DateTime.fromMillis(nowMs).setZone(tz);
      const todayIso = nowDt.toISODate();
      if (!todayIso) continue;

      const rows = this.db
        .prepare(`SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL AND status = 'todo'`)
        .all(acc.id) as unknown as RawTaskRow[];
      const tasks = rows.map(rowToTaskRecord);
      const occs = expandTasksInRange(tasks, todayIso, todayIso);

      for (const occ of occs) {
        if (!occ.startTime) continue;
        const [hh, mm] = occ.startTime.split(':').map(Number);
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
        const startDt = nowDt.set({ hour: hh, minute: mm, second: 0, millisecond: 0 });
        const diffMin = Math.round((startDt.toMillis() - nowMs) / 60_000);
        if (diffMin >= 12 && diffMin <= 16) {
          const dedupKey = `${acc.id}:${occ.task.id}:${todayIso}:${occ.startTime}`;
          if (this.announcedKeys.has(dedupKey)) continue;
          this.announcedKeys.add(dedupKey);
          if (this.announcedKeys.size > 500) {
            const first = this.announcedKeys.values().next().value;
            if (first) this.announcedKeys.delete(first);
          }

          const alertId = newId();
          const nowIso = new Date(nowMs).toISOString();
          const title = `تذكير استباقي: ${occ.task.title}`;
          const body = `ترى عندك «${occ.task.title}» بعد ${diffMin} دقيقة (الساعة ${formatTime12Ar(occ.startTime)}).`;

          this.db
            .prepare(
              `INSERT INTO pc_alerts (id, account_id, desktop_id, desktop_name, kind, severity, title, body, read_at, created_at)
               VALUES (?, ?, 'jarvis', 'جسر', 'meeting_soon', 'info', ?, ?, NULL, ?)`
            )
            .run(alertId, acc.id, title, body, nowIso);

          const alert: PcAlertDto = {
            id: alertId,
            accountId: acc.id,
            desktopId: 'jarvis',
            desktopName: 'جسر',
            kind: 'meeting_soon',
            severity: 'info',
            title,
            body,
            readAt: null,
            createdAt: nowIso,
          };

          this.hub.sendToAccountAllDevices(acc.id, { type: 'pc.alert', alert });
          const freeCfg = this.config ? getFreeCallSettings(this.config) : null;
          if (this.config && freeCfg && freeCfg.enableForAlerts && hasExternalFreeCallConfigured(freeCfg)) {
            void dispatchFreeInteractiveCall({
              accountId: acc.id,
              topic: `${occ.task.title} بعد ${diffMin} دقيقة (الساعة ${formatTime12Ar(occ.startTime)})`,
              spokenMessage: body,
              reason: 'alert',
              config: this.config,
              hub: this.hub,
              push: this.push,
            }).catch(() => {});
          } else {
            void this.push
              .sendToAccountPhones(acc.id, {
                title: `جسر · ${title}`,
                body,
                url: `/?autocall=1&topic=${encodeURIComponent(body.slice(0, 180))}&reason=alert`,
              })
              .catch(() => {});
          }
        }
      }
    }
  }
}

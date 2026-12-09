import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  JisrPersonaMode,
  PcAlertDto,
  SmartTriggerEvent,
  SmartTriggerRuleDto,
} from '@jisr/shared';
import type { Db } from '../db.js';
import { DATA_DIR, type ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import { dispatchFreeInteractiveCall } from '../calls/freeCallProvider.js';
import { startBackgroundMission } from '../assistant/missionRunner.js';

interface StoredTriggerProfile {
  personaMode: JisrPersonaMode;
  triggers: SmartTriggerRuleDto[];
}

const DEFAULT_TRIGGERS: SmartTriggerRuleDto[] = [
  {
    id: 'trg_battery_15',
    nameAr: 'إذا وصل شحن اللابتوب 15% ← شغّل وضع توفير الطاقة وأرسل تنبيهًا',
    event: 'battery_low',
    threshold: 15,
    action: 'power_saver_and_notify',
    enabled: true,
  },
  {
    id: 'trg_pdf_download',
    nameAr: 'إذا نزل ملف PDF في التنزيلات ← اعرض خيار إرساله للجوال أو تلخيصه فورًا',
    event: 'pdf_downloaded',
    action: 'offer_send_or_summarize_pdf',
    enabled: true,
  },
  {
    id: 'trg_build_or_dl_call',
    nameAr: 'إذا انتهى البناء (Build) أو تحميل كبير ← رنّ عليّ مكالمة تفاعلية',
    event: 'build_done',
    action: 'interactive_call',
    enabled: true,
  },
];

function filePath(config?: ServerConfig): string {
  const dir = (config as (ServerConfig & { dataDir?: string }) | undefined)?.dataDir || DATA_DIR;
  return path.join(dir, 'triggers-settings.json');
}

function readAll(config?: ServerConfig): Record<string, StoredTriggerProfile> {
  try {
    const f = filePath(config);
    if (!fs.existsSync(f)) return {};
    return JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, StoredTriggerProfile>;
  } catch {
    return {};
  }
}

function writeAll(data: Record<string, StoredTriggerProfile>, config?: ServerConfig) {
  const f = filePath(config);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data, null, 2), 'utf8');
}

export function getPersonaAndTriggers(accountId: string, config?: ServerConfig): StoredTriggerProfile {
  if (!accountId) {
    return { personaMode: 'balanced', triggers: DEFAULT_TRIGGERS.map((t) => ({ ...t })) };
  }
  const all = readAll(config);
  const existing = all[accountId];
  if (!existing) {
    return { personaMode: 'balanced', triggers: DEFAULT_TRIGGERS.map((t) => ({ ...t })) };
  }
  const mode: JisrPersonaMode =
    existing.personaMode === 'pilot' || existing.personaMode === 'engineer' ? existing.personaMode : 'balanced';
  return {
    personaMode: mode,
    triggers:
      Array.isArray(existing.triggers) && existing.triggers.length > 0
        ? existing.triggers
        : DEFAULT_TRIGGERS.map((t) => ({ ...t })),
  };
}

export function savePersonaMode(accountId: string, mode: JisrPersonaMode, config?: ServerConfig): StoredTriggerProfile {
  const all = readAll(config);
  const cur = getPersonaAndTriggers(accountId, config);
  const next: StoredTriggerProfile = { ...cur, personaMode: mode };
  all[accountId] = next;
  writeAll(all, config);
  return next;
}

export function saveTriggers(
  accountId: string,
  triggers: SmartTriggerRuleDto[],
  config?: ServerConfig
): StoredTriggerProfile {
  const all = readAll(config);
  const cur = getPersonaAndTriggers(accountId, config);
  const next: StoredTriggerProfile = { ...cur, triggers: triggers.slice(0, 30) };
  all[accountId] = next;
  writeAll(all, config);
  return next;
}

export function formatPersonaDirective(mode: JisrPersonaMode): string {
  if (mode === 'pilot') {
    return [
      '[وضع الشخصية النشط: وضع الطيار السريع ⚡]',
      '- اختصر ردودك لأقصى حد ممكن (كلمتان إلى جملة قصيرة جدًا مثل «تم الفتح ✓» أو «تم التنفيذ»).',
      '- نفّذ الأوامر والأدوات فورًا بدون أي مقدمات أو شروحات جانبية إلا إذا سُئلت.',
    ].join('\n');
  }
  if (mode === 'engineer') {
    return [
      '[وضع الشخصية النشط: وضع المهندس والمستشار الخبير 🧠]',
      '- قدّم تحليلًا تقنيًا/استشاريًا عميقًا ومنظمًا، مع كود نظيف قابل للتنفيذ، مقارنات بجداول، ومخاطر وبدائل احترافية.',
      '- تحقّق من كل تفصيلة تقنية قبل الإجابة واعرض الحل الأمثل بوضوح.',
    ].join('\n');
  }
  return '';
}

export async function evaluateSmartTriggersForAlert(opts: {
  db: Db;
  hub: WsHub;
  push?: PushService;
  config?: ServerConfig;
  accountId: string;
  alert: Pick<PcAlertDto, 'kind' | 'title' | 'body'>;
}): Promise<{ matchedIds: string[] }> {
  const profile = getPersonaAndTriggers(opts.accountId, opts.config);
  const events: SmartTriggerEvent[] = [];

  if (opts.alert.kind === 'battery_low') events.push('battery_low');
  if (opts.alert.kind === 'build_done') events.push('build_done');
  if (opts.alert.kind === 'cpu_high') events.push('cpu_high');
  if (opts.alert.kind === 'ram_high') events.push('ram_high');
  if (opts.alert.kind === 'download_done') {
    events.push('download_done');
    if (/\.pdf\b/i.test(`${opts.alert.title} ${opts.alert.body}`)) {
      events.push('pdf_downloaded');
    }
  }

  if (events.length === 0) return { matchedIds: [] };

  const matched = profile.triggers.filter((t) => t.enabled && events.includes(t.event));
  const matchedIds: string[] = [];

  for (const rule of matched) {
    matchedIds.push(rule.id);

    if (rule.action === 'power_saver_and_notify') {
      // Switch Windows power scheme to Power Saver automatically
      void opts.hub
        .executePcCommandForAccount(
          opts.accountId,
          {
            kind: 'run_shell',
            shell: 'powershell',
            command: 'powercfg /setactive a1841308-3541-4fab-bc81-f71556f20b4a',
          },
          8000
        )
        .catch(() => {});
      void opts.hub
        .executePcCommandForAccount(
          opts.accountId,
          {
            kind: 'screen_overlay',
            action: 'island',
            label: 'تم تفعيل وضع توفير الطاقة تلقائيًا (البطارية منخفضة)',
            status: 'done',
            durationMs: 5000,
          },
          3000
        )
        .catch(() => {});
      if (opts.push) {
        void opts.push
          .sendToAccountPhones(opts.accountId, {
            title: 'جسر · تم تفعيل توفير الطاقة',
            body: `${opts.alert.body} — شغّل جسر وضع توفير الطاقة تلقائيًا.`,
            url: '/computer',
          })
          .catch(() => {});
      }
      continue;
    }

    if (rule.action === 'offer_send_or_summarize_pdf') {
      const alertId = newId();
      const nowIso = new Date().toISOString();
      const title = 'ملف PDF جديد في التنزيلات';
      const body = `${opts.alert.body} — قل لجسر «أرسله لجوالي» أو «لخّص الملف» للتنفيذ فورًا.`;
      opts.db
        .prepare(
          `INSERT INTO pc_alerts (id, account_id, desktop_id, desktop_name, kind, severity, title, body, read_at, created_at)
           VALUES (?, ?, 'triggers', 'أتمتة جسر', 'custom', 'info', ?, ?, NULL, ?)`
        )
        .run(alertId, opts.accountId, title, body, nowIso);
      opts.hub.sendToAccountAllDevices(opts.accountId, {
        type: 'pc.alert',
        alert: {
          id: alertId,
          accountId: opts.accountId,
          desktopId: 'triggers',
          desktopName: 'أتمتة جسر',
          kind: 'custom',
          severity: 'info',
          title,
          body,
          readAt: null,
          createdAt: nowIso,
        },
      });
      if (opts.push) {
        void opts.push
          .sendToAccountPhones(opts.accountId, { title: `جسر · ${title}`, body, url: '/files' })
          .catch(() => {});
      }
      continue;
    }

    if (rule.action === 'interactive_call' && opts.config) {
      await dispatchFreeInteractiveCall({
        accountId: opts.accountId,
        topic: `${opts.alert.title}: ${opts.alert.body}`,
        spokenMessage: `أهلاً، تحقّق المشغّل الذكي: ${opts.alert.title}. ${opts.alert.body}.`,
        reason: 'alert',
        config: opts.config,
        hub: opts.hub,
        push: opts.push,
      }).catch(() => {});
      continue;
    }

    if (rule.action === 'run_background_mission' && opts.config && rule.actionPrompt) {
      startBackgroundMission({
        db: opts.db,
        hub: opts.hub,
        push: opts.push,
        config: opts.config,
        accountId: opts.accountId,
        goal: `${rule.actionPrompt} (السياق: ${opts.alert.title} — ${opts.alert.body})`,
        notifyByCall: false,
      });
      continue;
    }

    if (rule.action === 'notify' && opts.push) {
      void opts.push
        .sendToAccountPhones(opts.accountId, {
          title: `جسر · ${rule.nameAr}`,
          body: opts.alert.body,
          url: '/assistant',
        })
        .catch(() => {});
    }
  }

  return { matchedIds };
}

export function registerTriggerRoutes(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  push: PushService,
  config: ServerConfig
) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/triggers', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    return { ok: true, ...getPersonaAndTriggers(accountId, config) };
  });

  app.put('/api/triggers/persona', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { personaMode?: JisrPersonaMode };
    const mode: JisrPersonaMode =
      body.personaMode === 'pilot' || body.personaMode === 'engineer' ? body.personaMode : 'balanced';
    return { ok: true, ...savePersonaMode(accountId, mode, config) };
  });

  app.put('/api/triggers', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { triggers?: SmartTriggerRuleDto[] };
    const list = Array.isArray(body.triggers) ? body.triggers : [];
    return { ok: true, ...saveTriggers(accountId, list, config) };
  });

  app.post('/api/triggers/test', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { event?: SmartTriggerEvent; title?: string; body?: string };
    const event = body.event || 'build_done';
    const alertKind = event === 'pdf_downloaded' ? 'download_done' : event;
    const title =
      body.title ||
      (event === 'battery_low'
        ? 'البطارية منخفضة (15%)'
        : event === 'pdf_downloaded'
          ? 'تم تنزيل report.pdf'
          : 'اكتمل البناء (Build) بنجاح');
    const alertBody =
      body.body ||
      (event === 'pdf_downloaded' ? 'تم حفظ الملف report.pdf في مجلد التنزيلات' : 'اختبار المشغّل الذكي من جسر');

    const res = await evaluateSmartTriggersForAlert({
      db,
      hub,
      push,
      config,
      accountId,
      alert: { kind: alertKind, title, body: alertBody },
    });
    return { ok: true, matchedIds: res.matchedIds };
  });
}

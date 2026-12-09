import type { BackgroundMissionDto, BackgroundMissionStepDto, PcAlertDto } from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { newId } from '../crypto.js';
import { runGeminiAgentLoop } from './gemini.js';
import { dispatchFreeInteractiveCall } from '../calls/freeCallProvider.js';

interface RawMissionRow {
  id: string;
  account_id: string;
  goal: string;
  status: BackgroundMissionDto['status'];
  current_step: number;
  total_steps: number;
  progress_pct: number;
  steps_json: string;
  result_summary: string | null;
  notify_by_call: number;
  error_text: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

const canceledMissionIds = new Set<string>();

function rowToMission(r: RawMissionRow): BackgroundMissionDto {
  let steps: BackgroundMissionStepDto[] = [];
  try {
    steps = JSON.parse(r.steps_json || '[]') as BackgroundMissionStepDto[];
  } catch {
    steps = [];
  }
  return {
    id: r.id,
    accountId: r.account_id,
    goal: r.goal,
    status: r.status,
    currentStep: r.current_step,
    totalSteps: r.total_steps,
    progressPct: r.progress_pct,
    steps,
    resultSummary: r.result_summary,
    notifyByCall: Boolean(r.notify_by_call),
    errorText: r.error_text,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  };
}

export function listAccountMissions(db: Db, accountId: string, limit = 15): BackgroundMissionDto[] {
  const rows = db
    .prepare(
      `SELECT * FROM background_missions
       WHERE account_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(accountId, limit) as unknown as RawMissionRow[];
  return rows.map(rowToMission);
}

export function cancelBackgroundMission(
  db: Db,
  hub: WsHub,
  accountId: string,
  missionId: string
): BackgroundMissionDto | null {
  canceledMissionIds.add(missionId);
  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE background_missions
     SET status = 'canceled', updated_at = ?, completed_at = ?
     WHERE id = ? AND account_id = ? AND status IN ('queued', 'running')`
  ).run(nowIso, nowIso, missionId, accountId);

  const row = db
    .prepare('SELECT * FROM background_missions WHERE id = ? AND account_id = ?')
    .get(missionId, accountId) as RawMissionRow | undefined;
  if (!row) return null;
  const dto = rowToMission(row);
  hub.sendToAccountAllDevices(accountId, { type: 'mission.updated', mission: dto });
  void hub.executePcCommandForAccount(accountId, { kind: 'screen_overlay', action: 'clear' }, 2500).catch(() => {});
  return dto;
}

export function startBackgroundMission(opts: {
  db: Db;
  hub: WsHub;
  push?: PushService;
  config: ServerConfig;
  accountId: string;
  goal: string;
  notifyByCall?: boolean;
  tz?: string;
}): BackgroundMissionDto {
  const id = newId();
  const nowIso = new Date().toISOString();
  const goal = opts.goal.trim();
  const notifyByCall = Boolean(opts.notifyByCall);

  opts.db
    .prepare(
      `INSERT INTO background_missions (
        id, account_id, goal, status, current_step, total_steps, progress_pct,
        steps_json, result_summary, notify_by_call, error_text, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, 'running', 1, 4, 15, '[]', NULL, ?, NULL, ?, ?, NULL)`
    )
    .run(id, opts.accountId, goal, notifyByCall ? 1 : 0, nowIso, nowIso);

  const initial: BackgroundMissionDto = {
    id,
    accountId: opts.accountId,
    goal,
    status: 'running',
    currentStep: 1,
    totalSteps: 4,
    progressPct: 15,
    steps: [],
    resultSummary: null,
    notifyByCall,
    errorText: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };

  opts.hub.sendToAccountAllDevices(opts.accountId, { type: 'mission.updated', mission: initial });

  // Show sleek Dynamic Island on Windows PC without stealing focus
  void opts.hub
    .executePcCommandForAccount(
      opts.accountId,
      {
        kind: 'screen_overlay',
        action: 'island',
        label: `مهمة خلفية: ${goal.slice(0, 56)}`,
        status: 'running',
      },
      3000
    )
    .catch(() => {});

  // Execute autonomously in background
  void (async () => {
    try {
      const missionPrompt = [
        'أنت الآن تنفّذ «مهمة خلفية مستقلة» للمستخدم على جهاز الكمبيوتر. نفّذ جميع الخطوات المطلوبة بدقة وبدون أسئلة إضافية، وإذا واجهت خطأً في خطوة عالجه بذكاء ببديل مناسب ثم قدّم ملخصًا نهائيًا واضحًا ومختصرًا للنتيجة:',
        `المهمة: ${goal}`,
      ].join('\n');

      const aiRes = await runGeminiAgentLoop({
        ctx: {
          hub: opts.hub,
          db: opts.db,
          accountId: opts.accountId,
          config: opts.config,
        },
        userText: missionPrompt,
        history: [],
        nowIso: new Date().toISOString(),
        tz: opts.tz || 'Asia/Riyadh',
        maxTurns: 16,
      });

      if (canceledMissionIds.has(id)) {
        canceledMissionIds.delete(id);
        return;
      }

      const doneIso = new Date().toISOString();
      const steps: BackgroundMissionStepDto[] = (aiRes?.steps || []).map((s) => ({
        tool: s.tool,
        label: s.label,
        ok: s.ok,
        detail: s.detail,
        at: doneIso,
      }));
      const total = Math.max(1, steps.length);
      const summary = aiRes?.text?.trim() || 'تم تنفيذ المهمة الخلفية بنجاح.';

      opts.db
        .prepare(
          `UPDATE background_missions
           SET status = 'completed', current_step = ?, total_steps = ?, progress_pct = 100,
               steps_json = ?, result_summary = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`
        )
        .run(total, total, JSON.stringify(steps), summary, doneIso, doneIso, id);

      const updatedRow = opts.db
        .prepare('SELECT * FROM background_missions WHERE id = ?')
        .get(id) as RawMissionRow | undefined;
      if (updatedRow) {
        opts.hub.sendToAccountAllDevices(opts.accountId, {
          type: 'mission.updated',
          mission: rowToMission(updatedRow),
        });
      }

      // Update Dynamic Island on Windows to green Done state
      void opts.hub
        .executePcCommandForAccount(
          opts.accountId,
          {
            kind: 'screen_overlay',
            action: 'island',
            label: `تمت المهمة ✓: ${goal.slice(0, 48)}`,
            status: 'done',
            durationMs: 5000,
          },
          3000
        )
        .catch(() => {});

      // Save Smart Alert + notify phone
      const alertId = newId();
      const title = `اكتملت المهمة الخلفية: ${goal.slice(0, 45)}`;
      const body = summary.slice(0, 240);
      opts.db
        .prepare(
          `INSERT INTO pc_alerts (id, account_id, desktop_id, desktop_name, kind, severity, title, body, read_at, created_at)
           VALUES (?, ?, 'mission', 'وكيل جسر', 'custom', 'info', ?, ?, NULL, ?)`
        )
        .run(alertId, opts.accountId, title, body, doneIso);

      const alert: PcAlertDto = {
        id: alertId,
        accountId: opts.accountId,
        desktopId: 'mission',
        desktopName: 'وكيل جسر',
        kind: 'custom',
        severity: 'info',
        title,
        body,
        readAt: null,
        createdAt: doneIso,
      };
      opts.hub.sendToAccountAllDevices(opts.accountId, { type: 'pc.alert', alert });

      if (notifyByCall) {
        await dispatchFreeInteractiveCall({
          accountId: opts.accountId,
          topic: `${title}. ${body}`,
          spokenMessage: `أهلاً، أنهيت المهمة الخلفية: ${goal}. النتيجة: ${body}`,
          reason: 'alert',
          config: opts.config,
          hub: opts.hub,
          push: opts.push,
        }).catch(() => {});
      } else if (opts.push) {
        void opts.push
          .sendToAccountPhones(opts.accountId, {
            title: `جسر · ${title}`,
            body,
            url: '/assistant',
          })
          .catch(() => {});
      }
    } catch (err) {
      if (canceledMissionIds.has(id)) {
        canceledMissionIds.delete(id);
        return;
      }
      const failIso = new Date().toISOString();
      const errMsg = err instanceof Error ? err.message : 'تعذّر إكمال المهمة الخلفية';
      opts.db
        .prepare(
          `UPDATE background_missions
           SET status = 'failed', error_text = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`
        )
        .run(errMsg, failIso, failIso, id);

      const failRow = opts.db
        .prepare('SELECT * FROM background_missions WHERE id = ?')
        .get(id) as RawMissionRow | undefined;
      if (failRow) {
        opts.hub.sendToAccountAllDevices(opts.accountId, {
          type: 'mission.updated',
          mission: rowToMission(failRow),
        });
      }
      void opts.hub
        .executePcCommandForAccount(
          opts.accountId,
          {
            kind: 'screen_overlay',
            action: 'island',
            label: `تعذّرت المهمة: ${errMsg.slice(0, 48)}`,
            status: 'error',
            durationMs: 5000,
          },
          3000
        )
        .catch(() => {});
    }
  })();

  return initial;
}

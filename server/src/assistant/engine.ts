import { DateTime } from 'luxon';
import {
  addDaysIso,
  addMinutesToHHmm,
  expandTasksInRange,
  formatArabicDate,
  formatBytesAr,
  formatTime12Ar,
  formatTimeRangeAr,
  normalizeArabic,
  parseArabicCommand,
  proposeOverdueSchedule,
  setRRuleUntil,
  type AssistantCard,
  type AssistantMessageDto,
  type AssistantMessageMetadata,
  type DownloadCatalogItem,
  type ScheduleProposal,
  type TaskRecord,
} from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { newId } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';
import { rowToTaskRecord, saveTaskDirect, getCurrentTaskSeq, type RawTaskRow } from '../routes/tasks.js';
import { queryAccountDownloads } from '../routes/downloads.js';
import type { CallScheduler } from '../calls/scheduler.js';
import { getGeminiApiKey, resolveLocalGemmaModel, resolveTextModels } from './aiConfig.js';
import { analyzeAudioWithOllama } from './ollama.js';
import { callGeminiFallback, runGeminiAgentLoop } from './gemini.js';
import { tryInstantFastPath } from './fastPath.js';
import { resolvePendingConfirmation } from './pcTools.js';

export interface AssistantMessageContext {
  inDesktopStream?: boolean;
  desktopId?: string;
  viewOnly?: boolean;
  lowConfidence?: boolean;
}

type PendingActionState =
  | { kind: 'disambiguate_task'; intent: Record<string, unknown>; candidateIds: string[] }
  | { kind: 'scope_choice'; taskId: string; occurrenceDate: string; deltaMin?: number; newTime?: string; newDate?: string }
  | { kind: 'confirm_delete'; taskIds: string[] }
  | { kind: 'confirm_enable_calls' }
  | { kind: 'proposal'; proposal: ScheduleProposal }
  | {
      kind: 'confirm_organize';
      sourcePaths: string[];
      fileNames: string[];
      destDir: string;
      destFolderName: string;
    }
  | { kind: 'confirm_low_confidence'; originalText: string }
  | {
      kind: 'disambiguate_recent_file';
      desktopItem: DownloadCatalogItem;
      phoneItem: DownloadCatalogItem;
    };

type UndoInverse =
  | { type: 'delete_created'; taskId: string }
  | { type: 'restore_tasks'; snapshots: TaskRecord[] }
  | { type: 'restore_calls_enabled'; prevEnabled: boolean };

export class AssistantEngine {
  constructor(
    private db: Db,
    private config: ServerConfig,
    private hub: WsHub,
    private callScheduler?: CallScheduler,
    private now: () => Date = () => new Date()
  ) {}

  getHistory(accountId: string): AssistantMessageDto[] {
    const rows = this.db
      .prepare('SELECT id, role, text, cards_json, created_at FROM assistant_messages WHERE account_id = ? ORDER BY created_at ASC LIMIT 100')
      .all(accountId) as Array<{ id: string; role: 'user' | 'assistant'; text: string; cards_json: string; created_at: string }>;

    return rows.map((r) => {
      const rawCards = JSON.parse(r.cards_json || '[]') as AssistantCard[];
      let metadata: AssistantMessageMetadata | undefined;
      const cards: AssistantCard[] = [];
      for (const c of rawCards) {
        if (c.title === '__ai_meta__' && c.data?.__aiMeta) {
          metadata = c.data.__aiMeta as AssistantMessageMetadata;
        } else {
          cards.push(c);
        }
      }
      return {
        id: r.id,
        role: r.role,
        text: r.text,
        cards,
        createdAt: r.created_at,
        ...(metadata ? { metadata } : {}),
      };
    });
  }

  async transcribeAudio(input: {
    audioBase64?: string;
    mimeType?: string;
    hintText?: string;
  }): Promise<{ text: string; confidence: number; provider: 'gemini' | 'browser_hint' | 'unavailable' }> {
    if (input.hintText && input.hintText.trim()) {
      return { text: input.hintText.trim(), confidence: 0.92, provider: 'browser_hint' };
    }
    const localGemma = await resolveLocalGemmaModel();
    if (localGemma && input.audioBase64) {
      try {
        const raw = await analyzeAudioWithOllama({
          baseUrl: localGemma.baseUrl,
          model: localGemma.model,
          audioBase64: input.audioBase64,
          mimeType: input.mimeType || 'audio/wav',
          prompt: 'فرّغ التسجيل الصوتي التالي إلى نص عربي دقيق فقط دون أي شرح إضافي:',
          timeoutMs: 15_000,
        });
        if (raw) return { text: raw, confidence: 0.9, provider: 'gemini' };
      } catch {
        // fall through
      }
    }
    const apiKey = getGeminiApiKey(this.config);
    if (apiKey && input.audioBase64) {
      const models = await resolveTextModels(this.config);
      for (const model of models) {
        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
              model
            )}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [
                  {
                    parts: [
                      { text: 'فرّغ التسجيل الصوتي التالي إلى نص عربي دقيق فقط دون أي شرح إضافي:' },
                      {
                        inlineData: {
                          mimeType: input.mimeType || 'audio/webm',
                          data: input.audioBase64,
                        },
                      },
                    ],
                  },
                ],
              }),
            }
          );
          if (res.ok) {
            const body = (await res.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            };
            const out = body.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
            if (out) return { text: out, confidence: 0.9, provider: 'gemini' };
          }
          if (res.status === 404 || res.status === 429 || res.status >= 500) {
            continue;
          }
          break;
        } catch {
          // try next model
        }
      }
    }
    return { text: '', confidence: 0, provider: 'unavailable' };
  }

  private saveMessage(
    accountId: string,
    role: 'user' | 'assistant',
    text: string,
    cards: AssistantCard[] = [],
    metadata?: AssistantMessageMetadata
  ): AssistantMessageDto {
    const id = newId();
    const createdAt = this.now().toISOString();
    const toPersist: AssistantCard[] = metadata
      ? [
          ...cards,
          {
            kind: 'info',
            title: '__ai_meta__',
            lines: [],
            data: { __aiMeta: metadata },
          },
        ]
      : cards;
    this.db
      .prepare('INSERT INTO assistant_messages (id, account_id, role, text, cards_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, accountId, role, text, JSON.stringify(toPersist), createdAt);
    return { id, role, text, cards, createdAt, ...(metadata ? { metadata } : {}) };
  }

  async confirmPendingAction(
    accountId: string,
    token: string,
    approve: boolean
  ): Promise<{ ok: boolean; reply?: AssistantMessageDto; error?: string }> {
    const res = await resolvePendingConfirmation(
      {
        hub: this.hub,
        db: this.db,
        accountId,
        config: this.config,
        onTasksChanged: (aid, ids) => this.callScheduler?.reconcileAccountTasks(aid, ids),
      },
      token,
      approve
    );
    if (!res.ok && res.error && !res.name) {
      return { ok: false, error: res.error };
    }
    if (res.cancelled) {
      const reply = this.saveMessage(
        accountId,
        'assistant',
        `تم إلغاء الإجراء: ${res.summary || res.label || ''}. لم يتم تنفيذ أي تغيير على الكمبيوتر.`,
        [
          {
            kind: 'info',
            title: 'تم إلغاء الإجراء الحساس',
            lines: [res.summary || ''],
            targetScope: 'windows',
            execStatus: 'done',
          },
        ]
      );
      return { ok: true, reply };
    }
    if (res.ok) {
      const detail =
        res.result && typeof res.result === 'object' && 'stdout' in (res.result as Record<string, unknown>)
          ? String((res.result as Record<string, unknown>).stdout || '').slice(0, 400)
          : undefined;
      const reply = this.saveMessage(
        accountId,
        'assistant',
        detail
          ? `تم تنفيذ الإجراء بنجاح (${res.summary || res.label}).\n\`\`\`\n${detail}\n\`\`\``
          : `تم تنفيذ الإجراء بنجاح: ${res.summary || res.label}.`,
        [
          {
            kind: 'pc_action',
            title: `تم التنفيذ: ${res.label || res.name}`,
            lines: [res.summary || ''],
            targetScope: 'windows',
            execStatus: 'done',
          },
        ],
        {
          steps: [
            {
              tool: res.name || 'pc_tool',
              label: res.label || res.name || 'إجراء على الكمبيوتر',
              ok: true,
              detail: detail?.slice(0, 120),
            },
          ],
        }
      );
      return { ok: true, reply };
    }
    const reply = this.saveMessage(
      accountId,
      'assistant',
      `تعذّر تنفيذ الإجراء (${res.summary || res.label}): ${res.error || 'حدث خطأ غير متوقع'}`,
      [
        {
          kind: 'pc_action',
          title: `فشل التنفيذ: ${res.label || res.name}`,
          lines: [res.error || 'تعذّر التنفيذ'],
          targetScope: 'windows',
          execStatus: 'failed',
        },
      ],
      {
        steps: [
          {
            tool: res.name || 'pc_tool',
            label: res.label || res.name || 'إجراء على الكمبيوتر',
            ok: false,
            detail: res.error,
          },
        ],
      }
    );
    return { ok: true, reply };
  }

  private getState(accountId: string): {
    lastTaskId: string | null;
    pending: PendingActionState | null;
    lastDownloads: DownloadCatalogItem[];
  } {
    const row = this.db
      .prepare('SELECT last_task_id, pending_json, last_downloads_json FROM assistant_state WHERE account_id = ?')
      .get(accountId) as
      | { last_task_id: string | null; pending_json: string | null; last_downloads_json: string | null }
      | undefined;
    return {
      lastTaskId: row?.last_task_id ?? null,
      pending: row?.pending_json ? (JSON.parse(row.pending_json) as PendingActionState) : null,
      lastDownloads: row?.last_downloads_json ? (JSON.parse(row.last_downloads_json) as DownloadCatalogItem[]) : [],
    };
  }

  private setState(
    accountId: string,
    patch: {
      lastTaskId?: string | null;
      pending?: PendingActionState | null;
      lastDownloads?: DownloadCatalogItem[];
    }
  ) {
    const cur = this.getState(accountId);
    const nextLast = patch.lastTaskId !== undefined ? patch.lastTaskId : cur.lastTaskId;
    const nextPending = patch.pending !== undefined ? patch.pending : cur.pending;
    const nextDl = patch.lastDownloads !== undefined ? patch.lastDownloads : cur.lastDownloads;
    this.db
      .prepare(
        `INSERT INTO assistant_state (account_id, last_task_id, pending_json, last_downloads_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           last_task_id = excluded.last_task_id,
           pending_json = excluded.pending_json,
           last_downloads_json = excluded.last_downloads_json`
      )
      .run(
        accountId,
        nextLast,
        nextPending ? JSON.stringify(nextPending) : null,
        nextDl.length > 0 ? JSON.stringify(nextDl) : null
      );
  }

  private recordUndo(accountId: string, kind: string, inverse: UndoInverse): string {
    const id = newId();
    this.db
      .prepare('INSERT INTO assistant_actions (id, account_id, kind, inverse_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, accountId, kind, JSON.stringify(inverse), this.now().toISOString());
    return id;
  }

  private getActiveTasks(accountId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL')
      .all(accountId) as unknown as RawTaskRow[];
    return rows.map(rowToTaskRecord);
  }

  private notifyTasksChanged(accountId: string, changedIds: string[]) {
    this.callScheduler?.reconcileAccountTasks(accountId, changedIds);
    this.hub.sendToAccountAllDevices(accountId, { type: 'tasks.changed', seq: getCurrentTaskSeq(this.db) });
  }

  private isPhoneVerified(accountId: string): boolean {
    const row = this.db
      .prepare('SELECT verified_at, consent_at FROM phone_numbers WHERE account_id = ?')
      .get(accountId) as { verified_at: string | null; consent_at: string | null } | undefined;
    return Boolean(row?.verified_at && row?.consent_at);
  }

  async handleUserMessage(
    accountId: string,
    text: string,
    tz: string,
    clientNowIso?: string,
    context?: AssistantMessageContext
  ): Promise<{ userMessage: AssistantMessageDto; reply: AssistantMessageDto }> {
    const userMessage = this.saveMessage(accountId, 'user', text);
    const reply = await this.processUserText(accountId, text, tz, clientNowIso, context);
    return { userMessage, reply };
  }

  private async processUserText(
    accountId: string,
    text: string,
    tz: string,
    clientNowIso?: string,
    context?: AssistantMessageContext
  ): Promise<AssistantMessageDto> {
    const effectiveNowIso = clientNowIso || this.now().toISOString();
    const state = this.getState(accountId);
    const norm = normalizeArabic(text);

    // Low-confidence voice transcript guard when numbers, times, or filenames appear
    if (context?.lowConfidence && /(\d|الساعه|ملف|pdf|مجلد|بكره)/i.test(norm)) {
      this.setState(accountId, { pending: { kind: 'confirm_low_confidence', originalText: text } });
      return this.saveMessage(
        accountId,
        'assistant',
        `لم يكن الصوت واضحًا تمامًا. هل تقصد تنفيذ الأمر التالي: «${text}»؟`,
        [
          {
            kind: 'confirm',
            title: 'تأكيد النص الصوتي قبل التنفيذ',
            lines: [text],
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: [
              { label: 'نعم، نفّذ الأمر', replyText: 'نعم نفذ الامر' },
              { label: 'إلغاء', replyText: 'إلغاء' },
            ],
          },
        ]
      );
    }

    // 1. Check pending confirmation / disambiguation / scope / proposal state
    if (state.pending) {
      if (state.pending.kind === 'confirm_low_confidence') {
        const orig = state.pending.originalText;
        this.setState(accountId, { pending: null });
        if (/^(?:نعم|موافق|اكد|نفذ)/.test(norm)) {
          return this.processUserText(accountId, orig, tz, clientNowIso, { ...context, lowConfidence: false });
        }
        return this.saveMessage(accountId, 'assistant', 'تم إلغاء الأمر الصوتي. يمكنك تعديل النص أو إعادة التسجيل.');
      }

      if (state.pending.kind === 'confirm_organize') {
        const org = state.pending;
        this.setState(accountId, { pending: null });
        if (/^(?:تنفيذ|نفذ|موافق|نعم|اكد|انقل)/.test(norm)) {
          const commandId = newId();
          const res = await this.hub.executePcCommandForAccount(accountId, {
            kind: 'organize_apply',
            sourcePaths: org.sourcePaths,
            destDir: org.destDir,
            commandId,
          });
          if (!res.ok) {
            return this.saveMessage(accountId, 'assistant', res.error || 'تعذّر نقل الملفات على الكمبيوتر.', [
              {
                kind: 'pc_action',
                title: 'تعذّر تنظيم الملفات',
                lines: [res.error || 'فشل التنفيذ'],
                targetScope: 'windows',
                execStatus: 'failed',
                data: { commandId },
              },
            ]);
          }
          const movedCount = Number(res.data?.movedCount ?? org.sourcePaths.length);
          return this.saveMessage(
            accountId,
            'assistant',
            `تم نقل ${movedCount} ملفات إلى مجلد «${org.destFolderName}» على الكمبيوتر.`,
            [
              {
                kind: 'pc_action',
                title: `تم تنظيم ${movedCount} ملفات في «${org.destFolderName}»`,
                lines: [`الوجهة: ${org.destDir}`, ...org.fileNames.slice(0, 6)],
                targetScope: 'windows',
                execStatus: 'done',
                data: { commandId, destDir: org.destDir, movedCount },
              },
            ]
          );
        }
        if (/^(?:الغاء|الغي|لا|تجاهل)/.test(norm)) {
          return this.saveMessage(
            accountId,
            'assistant',
            'تم إلغاء نقل الملفات، وبقيت جميع الملفات في أماكنها الأصلية دون تغيير.',
            [
              {
                kind: 'info',
                title: 'تم إلغاء التنظيم',
                lines: ['لم يُنقل أي ملف من مكانه الأصلي.'],
                targetScope: 'windows',
              },
            ]
          );
        }
      }

      if (state.pending.kind === 'disambiguate_recent_file') {
        const dis = state.pending;
        if (/الكمبيوتر|البي سي|ويندوز/.test(norm)) {
          this.setState(accountId, { pending: null });
          const commandId = newId();
          const res = await this.hub.executePcCommandForAccount(accountId, {
            kind: 'open_file',
            filePath: dis.desktopItem.localRef || undefined,
            commandId,
          });
          return this.saveMessage(
            accountId,
            'assistant',
            res.ok ? `تم فتح «${dis.desktopItem.name}» على الكمبيوتر.` : res.error || 'تعذر الفتح',
            [
              {
                kind: 'pc_action',
                title: res.ok ? `تم فتح: ${dis.desktopItem.name}` : 'تعذّر فتح الملف',
                lines: [`الجهاز: ${dis.desktopItem.deviceName}`],
                targetScope: 'windows',
                execStatus: res.ok ? 'done' : 'failed',
                data: { commandId },
              },
            ]
          );
        }
        if (/الجوال|الايفون|معاينه/.test(norm)) {
          this.setState(accountId, { pending: null });
          return this.saveMessage(accountId, 'assistant', `اضغط لفتح «${dis.phoneItem.name}» المحفوظ على جوالك:`, [
            {
              kind: 'downloads_list',
              title: dis.phoneItem.name,
              lines: [`الجهاز: ${dis.phoneItem.deviceName} · ${formatBytesAr(dis.phoneItem.size)}`],
              targetScope: 'app',
              execStatus: 'done',
              buttons: [
                {
                  label: 'فتح / معاينة على الجوال',
                  action: 'preview_catalog_item',
                  payload: { downloadId: dis.phoneItem.id, name: dis.phoneItem.name, mime: dis.phoneItem.mime },
                },
              ],
            },
          ]);
        }
      }

      if (state.pending.kind === 'proposal') {
        if (/^(?:تطبيق|نفذ|موافق|نعم|اكد|طبق)/.test(norm)) {
          const proposal = state.pending.proposal;
          this.setState(accountId, { pending: null });
          return this.applyProposal(accountId, proposal);
        }
        if (/^(?:الغاء|الغي|لا|تجاهل)/.test(norm)) {
          this.setState(accountId, { pending: null });
          return this.saveMessage(accountId, 'assistant', 'تم إلغاء اقتراح الجدولة دون تغيير مهامك.');
        }
      }

      if (state.pending.kind === 'scope_choice') {
        if (/هذا الموعد فقط|بس هذي|هذي المره/.test(norm)) {
          const pending = state.pending;
          this.setState(accountId, { pending: null });
          const task = this.getActiveTasks(accountId).find((t) => t.id === pending.taskId);
          if (task) {
            return this.executeTaskUpdate(accountId, task, pending, 'this', tz);
          }
        } else if (/ما بعده|السلسله|الكل/.test(norm)) {
          const pending = state.pending;
          this.setState(accountId, { pending: null });
          const task = this.getActiveTasks(accountId).find((t) => t.id === pending.taskId);
          if (task) {
            return this.executeTaskUpdate(accountId, task, pending, 'following', tz);
          }
        }
      }

      if (state.pending.kind === 'confirm_delete') {
        if (/تأكيد|تاكيد|نعم|احذف/.test(norm)) {
          const ids = state.pending.taskIds;
          this.setState(accountId, { pending: null });
          const all = this.getActiveTasks(accountId).filter((t) => ids.includes(t.id));
          const nowIso = this.now().toISOString();
          const undoId = this.recordUndo(accountId, 'delete_tasks', { type: 'restore_tasks', snapshots: all });
          for (const t of all) {
            saveTaskDirect(this.db, { ...t, deletedAt: nowIso, updatedAt: nowIso });
          }
          this.notifyTasksChanged(accountId, ids);
          return this.saveMessage(accountId, 'assistant', `تم حذف ${all.length} مهام.`, [
            {
              kind: 'task_updated',
              title: `تم حذف ${all.length} مهام`,
              lines: all.map((t) => t.title),
              undoId,
              targetScope: 'app',
              execStatus: 'done',
              buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
            },
          ]);
        }
        this.setState(accountId, { pending: null });
        return this.saveMessage(accountId, 'assistant', 'تم إلغاء الحذف.');
      }

      if (state.pending.kind === 'confirm_enable_calls') {
        this.setState(accountId, { pending: null });
        if (/نعم|موافق|فعل/.test(norm)) {
          return this.applyCallsEnabled(accountId, true);
        }
        return this.saveMessage(accountId, 'assistant', 'بقيت المكالمات كما هي.');
      }

      if (state.pending.kind === 'disambiguate_task') {
        const pendingDisamb = state.pending;
        const picked = this.getActiveTasks(accountId).find(
          (t) => pendingDisamb.candidateIds.includes(t.id) && normalizeArabic(t.title).includes(norm)
        );
        if (picked) {
          const intent = pendingDisamb.intent;
          this.setState(accountId, { pending: null, lastTaskId: picked.id });
          if (intent.type === 'update_task') {
            return this.handleUpdateIntent(
              accountId,
              picked,
              intent as { deltaMin?: number; newTime?: string; newDate?: string; scope?: 'this' | 'following' | 'all' },
              tz,
              effectiveNowIso
            );
          }
        }
      }
      this.setState(accountId, { pending: null });
    }

    // 2. Deterministic Arabic parser
    let intent = parseArabicCommand(text, effectiveNowIso, tz);

    // 3. Real Multi-Step Gemini AI Agent Loop when API key is configured
    const specializedInAppFlows = new Set([
      'plan_overdue',
      'start_file_transfer',
      'list_downloads',
      'download_nth_item',
      'pc_organize_files',
      'test_call',
    ]);
    const apiKey = getGeminiApiKey(this.config);
    const localGemma = await resolveLocalGemmaModel();

    if (!specializedInAppFlows.has(intent.type)) {
      // Zero-LLM Ultra-Fast Path (~20-80ms!) for unambiguous instant commands
      const fastRes = await tryInstantFastPath({
        ctx: { hub: this.hub, db: this.db, accountId, config: this.config },
        userText: text,
        tz,
        viewOnly: context?.viewOnly,
      }).catch(() => null);
      if (fastRes) {
        return this.saveMessage(accountId, 'assistant', fastRes.text, fastRes.cards, {
          ...(fastRes.steps.length > 0 ? { steps: fastRes.steps } : {}),
          model: fastRes.model,
        });
      }
    }

    if ((localGemma || apiKey) && !specializedInAppFlows.has(intent.type)) {
      try {
        const recentHistory = this.getHistory(accountId)
          .slice(0, -1)
          .slice(-20)
          .map((m) => ({ role: m.role, text: m.text }));
        const agentRes = await runGeminiAgentLoop({
          ctx: {
            hub: this.hub,
            db: this.db,
            accountId,
            config: this.config,
            onTasksChanged: (aid, ids) => this.callScheduler?.reconcileAccountTasks(aid, ids),
          },
          userText: text,
          history: recentHistory,
          nowIso: effectiveNowIso,
          tz,
          viewOnly: context?.viewOnly,
          maxTurns: 12,
        });
        if (agentRes) {
          if (agentRes.steps.some((s) => s.tool === 'create_task' && s.ok)) {
            this.callScheduler?.reconcileAccountTasks(accountId);
          }
          const metadata: AssistantMessageMetadata | undefined =
            agentRes.steps.length > 0 || agentRes.confirmation || agentRes.model
              ? {
                  ...(agentRes.steps.length > 0 ? { steps: agentRes.steps } : {}),
                  ...(agentRes.confirmation ? { confirmation: agentRes.confirmation } : {}),
                  ...(agentRes.model ? { model: agentRes.model } : {}),
                }
              : undefined;
          return this.saveMessage(accountId, 'assistant', agentRes.text, agentRes.cards, metadata);
        }
      } catch (err) {
        // Fall through to deterministic parser if intent was recognized; otherwise report AI error clearly
        if (intent.type === 'unknown') {
          const msg = err instanceof Error ? err.message : 'تعذّر الاتصال بمحرك الذكاء الاصطناعي';
          return this.saveMessage(
            accountId,
            'assistant',
            `تعذّر إكمال الطلب عبر الذكاء الاصطناعي حاليًا: ${msg}`,
            [
              {
                kind: 'error',
                title: 'خطأ في محرك الذكاء الاصطناعي',
                lines: [msg],
                targetScope: 'app',
                execStatus: 'failed',
              },
            ]
          );
        }
      }
    }

    // Legacy single-turn fallback when no full agent loop ran
    if (intent.type === 'unknown' && apiKey) {
      const gem = await callGeminiFallback(this.config, text, effectiveNowIso, tz);
      if (gem) {
        if (gem.name === 'get_agenda' && typeof gem.args.date === 'string') {
          intent = { type: 'get_agenda', date: gem.args.date };
        } else if (gem.name === 'propose_schedule') {
          intent = {
            type: 'plan_overdue',
            excludedWeekdays: Array.isArray(gem.args.excludedWeekdays)
              ? (gem.args.excludedWeekdays as number[])
              : [],
          };
        } else if (gem.name === 'open_desktop_screen') {
          intent = {
            type: 'open_screen',
            screenNumber: typeof gem.args.screenNumber === 'number' ? gem.args.screenNumber : null,
          };
        } else if (gem.name === 'start_file_transfer') {
          intent = { type: 'start_file_transfer' };
        } else if (gem.name === 'set_calls_enabled') {
          intent = { type: 'set_calls_enabled', enabled: Boolean(gem.args.enabled) };
        } else if (gem.name === 'create_task' && typeof gem.args.title === 'string') {
          intent = {
            type: 'create_task',
            title: gem.args.title,
            kind: gem.args.kind === 'flexible' ? 'flexible' : 'appointment',
            date: typeof gem.args.date === 'string' ? gem.args.date : DateTime.fromISO(effectiveNowIso, { zone: tz }).toISODate()!,
            startTime: typeof gem.args.startTime === 'string' && gem.args.startTime ? gem.args.startTime : null,
            durationMin: typeof gem.args.durationMin === 'number' ? gem.args.durationMin : 30,
            rrule: null,
            reminder: {
              type: (gem.args.reminderType as 'none' | 'notification' | 'call') || 'none',
              offsetMin: typeof gem.args.reminderOffsetMin === 'number' ? gem.args.reminderOffsetMin : 15,
            },
          };
        }
      }
    }

    // 4. Respect "مشاهدة فقط" (viewOnly) before executing control actions on Windows
    const isWindowsControlIntent =
      intent.type === 'pc_launch_app' ||
      intent.type === 'pc_organize_files' ||
      (intent.type === 'pc_open_file' && intent.targetDevice !== 'phone');

    if (isWindowsControlIntent && context?.viewOnly) {
      return this.saveMessage(
        accountId,
        'assistant',
        'الجلسة الحالية في وضع «مشاهدة فقط». فعّل وضع التحكم أولًا للسماح للمساعد بتنفيذ أوامر على Windows.',
        [
          {
            kind: 'pc_action',
            title: 'يلزم تفعيل وضع التحكم',
            lines: ['تم إيقاف التنفيذ احترامًا لوضع «مشاهدة فقط».'],
            targetScope: 'windows',
            execStatus: 'needs_confirm',
            buttons: [{ label: 'تفعيل وضع التحكم', action: 'enable_control_mode' }],
          },
        ]
      );
    }

    // 5. Execute Windows PC & Cross-Device Downloads Intents
    if (intent.type === 'pc_launch_app') {
      const commandId = newId();
      const res = await this.hub.executePcCommandForAccount(accountId, {
        kind: 'launch_app',
        app: intent.app,
        commandId,
      });
      if (!res.ok) {
        return this.saveMessage(accountId, 'assistant', res.error || `تعذّر فتح ${intent.appLabelAr} على الكمبيوتر.`, [
          {
            kind: 'pc_action',
            title: `تعذّر فتح ${intent.appLabelAr}`,
            lines: [res.error || 'تحقق من اتصال الكمبيوتر وصلاحية التحكم.'],
            targetScope: 'windows',
            execStatus: 'failed',
            data: { commandId, app: intent.app },
          },
        ]);
      }
      return this.saveMessage(
        accountId,
        'assistant',
        `تم فتح «${intent.appLabelAr}» على ${res.desktopName || 'الكمبيوتر'}.`,
        [
          {
            kind: 'pc_action',
            title: `تم فتح: ${intent.appLabelAr}`,
            lines: [`الجهاز: ${res.desktopName || 'Windows'}`],
            targetScope: 'windows',
            execStatus: 'done',
            data: { commandId, app: intent.app, pid: res.data?.pid },
          },
        ]
      );
    }

    if (intent.type === 'pc_open_file') {
      // Refresh PC downloads catalog if online
      await this.hub.executePcCommandForAccount(accountId, { kind: 'sync_downloads' }).catch(() => {});
      const allDl = queryAccountDownloads(this.db, accountId);

      const filterByExt = (item: DownloadCatalogItem) => {
        if (!intent.ext) return true;
        if (intent.ext === 'pdf') return item.name.toLowerCase().endsWith('.pdf') || item.mime.includes('pdf');
        if (intent.ext === 'image') return /\.(png|jpe?g|webp|gif)$/i.test(item.name) || item.mime.startsWith('image/');
        return true;
      };

      const newestDesktop = allDl.find((d) => d.deviceKind === 'desktop' && filterByExt(d));
      const newestPhone = allDl.find((d) => d.deviceKind === 'phone' && filterByExt(d));

      if (intent.targetDevice === 'ambiguous' && newestDesktop && newestPhone && newestDesktop.sha256 !== newestPhone.sha256) {
        this.setState(accountId, {
          pending: { kind: 'disambiguate_recent_file', desktopItem: newestDesktop, phoneItem: newestPhone },
        });
        return this.saveMessage(
          accountId,
          'assistant',
          'يوجد ملف حديث على الكمبيوتر وآخر على الجوال. أي ملف تقصد؟',
          [
            {
              kind: 'info',
              title: 'اختر الملف والجهاز المقصود',
              lines: [
                `الكمبيوتر (${newestDesktop.deviceName}): ${newestDesktop.name}`,
                `الجوال (${newestPhone.deviceName}): ${newestPhone.name}`,
              ],
              targetScope: 'app',
              execStatus: 'needs_confirm',
              buttons: [
                { label: `فتح «${newestDesktop.name}» على الكمبيوتر`, replyText: 'افتحه على الكمبيوتر' },
                { label: `معاينة «${newestPhone.name}» على الجوال`, replyText: 'معاينة على الجوال' },
              ],
            },
          ]
        );
      }

      if (intent.targetDevice === 'phone' || (!newestDesktop && newestPhone)) {
        if (!newestPhone) {
          return this.saveMessage(accountId, 'assistant', 'لم أجد ملفات محمّلة حديثًا على الجوال.');
        }
        return this.saveMessage(accountId, 'assistant', `جاهز لفتح «${newestPhone.name}» على جوالك:`, [
          {
            kind: 'downloads_list',
            title: newestPhone.name,
            lines: [`الحجم: ${formatBytesAr(newestPhone.size)}`],
            targetScope: 'app',
            execStatus: 'done',
            buttons: [
              {
                label: 'فتح / معاينة على الجوال',
                action: 'preview_catalog_item',
                payload: { downloadId: newestPhone.id, name: newestPhone.name, mime: newestPhone.mime },
              },
            ],
          },
        ]);
      }

      const commandId = newId();
      const res = await this.hub.executePcCommandForAccount(accountId, {
        kind: 'open_file',
        filePath: newestDesktop?.localRef || undefined,
        ext: intent.ext,
        commandId,
      });
      if (!res.ok) {
        return this.saveMessage(accountId, 'assistant', res.error || 'تعذّر فتح الملف على الكمبيوتر.', [
          {
            kind: 'pc_action',
            title: 'تعذّر فتح الملف على Windows',
            lines: [res.error || 'لم يتم العثور على ملف مطابق.'],
            targetScope: 'windows',
            execStatus: 'failed',
            data: { commandId },
          },
        ]);
      }
      const openedName = String(res.data?.fileName || newestDesktop?.name || 'الملف');
      return this.saveMessage(accountId, 'assistant', `تم فتح «${openedName}» على الكمبيوتر.`, [
        {
          kind: 'pc_action',
          title: `تم فتح: ${openedName}`,
          lines: [`الجهاز: ${res.desktopName || 'Windows'}`],
          targetScope: 'windows',
          execStatus: 'done',
          data: { commandId, openedPath: res.data?.openedPath },
        },
      ]);
    }

    if (intent.type === 'pc_organize_files') {
      const res = await this.hub.executePcCommandForAccount(accountId, {
        kind: 'organize_preview',
        filterKind: intent.filterKind,
        destFolderName: intent.destFolderName,
      });
      if (!res.ok) {
        return this.saveMessage(accountId, 'assistant', res.error || 'تعذّر فحص الملفات على الكمبيوتر.', [
          {
            kind: 'pc_action',
            title: 'تعذّر معاينة تنظيم الملفات',
            lines: [res.error || 'الكمبيوتر غير متصل'],
            targetScope: 'windows',
            execStatus: 'failed',
          },
        ]);
      }
      const files = (res.data?.files as Array<{ name: string; fullPath: string; size: number }>) || [];
      const destDir = String(res.data?.destDir || '');
      if (files.length === 0) {
        return this.saveMessage(accountId, 'assistant', 'لا توجد ملفات مطابقة مستلمة اليوم لنقلها.');
      }

      this.setState(accountId, {
        pending: {
          kind: 'confirm_organize',
          sourcePaths: files.map((f) => f.fullPath),
          fileNames: files.map((f) => f.name),
          destDir,
          destFolderName: intent.destFolderName,
        },
      });

      return this.saveMessage(
        accountId,
        'assistant',
        `وجدت ${files.length} ملفات لنقلها إلى مجلد «${intent.destFolderName}». راجع المعاينة قبل التنفيذ:`,
        [
          {
            kind: 'confirm',
            title: `معاينة نقل ${files.length} ملفات إلى «${intent.destFolderName}»`,
            lines: [
              `المجلد الهدف: ${destDir}`,
              ...files.map((f, idx) => `${idx + 1}. ${f.name} (${formatBytesAr(f.size)})`),
            ],
            targetScope: 'windows',
            execStatus: 'needs_confirm',
            buttons: [
              { label: 'تنفيذ النقل', replyText: 'تنفيذ النقل' },
              { label: 'إلغاء', replyText: 'إلغاء' },
            ],
            data: { files, destDir, destFolderName: intent.destFolderName },
          },
        ]
      );
    }

    if (intent.type === 'list_downloads') {
      await this.hub.executePcCommandForAccount(accountId, { kind: 'sync_downloads' }).catch(() => {});
      let all = queryAccountDownloads(this.db, accountId);
      if (intent.targetDevice === 'desktop') {
        all = all.filter((d) => d.deviceKind === 'desktop');
      } else if (intent.targetDevice === 'phone') {
        all = all.filter((d) => d.deviceKind === 'phone');
      }
      if (intent.ext === 'pdf') {
        all = all.filter((d) => d.name.toLowerCase().endsWith('.pdf') || d.mime.includes('pdf'));
      }
      const picked = all.slice(0, intent.limit);
      if (picked.length === 0) {
        return this.saveMessage(
          accountId,
          'assistant',
          intent.targetDevice === 'desktop'
            ? 'لا توجد ملفات مسجلة في تنزيلات الكمبيوتر حاليًا.'
            : 'لا توجد ملفات في قسم التنزيلات حاليًا.'
        );
      }

      this.setState(accountId, { lastDownloads: picked });

      const lines = picked.map(
        (item, idx) =>
          `${idx + 1}. ${item.name} — ${formatBytesAr(item.size)} (${item.availableOnBoth ? 'متاح على الجهازين' : item.deviceName})`
      );
      const buttons = picked.map((item, idx) =>
        item.deviceKind === 'desktop'
          ? {
              label: `تنزيل (${idx + 1}) ${item.name}`,
              action: 'download_catalog_item' as const,
              payload: {
                downloadId: item.id,
                name: item.name,
                size: item.size,
                mime: item.mime,
                sha256: item.sha256,
              },
            }
          : {
              label: `معاينة (${idx + 1}) ${item.name}`,
              action: 'preview_catalog_item' as const,
              payload: { downloadId: item.id, name: item.name, mime: item.mime },
            }
      );

      return this.saveMessage(
        accountId,
        'assistant',
        `إليك آخر ${picked.length} ملفات في التنزيلات (يمكنك قول «نزّل الثاني على الآيفون»):`,
        [
          {
            kind: 'downloads_list',
            title: `آخر ${picked.length} ملفات في التنزيلات`,
            lines,
            targetScope: 'app',
            execStatus: 'done',
            buttons,
            data: { items: picked },
          },
        ]
      );
    }

    if (intent.type === 'download_nth_item') {
      const list = state.lastDownloads;
      const target = list[intent.index - 1];
      if (!target) {
        return this.saveMessage(
          accountId,
          'assistant',
          'لم أجد قائمة تنزيلات سابقة لهذا الرقم. اطلب أولًا مثلًا: «ورّني آخر ثلاثة ملفات حمّلتها على البي سي».'
        );
      }
      if (target.deviceKind === 'phone') {
        return this.saveMessage(accountId, 'assistant', `الملف «${target.name}» محفوظ بالفعل على جوالك.`, [
          {
            kind: 'downloads_list',
            title: target.name,
            lines: [`الحجم: ${formatBytesAr(target.size)}`],
            targetScope: 'app',
            execStatus: 'done',
            buttons: [
              {
                label: 'فتح / معاينة الملف',
                action: 'preview_catalog_item',
                payload: { downloadId: target.id, name: target.name, mime: target.mime },
              },
            ],
          },
        ]);
      }

      if (!this.hub.isDeviceOnline(target.deviceId)) {
        return this.saveMessage(
          accountId,
          'assistant',
          `يتطلب تنزيل «${target.name}» أن يكون ${target.deviceName} متصلًا حاليًا.`
        );
      }

      return this.saveMessage(accountId, 'assistant', `جارٍ تنزيل «${target.name}» إلى جوالك...`, [
        {
          kind: 'transfer',
          title: `تنزيل إلى الجوال: ${target.name}`,
          lines: [`المصدر: ${target.deviceName} · ${formatBytesAr(target.size)}`],
          targetScope: 'app',
          execStatus: 'running',
          data: {
            autoDownloadCatalogItem: target,
          },
        },
      ]);
    }

    if (intent.type === 'pc_screenshot') {
      const res = await this.hub.executePcCommandForAccount(accountId, {
        kind: 'screenshot',
        monitorNumber: intent.monitorNumber,
      });
      if (!res.ok) {
        return this.saveMessage(accountId, 'assistant', res.error || 'تعذّر التقاط شاشة الكمبيوتر.');
      }
      return this.saveMessage(accountId, 'assistant', `لقطة شاشة من ${res.desktopName || 'الكمبيوتر'}:`, [
        {
          kind: 'screenshot',
          title: `شاشة ${res.data?.monitorIndex || 1}`,
          lines: [],
          imageUrl: String(res.data?.imageUrl || ''),
          targetScope: 'windows',
          execStatus: 'done',
        },
      ]);
    }

    if (intent.type === 'pc_sys_info') {
      const res = await this.hub.executePcCommandForAccount(accountId, { kind: 'sys_info' });
      if (!res.ok || !res.data) {
        return this.saveMessage(accountId, 'assistant', res.error || 'الكمبيوتر غير متصل.');
      }
      return this.saveMessage(accountId, 'assistant', `حالة ${res.desktopName || 'الكمبيوتر'}:`, [
        {
          kind: 'sys_info',
          title: `موارد النظام (${res.data.hostname})`,
          lines: [
            `المعالج: ${res.data.cpuPct}%`,
            `الذاكرة: ${res.data.usedMemGb} / ${res.data.totalMemGb} GB (${res.data.ramPct}%)`,
            `المساحة الحرة: ${res.data.diskFreeGb} GB`,
          ],
          targetScope: 'windows',
          execStatus: 'done',
        },
      ]);
    }

    // 6. Execute In-App Intents
    if (intent.type === 'ambiguous') {
      const card: AssistantCard = {
        kind: 'info',
        title: intent.question,
        lines: [],
        targetScope: 'app',
        execStatus: 'needs_confirm',
        buttons: intent.options.map((o) => ({ label: o.label, replyText: o.value })),
      };
      return this.saveMessage(accountId, 'assistant', intent.question, [card]);
    }

    if (intent.type === 'create_task') {
      const nowIso = this.now().toISOString();
      const task: TaskRecord = {
        id: newId(),
        accountId,
        title: intent.title,
        notes: '',
        kind: intent.kind,
        date: intent.date,
        startTime: intent.startTime,
        tz,
        durationMin: intent.durationMin,
        priority: 1,
        status: 'todo',
        rrule: intent.rrule,
        seriesId: null,
        originalDate: null,
        exdates: [],
        reminder: intent.reminder,
        version: 1,
        seq: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      saveTaskDirect(this.db, task);
      this.setState(accountId, { lastTaskId: task.id });
      const undoId = this.recordUndo(accountId, 'create_task', { type: 'delete_created', taskId: task.id });
      this.notifyTasksChanged(accountId, [task.id]);

      const lines: string[] = [formatArabicDate(task.date, tz)];
      if (task.startTime) {
        lines.push(formatTimeRangeAr(task.startTime, task.durationMin));
        if (intent.assumedPm) {
          lines.push('تم اعتبار الوقت مساءً');
        }
      } else {
        lines.push(`مهمة مرنة · ${task.durationMin} دقيقة`);
      }

      const buttons: AssistantCard['buttons'] = [
        { label: 'تعديل الموعد', action: 'open_task_edit', payload: { taskId: task.id, date: task.date } },
        { label: 'تراجع', action: 'undo', payload: { undoId } },
      ];

      if (task.reminder.type === 'call') {
        const callTime = task.startTime
          ? addMinutesToHHmm(task.startTime, -task.reminder.offsetMin).time
          : '09:00';
        const verified = this.isPhoneVerified(accountId);
        if (verified) {
          lines.push(`مكالمة تذكير ${formatTime12Ar(callTime)}`);
        } else {
          lines.push(`مكالمة تذكير مطلوبة (${formatTime12Ar(callTime)}) — يلزم تفعيل رقم الهاتف أولًا`);
          buttons.unshift({ label: 'فعّل الاتصال', action: 'open_phone_setup' });
        }
      } else if (task.reminder.type === 'notification') {
        lines.push(`إشعار تذكير قبل الموعد بـ ${task.reminder.offsetMin} دقيقة`);
      }

      const card: AssistantCard = {
        kind: 'task_created',
        title: `تم حفظ: ${task.title}`,
        lines,
        undoId,
        targetScope: 'app',
        execStatus: 'done',
        buttons,
        data: { taskId: task.id, date: task.date },
      };
      return this.saveMessage(accountId, 'assistant', `تمت إضافة «${task.title}»`, [card]);
    }

    if (intent.type === 'get_agenda') {
      const all = this.getActiveTasks(accountId);
      const occs = expandTasksInRange(all, intent.date, intent.date);
      const lines =
        occs.length === 0
          ? ['لا توجد مواعيد أو مهام في هذا اليوم.']
          : occs.map((o) =>
              o.startTime
                ? `${formatTime12Ar(o.startTime)} — ${o.task.title} (${o.task.durationMin} د)`
                : `مهمة مرنة — ${o.task.title} (${o.task.durationMin} د)`
            );
      return this.saveMessage(accountId, 'assistant', `جدول ${formatArabicDate(intent.date, tz)}:`, [
        { kind: 'agenda', title: formatArabicDate(intent.date, tz), lines, targetScope: 'app', execStatus: 'done' },
      ]);
    }

    if (intent.type === 'complete_task') {
      const target = this.findSingleTask(accountId, intent.targetQuery, state.lastTaskId);
      if (!target.task) {
        return this.saveMessage(accountId, 'assistant', target.message!);
      }
      const undoId = this.recordUndo(accountId, 'complete_task', {
        type: 'restore_tasks',
        snapshots: [target.task],
      });
      const nowIso = this.now().toISOString();
      saveTaskDirect(this.db, { ...target.task, status: 'done', updatedAt: nowIso });
      this.notifyTasksChanged(accountId, [target.task.id]);
      return this.saveMessage(accountId, 'assistant', `تم إنجاز «${target.task.title}»`, [
        {
          kind: 'task_updated',
          title: `تم إنجاز: ${target.task.title}`,
          lines: [],
          undoId,
          targetScope: 'app',
          execStatus: 'done',
          buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
          data: { taskId: target.task.id, date: target.task.date },
        },
      ]);
    }

    if (intent.type === 'delete_task') {
      const q = normalizeArabic(intent.targetQuery);
      const matches = this.getActiveTasks(accountId).filter((t) => q && normalizeArabic(t.title).includes(q));
      if (matches.length === 0) {
        return this.saveMessage(accountId, 'assistant', 'لم أجد مهمة مطابقة للحذف.');
      }
      if (matches.length > 1) {
        this.setState(accountId, { pending: { kind: 'confirm_delete', taskIds: matches.map((m) => m.id) } });
        return this.saveMessage(accountId, 'assistant', `وجدت ${matches.length} مهام مطابقة. هل تريد حذفها جميعًا؟`, [
          {
            kind: 'confirm',
            title: `تأكيد حذف ${matches.length} مهام`,
            lines: matches.map((m) => m.title),
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: [
              { label: 'تأكيد الحذف', replyText: 'تأكيد الحذف' },
              { label: 'إلغاء', replyText: 'إلغاء' },
            ],
          },
        ]);
      }
      const t = matches[0];
      const undoId = this.recordUndo(accountId, 'delete_task', { type: 'restore_tasks', snapshots: [t] });
      const nowIso = this.now().toISOString();
      saveTaskDirect(this.db, { ...t, deletedAt: nowIso, updatedAt: nowIso });
      this.notifyTasksChanged(accountId, [t.id]);
      return this.saveMessage(accountId, 'assistant', `تم حذف «${t.title}».`, [
        {
          kind: 'task_updated',
          title: `تم حذف: ${t.title}`,
          lines: [],
          undoId,
          targetScope: 'app',
          execStatus: 'done',
          buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
        },
      ]);
    }

    if (intent.type === 'update_task') {
      const res = this.findSingleTask(accountId, intent.targetQuery, state.lastTaskId);
      if (res.candidates && res.candidates.length > 1) {
        this.setState(accountId, {
          pending: {
            kind: 'disambiguate_task',
            intent: intent as unknown as Record<string, unknown>,
            candidateIds: res.candidates.map((c) => c.id),
          },
        });
        return this.saveMessage(accountId, 'assistant', 'أي مهمة تقصد؟', [
          {
            kind: 'info',
            title: 'اختر المهمة المقصودة',
            lines: [],
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: res.candidates.slice(0, 4).map((c) => ({ label: c.title, replyText: c.title })),
          },
        ]);
      }
      if (!res.task) {
        return this.saveMessage(accountId, 'assistant', res.message!);
      }
      return this.handleUpdateIntent(accountId, res.task, intent, tz, effectiveNowIso);
    }

    if (intent.type === 'plan_overdue') {
      const acct = this.db.prepare('SELECT settings_json FROM accounts WHERE id = ?').get(accountId) as
        | { settings_json: string }
        | undefined;
      const settings = acct?.settings_json ? JSON.parse(acct.settings_json) : {};
      const todayDate = DateTime.fromISO(effectiveNowIso, { zone: tz }).toISODate()!;
      const proposal = proposeOverdueSchedule({
        tasks: this.getActiveTasks(accountId),
        todayDate,
        excludedWeekdays: intent.excludedWeekdays,
        workStartHour: settings.workStartHour || '09:00',
        workEndHour: settings.workEndHour || '22:00',
      });

      const totalPlaced = proposal.days.reduce((s, d) => s + d.items.length, 0);
      if (totalPlaced === 0 && proposal.unscheduled.length === 0) {
        return this.saveMessage(accountId, 'assistant', 'لا توجد مهام مرنة متأخرة لتوزيعها حاليًا.');
      }

      this.setState(accountId, { pending: { kind: 'proposal', proposal } });
      const lines: string[] = [];
      for (const d of proposal.days) {
        if (d.items.length === 0) continue;
        lines.push(`${formatArabicDate(d.date, tz)}: ${d.items.map((i) => `${i.title} (${formatTime12Ar(i.startTime)})`).join('، ')}`);
      }
      if (proposal.unscheduled.length > 0) {
        lines.push(`لم تتسع: ${proposal.unscheduled.map((u) => u.title).join('، ')}`);
      }

      const card: AssistantCard = {
        kind: 'proposal',
        title: `اقتراح توزيع ${totalPlaced} مهام متأخرة`,
        lines,
        targetScope: 'app',
        execStatus: 'needs_confirm',
        buttons: [
          { label: 'تطبيق', replyText: 'تطبيق', action: 'apply_proposal' },
          { label: 'إلغاء', replyText: 'إلغاء', action: 'cancel_proposal' },
        ],
        data: { proposal },
      };
      return this.saveMessage(accountId, 'assistant', 'إليك التوزيع المقترح لمهامك المتأخرة:', [card]);
    }

    if (intent.type === 'open_screen') {
      const desk = this.findOnlineDesktop(accountId);
      if (!desk) {
        return this.saveMessage(accountId, 'assistant', 'الكمبيوتر غير متصل حاليًا، تأكد من تشغيل عميل Windows.');
      }
      const label = intent.screenNumber ? `فتح الشاشة ${intent.screenNumber}` : 'فتح سطح المكتب';
      return this.saveMessage(accountId, 'assistant', `جاهز لـ${label} على ${desk.name}`, [
        {
          kind: 'screen',
          title: label,
          lines: [`الكمبيوتر: ${desk.name}`],
          targetScope: 'windows',
          execStatus: 'done',
          buttons: [
            {
              label,
              action: 'open_screen',
              payload: { desktopId: desk.id, screenNumber: intent.screenNumber },
            },
          ],
        },
      ]);
    }

    if (intent.type === 'start_file_transfer') {
      const desk = this.findOnlineDesktop(accountId);
      if (!desk) {
        return this.saveMessage(accountId, 'assistant', 'الكمبيوتر غير متصل حاليًا لإرسال الملفات.');
      }
      if (!desk.perm_files) {
        return this.saveMessage(accountId, 'assistant', 'صلاحية نقل الملفات غير مفعلة لهذا الجوال في إعدادات الكمبيوتر.');
      }
      return this.saveMessage(accountId, 'assistant', 'اختر الملف الذي تريد إرساله إلى الكمبيوتر:', [
        {
          kind: 'transfer',
          title: 'إرسال ملف إلى الكمبيوتر',
          lines: [`الوجهة: ${desk.name}`],
          targetScope: 'app',
          buttons: [
            {
              label: 'اختر الملف',
              action: 'pick_file',
              payload: { desktopId: desk.id },
            },
          ],
        },
      ]);
    }

    if (intent.type === 'set_calls_enabled') {
      if (intent.enabled) {
        this.setState(accountId, { pending: { kind: 'confirm_enable_calls' } });
        return this.saveMessage(accountId, 'assistant', 'هل تريد تأكيد تفعيل المكالمات التذكيرية؟', [
          {
            kind: 'confirm',
            title: 'تأكيد تفعيل المكالمات',
            lines: ['سيقوم الخادم بالاتصال برقمك الموثّق عند حلول مواعيد التذكير.'],
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: [
              { label: 'نعم، فعّل المكالمات', replyText: 'نعم فعّل المكالمات' },
              { label: 'إلغاء', replyText: 'إلغاء' },
            ],
          },
        ]);
      }
      return this.applyCallsEnabled(accountId, false);
    }

    if (intent.type === 'test_call') {
      if (!this.isPhoneVerified(accountId)) {
        return this.saveMessage(accountId, 'assistant', 'يلزم توثيق رقم الهاتف والموافقة أولًا قبل إجراء مكالمة اختبار.', [
          {
            kind: 'call',
            title: 'إعداد المكالمات مطلوب',
            lines: ['وثّق رقم جوالك في صفحة إعداد المكالمات.'],
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: [{ label: 'فعّل الاتصال', action: 'open_phone_setup' }],
          },
        ]);
      }
      const nowIso = this.now().toISOString();
      const jobId = newId();
      this.db
        .prepare(
          `INSERT INTO call_jobs (id, account_id, kind, scheduled_at, status, attempt, idempotency_key, provider, message_text, created_at, updated_at)
           VALUES (?, ?, 'test', ?, 'scheduled', 1, ?, ?, ?, ?, ?)`
        )
        .run(
          jobId,
          accountId,
          nowIso,
          `test:${jobId}`,
          this.config.callProvider,
          'هذه مكالمة اختبار من المساعد. اضغط 1 للتأكيد أو 2 للتأجيل عشر دقائق.',
          nowIso,
          nowIso
        );
      void this.callScheduler?.tick();
      return this.saveMessage(accountId, 'assistant', 'تمت جدولة مكالمة الاختبار فورًا.', [
        { kind: 'call', title: 'مكالمة اختبار', lines: ['جارٍ الاتصال برقمك الموثّق...'], targetScope: 'app', execStatus: 'done' },
      ]);
    }

    return this.saveMessage(
      accountId,
      'assistant',
      'لم أفهم الطلب تمامًا. جرّب مثلًا: «افتح الحاسبة على البي سي»، أو «ورّني آخر ثلاثة ملفات حمّلتها على البي سي»، أو «عندي اجتماع بكرة الساعة 10 الصباح».'
    );
  }

  private findOnlineDesktop(accountId: string) {
    const rows = this.db
      .prepare(
        `SELECT d.id, d.name, p.perm_files
         FROM pairings p
         JOIN devices d ON d.id = p.desktop_id
         WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`
      )
      .all(accountId) as Array<{ id: string; name: string; perm_files: number }>;
    return rows.find((r) => this.hub.isDeviceOnline(r.id)) ?? null;
  }

  private findSingleTask(
    accountId: string,
    query: string,
    lastTaskId: string | null
  ): { task?: TaskRecord; candidates?: TaskRecord[]; message?: string } {
    const all = this.getActiveTasks(accountId);
    const q = normalizeArabic(query);
    if (!q) {
      if (lastTaskId) {
        const last = all.find((t) => t.id === lastTaskId);
        if (last) return { task: last };
      }
      return { message: 'حدّد اسم المهمة أو الموعد المقصود.' };
    }
    const matches = all.filter((t) => normalizeArabic(t.title).includes(q));
    if (matches.length === 0) return { message: `لم أجد مهمة باسم «${query}».` };
    if (matches.length > 1) return { candidates: matches };
    return { task: matches[0] };
  }

  private handleUpdateIntent(
    accountId: string,
    task: TaskRecord,
    intent: { deltaMin?: number; newTime?: string; newDate?: string; scope?: 'this' | 'following' | 'all' },
    tz: string,
    nowIso: string
  ): AssistantMessageDto {
    const todayDate = DateTime.fromISO(nowIso, { zone: tz }).toISODate()!;
    let occDate = task.date;
    if (task.rrule) {
      const occs = expandTasksInRange(this.getActiveTasks(accountId), todayDate, addDaysIso(todayDate, 60));
      const next = occs.find((o) => o.task.id === task.id);
      if (next) occDate = next.occurrenceDate;
    }

    if (task.rrule && !intent.scope) {
      this.setState(accountId, {
        pending: {
          kind: 'scope_choice',
          taskId: task.id,
          occurrenceDate: occDate,
          deltaMin: intent.deltaMin,
          newTime: intent.newTime,
          newDate: intent.newDate,
        },
      });
      return this.saveMessage(
        accountId,
        'assistant',
        `«${task.title}» موعد متكرر (القادم ${formatArabicDate(occDate, tz)}). هل تريد تعديل هذا الموعد فقط أم هذا الموعد وما بعده؟`,
        [
          {
            kind: 'info',
            title: 'نطاق التعديل للموعد المتكرر',
            lines: [formatArabicDate(occDate, tz)],
            targetScope: 'app',
            execStatus: 'needs_confirm',
            buttons: [
              { label: 'هذا الموعد فقط', replyText: 'هذا الموعد فقط' },
              { label: 'هذا الموعد وما بعده', replyText: 'هذا الموعد وما بعده' },
            ],
          },
        ]
      );
    }

    return this.executeTaskUpdate(
      accountId,
      task,
      {
        occurrenceDate: occDate,
        deltaMin: intent.deltaMin,
        newTime: intent.newTime,
        newDate: intent.newDate,
      },
      intent.scope || 'all',
      tz
    );
  }

  private executeTaskUpdate(
    accountId: string,
    task: TaskRecord,
    patch: { occurrenceDate: string; deltaMin?: number; newTime?: string; newDate?: string },
    scope: 'this' | 'following' | 'all',
    tz: string
  ): AssistantMessageDto {
    const nowIso = this.now().toISOString();
    let nextDate = patch.newDate || patch.occurrenceDate || task.date;
    let nextTime = patch.newTime || task.startTime;

    if (patch.deltaMin && nextTime) {
      const shifted = addMinutesToHHmm(nextTime, patch.deltaMin);
      nextTime = shifted.time;
      if (shifted.dayDelta !== 0) {
        nextDate = addDaysIso(nextDate, shifted.dayDelta);
      }
    }

    if (task.rrule && scope === 'this') {
      const override: TaskRecord = {
        ...task,
        id: newId(),
        date: nextDate,
        startTime: nextTime,
        rrule: null,
        seriesId: task.id,
        originalDate: patch.occurrenceDate,
        exdates: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      saveTaskDirect(this.db, override);
      const undoId = this.recordUndo(accountId, 'override_occ', { type: 'delete_created', taskId: override.id });
      this.notifyTasksChanged(accountId, [task.id, override.id]);
      return this.saveMessage(accountId, 'assistant', `تم تعديل هذا الموعد فقط من «${task.title}».`, [
        {
          kind: 'task_updated',
          title: `تم تعديل: ${task.title} (هذا الموعد فقط)`,
          lines: [
            formatArabicDate(nextDate, tz),
            nextTime ? formatTimeRangeAr(nextTime, task.durationMin) : 'بدون وقت',
          ],
          undoId,
          targetScope: 'app',
          execStatus: 'done',
          buttons: [
            { label: 'تعديل الموعد', action: 'open_task_edit', payload: { taskId: override.id, date: nextDate } },
            { label: 'تراجع', action: 'undo', payload: { undoId } },
          ],
          data: { taskId: override.id, date: nextDate },
        },
      ]);
    }

    if (task.rrule && scope === 'following' && task.date < patch.occurrenceDate) {
      const prevDay = addDaysIso(patch.occurrenceDate, -1);
      const updatedMaster: TaskRecord = {
        ...task,
        rrule: setRRuleUntil(task.rrule, prevDay),
        updatedAt: nowIso,
      };
      const newSeries: TaskRecord = {
        ...task,
        id: newId(),
        date: nextDate,
        startTime: nextTime,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const undoId = this.recordUndo(accountId, 'split_series', {
        type: 'restore_tasks',
        snapshots: [task],
      });
      saveTaskDirect(this.db, updatedMaster);
      saveTaskDirect(this.db, newSeries);
      this.notifyTasksChanged(accountId, [task.id, newSeries.id]);
      return this.saveMessage(accountId, 'assistant', `تم تعديل «${task.title}» لهذا الموعد وما بعده.`, [
        {
          kind: 'task_updated',
          title: `تم تعديل السلسلة: ${task.title}`,
          lines: [formatArabicDate(nextDate, tz), nextTime ? formatTimeRangeAr(nextTime, task.durationMin) : ''],
          undoId,
          targetScope: 'app',
          execStatus: 'done',
          buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
          data: { taskId: newSeries.id, date: nextDate },
        },
      ]);
    }

    const undoId = this.recordUndo(accountId, 'update_task', { type: 'restore_tasks', snapshots: [task] });
    saveTaskDirect(this.db, { ...task, date: nextDate, startTime: nextTime, updatedAt: nowIso });
    this.notifyTasksChanged(accountId, [task.id]);
    return this.saveMessage(accountId, 'assistant', `تم تحديث «${task.title}».`, [
      {
        kind: 'task_updated',
        title: `تم تحديث: ${task.title}`,
        lines: [formatArabicDate(nextDate, tz), nextTime ? formatTimeRangeAr(nextTime, task.durationMin) : ''],
        undoId,
        targetScope: 'app',
        execStatus: 'done',
        buttons: [
          { label: 'تعديل الموعد', action: 'open_task_edit', payload: { taskId: task.id, date: nextDate } },
          { label: 'تراجع', action: 'undo', payload: { undoId } },
        ],
        data: { taskId: task.id, date: nextDate },
      },
    ]);
  }

  private applyProposal(accountId: string, proposal: ScheduleProposal): AssistantMessageDto {
    const allTasks = this.getActiveTasks(accountId);
    const snapshots: TaskRecord[] = [];
    const changedIds: string[] = [];
    const nowIso = this.now().toISOString();

    for (const day of proposal.days) {
      for (const item of day.items) {
        const orig = allTasks.find((t) => t.id === item.taskId);
        if (!orig) continue;
        snapshots.push(orig);
        saveTaskDirect(this.db, {
          ...orig,
          kind: 'appointment',
          date: item.date,
          startTime: item.startTime,
          durationMin: item.durationMin,
          updatedAt: nowIso,
        });
        changedIds.push(orig.id);
      }
    }

    const undoId = this.recordUndo(accountId, 'apply_proposal', { type: 'restore_tasks', snapshots });
    this.notifyTasksChanged(accountId, changedIds);

    return this.saveMessage(accountId, 'assistant', `تم تطبيق الخطة على ${changedIds.length} مهام.`, [
      {
        kind: 'task_updated',
        title: `تمت جدولة ${changedIds.length} مهام`,
        lines: ['انظر تبويب المهام لعرض الجدول المحدّث.'],
        undoId,
        targetScope: 'app',
        execStatus: 'done',
        buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
      },
    ]);
  }

  private applyCallsEnabled(accountId: string, enabled: boolean): AssistantMessageDto {
    const cur = this.db.prepare('SELECT calls_enabled FROM call_settings WHERE account_id = ?').get(accountId) as
      | { calls_enabled: number }
      | undefined;
    const prevEnabled = cur ? Boolean(cur.calls_enabled) : true;

    this.db
      .prepare(
        `INSERT INTO call_settings (account_id, calls_enabled) VALUES (?, ?)
         ON CONFLICT(account_id) DO UPDATE SET calls_enabled = excluded.calls_enabled`
      )
      .run(accountId, enabled ? 1 : 0);

    if (!enabled) {
      this.db
        .prepare(`UPDATE call_jobs SET status = 'canceled', updated_at = ? WHERE account_id = ? AND status = 'scheduled'`)
        .run(this.now().toISOString(), accountId);
    } else {
      this.callScheduler?.reconcileAccountTasks(accountId);
    }

    const undoId = this.recordUndo(accountId, 'set_calls', { type: 'restore_calls_enabled', prevEnabled });
    return this.saveMessage(
      accountId,
      'assistant',
      enabled ? 'تم تفعيل المكالمات التذكيرية.' : 'تم تعطيل جميع المكالمات التذكيرية.',
      [
        {
          kind: 'call',
          title: enabled ? 'المكالمات مفعلة' : 'تم تعطيل جميع المكالمات',
          lines: [],
          undoId,
          targetScope: 'app',
          execStatus: 'done',
          buttons: [{ label: 'تراجع', action: 'undo', payload: { undoId } }],
        },
      ]
    );
  }

  undoAction(accountId: string, actionId: string): { ok: boolean; message: string } {
    const row = this.db
      .prepare('SELECT id, inverse_json, undone_at FROM assistant_actions WHERE id = ? AND account_id = ?')
      .get(actionId, accountId) as { id: string; inverse_json: string; undone_at: string | null } | undefined;

    if (!row) return { ok: false, message: 'الإجراء غير موجود' };
    if (row.undone_at) return { ok: false, message: 'تم التراجع عن هذا الإجراء مسبقًا' };

    const inv = JSON.parse(row.inverse_json) as UndoInverse;
    const nowIso = this.now().toISOString();

    if (inv.type === 'delete_created') {
      const created = this.getActiveTasks(accountId).find((t) => t.id === inv.taskId);
      if (created) {
        saveTaskDirect(this.db, { ...created, deletedAt: nowIso, updatedAt: nowIso });
        this.notifyTasksChanged(accountId, [created.id]);
      }
    } else if (inv.type === 'restore_tasks') {
      const ids: string[] = [];
      for (const snap of inv.snapshots) {
        saveTaskDirect(this.db, { ...snap, updatedAt: nowIso });
        ids.push(snap.id);
      }
      this.notifyTasksChanged(accountId, ids);
    } else if (inv.type === 'restore_calls_enabled') {
      this.db
        .prepare('UPDATE call_settings SET calls_enabled = ? WHERE account_id = ?')
        .run(inv.prevEnabled ? 1 : 0, accountId);
      if (inv.prevEnabled) this.callScheduler?.reconcileAccountTasks(accountId);
    }

    this.db.prepare('UPDATE assistant_actions SET undone_at = ? WHERE id = ?').run(nowIso, actionId);
    return { ok: true, message: 'تم التراجع بنجاح' };
  }
}

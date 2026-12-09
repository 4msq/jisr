import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Send,
  Undo2,
  Upload,
  Monitor,
  PhoneCall,
  CheckCircle2,
  XCircle,
  Download,
  Smartphone,
  Laptop,
  Eye,
  Sparkles,
  Terminal,
  Camera,
  FolderOpen,
  Volume2,
  Globe,
  Cpu,
  ShieldAlert,
  AppWindow,
  Keyboard,
  MousePointer,
  Power,
  Check,
  Copy,
  Play,
  X,
  Loader2,
} from 'lucide-react';
import {
  formatBytesAr,
  type AssistantActionButton,
  type AssistantCard,
  type AssistantCardExecStatus,
  type AssistantMessageDto,
  type AssistantToolStep,
  type DownloadCatalogItem,
} from '@jisr/shared';
import { apiFetch, fetchDevices, phoneWs } from '../lib/api';
import { navContextStore } from '../lib/navContext';
import { downloadsHub, type CatalogDownloadProgress } from '../lib/downloadsHub';
import { taskSyncEngine } from '../lib/sync';
import { rtcSessionManager } from '../rtc/manager';
import { fileTransferEngine, type ActiveTransferView } from '../transfer/engine';
import { StateBox } from './AsyncState';
import { VoiceRecorderBar } from './VoiceRecorderBar';
import { FilePreviewModal } from './FilePreviewModal';
import { AiSettingsCard, type AiStatusDto } from './AiSettingsCard';
import { SpeakMessageButton } from './SpeakMessageButton';
import { getAutoSpeak, speak } from '../lib/tts';

const EXEC_STATUS_BADGE: Record<AssistantCardExecStatus, { label: string; cls: string }> = {
  running: { label: 'جارٍ التنفيذ', cls: 'badge-warning' },
  done: { label: 'تم', cls: 'badge-success' },
  needs_confirm: { label: 'يحتاج إلى تأكيد', cls: 'badge-warning' },
  failed: { label: 'تعذّر التنفيذ', cls: 'badge-danger' },
};

function ToolStepIcon({ tool }: { tool: string }) {
  switch (tool) {
    case 'run_shell':
      return <Terminal size={13} />;
    case 'look_at_screen':
      return <Camera size={13} />;
    case 'list_dir':
    case 'read_text_file':
    case 'write_text_file':
    case 'file_op':
    case 'open_file':
      return <FolderOpen size={13} />;
    case 'send_file_to_phone':
      return <Download size={13} />;
    case 'request_file_from_phone':
      return <Upload size={13} />;
    case 'volume_control':
    case 'media_control':
      return <Volume2 size={13} />;
    case 'open_url':
      return <Globe size={13} />;
    case 'sys_info':
    case 'process_list':
    case 'process_kill':
      return <Cpu size={13} />;
    case 'window_list':
    case 'window_focus':
    case 'window_action':
    case 'launch_app':
      return <AppWindow size={13} />;
    case 'type_text':
    case 'key_combo':
      return <Keyboard size={13} />;
    case 'mouse_action':
      return <MousePointer size={13} />;
    case 'power_action':
      return <Power size={13} />;
    default:
      return <Sparkles size={13} />;
  }
}

function renderInlineMarkdown(line: string, keyPrefix: string): React.ReactNode[] {
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, idx) => {
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return <strong key={`${keyPrefix}-b-${idx}`}>{tok.slice(2, -2)}</strong>;
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code
          key={`${keyPrefix}-c-${idx}`}
          dir="ltr"
          style={{
            display: 'inline-block',
            padding: '1px 6px',
            borderRadius: 6,
            background: 'rgba(15, 23, 42, 0.22)',
            border: '0.5px solid rgba(255, 255, 255, 0.14)',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            fontSize: '0.84em',
          }}
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={`${keyPrefix}-t-${idx}`}>{tok}</React.Fragment>;
  });
}

const RUNNABLE_LANGS = new Set(['powershell', 'ps1', 'ps', 'cmd', 'bat', 'bash', 'sh', 'shell']);

function RichCodeCard({
  lang,
  code,
  onRunOnPc,
}: {
  lang: string;
  code: string;
  onRunOnPc?: (cmd: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const canRun = Boolean(onRunOnPc && (RUNNABLE_LANGS.has(lang.toLowerCase()) || (!lang && code.length < 220)));

  return (
    <div
      style={{
        borderRadius: 12,
        overflow: 'hidden',
        background: 'rgba(9, 14, 26, 0.82)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
      }}
    >
      <div
        className="row-between"
        style={{
          padding: '6px 10px',
          background: 'rgba(255, 255, 255, 0.05)',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          gap: 8,
        }}
      >
        <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'monospace' }}>
          {lang || 'code'}
        </span>
        <div className="row" style={{ gap: 6 }}>
          {canRun && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ padding: '3px 8px', fontSize: '0.72rem' }}
              onClick={() => onRunOnPc?.(code)}
            >
              <Play size={11} />
              <span>تشغيل على الكمبيوتر</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => {
              void navigator.clipboard?.writeText(code);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? 'نُسخ' : 'نسخ'}</span>
          </button>
        </div>
      </div>
      <pre
        dir="ltr"
        style={{
          margin: 0,
          padding: '10px 12px',
          color: '#E6F1FF',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: '0.78rem',
          lineHeight: 1.5,
          overflowX: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          textAlign: 'left',
        }}
      >
        {code}
      </pre>
    </div>
  );
}

function RichTableCard({ rawLines }: { rawLines: string[] }) {
  const [copied, setCopied] = useState(false);
  const parseRow = (line: string) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());

  const headers = parseRow(rawLines[0] || '');
  const dataRows = rawLines
    .slice(2)
    .filter((l) => l.includes('|'))
    .map(parseRow);

  return (
    <div
      style={{
        borderRadius: 12,
        overflow: 'hidden',
        border: '1px solid var(--border)',
        background: 'rgba(255, 255, 255, 0.04)',
      }}
    >
      <div
        className="row-between"
        style={{
          padding: '5px 10px',
          background: 'rgba(255, 255, 255, 0.05)',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <span style={{ fontSize: '0.74rem', fontWeight: 600 }}>جدول مقارنة</span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          style={{ padding: '2px 8px', fontSize: '0.72rem' }}
          onClick={() => {
            void navigator.clipboard?.writeText(rawLines.join('\n'));
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? 'نُسخ ✓' : 'نسخ الجدول'}</span>
        </button>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
          <thead>
            <tr style={{ background: 'rgba(10, 132, 255, 0.12)' }}>
              {headers.map((h, i) => (
                <th
                  key={i}
                  style={{
                    padding: '7px 10px',
                    textAlign: 'right',
                    fontWeight: 700,
                    borderBottom: '1px solid var(--border)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {renderInlineMarkdown(h, `th-${i}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {dataRows.map((row, rIdx) => (
              <tr
                key={rIdx}
                style={{
                  background: rIdx % 2 === 1 ? 'rgba(255, 255, 255, 0.03)' : 'transparent',
                }}
              >
                {headers.map((_, cIdx) => (
                  <td
                    key={cIdx}
                    style={{
                      padding: '6px 10px',
                      borderBottom: '1px solid rgba(255,255,255,0.06)',
                      verticalAlign: 'top',
                    }}
                  >
                    {renderInlineMarkdown(row[cIdx] || '', `td-${rIdx}-${cIdx}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RichMetricsStrip({ text }: { text: string }) {
  const cpuMatch = text.match(/(?:المعالج|CPU)[^0-9]{0,16}(\d{1,3})\s*%/i);
  const ramMatch = text.match(/(?:الرام|الذاكرة|RAM)[^0-9]{0,16}(\d{1,3})\s*%/i);
  const diskMatch = text.match(/(?:القرص|التخزين|Disk)[^0-9]{0,16}(\d{1,3})\s*%/i);
  const items: Array<{ label: string; pct: number }> = [];
  if (cpuMatch) items.push({ label: 'المعالج (CPU)', pct: Math.min(100, Number(cpuMatch[1])) });
  if (ramMatch) items.push({ label: 'الرام (RAM)', pct: Math.min(100, Number(ramMatch[1])) });
  if (diskMatch) items.push({ label: 'القرص (Disk)', pct: Math.min(100, Number(diskMatch[1])) });
  if (items.length < 2) return null;

  return (
    <div
      className="col"
      style={{
        gap: 6,
        padding: '8px 10px',
        borderRadius: 12,
        background: 'rgba(10, 132, 255, 0.08)',
        border: '1px solid rgba(10, 132, 255, 0.22)',
      }}
    >
      {items.map((it) => (
        <div key={it.label} className="col" style={{ gap: 3 }}>
          <div className="row-between" style={{ fontSize: '0.76rem' }}>
            <span>{it.label}</span>
            <strong>{it.pct}%</strong>
          </div>
          <div style={{ height: 6, borderRadius: 99, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
            <div
              style={{
                width: `${it.pct}%`,
                height: '100%',
                borderRadius: 99,
                background: it.pct >= 85 ? '#ff453a' : it.pct >= 65 ? '#ff9f0a' : '#34c759',
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function RichArabicText({ text, onRunOnPc }: { text: string; onRunOnPc?: (cmd: string) => void }) {
  const segments = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="col" style={{ gap: 6 }}>
      <RichMetricsStrip text={text} />
      {segments.map((seg, sIdx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const body = seg.slice(3, -3);
          const langMatch = body.match(/^([a-zA-Z0-9_-]+)\r?\n/);
          const lang = langMatch ? langMatch[1] : '';
          const inner = (langMatch ? body.slice(langMatch[0].length) : body).trim();
          return <RichCodeCard key={`code-${sIdx}`} lang={lang} code={inner} onRunOnPc={onRunOnPc} />;
        }

        const lines = seg.split(/\r?\n/);
        const nodes: React.ReactNode[] = [];
        let bulletBuf: string[] = [];

        const flushBullets = (idx: number) => {
          if (bulletBuf.length === 0) return;
          nodes.push(
            <ul
              key={`ul-${sIdx}-${idx}`}
              style={{ margin: '2px 0', paddingInlineStart: 18, display: 'flex', flexDirection: 'column', gap: 3 }}
            >
              {bulletBuf.map((b, bIdx) => (
                <li key={bIdx}>{renderInlineMarkdown(b, `li-${sIdx}-${idx}-${bIdx}`)}</li>
              ))}
            </ul>
          );
          bulletBuf = [];
        };

        for (let lIdx = 0; lIdx < lines.length; lIdx++) {
          const line = lines[lIdx];
          const trimmed = line.trim();

          // Detect Markdown table block: header line with | followed by separator |---|
          if (
            trimmed.includes('|') &&
            lIdx + 1 < lines.length &&
            /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[lIdx + 1].trim())
          ) {
            flushBullets(lIdx);
            const tableLines = [lines[lIdx], lines[lIdx + 1]];
            let j = lIdx + 2;
            while (j < lines.length && lines[j].trim().includes('|')) {
              tableLines.push(lines[j]);
              j++;
            }
            nodes.push(<RichTableCard key={`tbl-${sIdx}-${lIdx}`} rawLines={tableLines} />);
            lIdx = j - 1;
            continue;
          }

          if (/^[-•*]\s+/.test(trimmed)) {
            bulletBuf.push(trimmed.replace(/^[-•*]\s+/, ''));
          } else {
            flushBullets(lIdx);
            if (trimmed) {
              nodes.push(
                <div key={`p-${sIdx}-${lIdx}`} style={{ lineHeight: 1.55 }}>
                  {renderInlineMarkdown(line, `ln-${sIdx}-${lIdx}`)}
                </div>
              );
            }
          }
        }
        flushBullets(lines.length);
        return <React.Fragment key={`seg-${sIdx}`}>{nodes}</React.Fragment>;
      })}
    </div>
  );
}

export interface AssistantChatPanelProps {
  inDesktopStream?: boolean;
  desktopId?: string;
  desktopName?: string;
  viewOnly?: boolean;
  onEnableControlMode?: () => void;
}

export const AssistantChatPanel: React.FC<AssistantChatPanelProps> = ({
  inDesktopStream = false,
  desktopId,
  desktopName,
  viewOnly = false,
  onEnableControlMode,
}) => {
  const navigate = useNavigate();
  const [messages, setMessages] = useState<AssistantMessageDto[]>([]);
  const [inputText, setInputText] = useState(() => navContextStore.getAssistant().draft);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [undoneIds, setUndoneIds] = useState<Set<string>>(new Set());
  const [resolvedConfirmTokens, setResolvedConfirmTokens] = useState<Record<string, 'approved' | 'rejected'>>({});
  const [confirmingToken, setConfirmingToken] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatusDto | null>(null);
  const [showAiSetup, setShowAiSetup] = useState(false);
  const [voiceRecordingActive, setVoiceRecordingActive] = useState(false);

  const [chatTransferId, setChatTransferId] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<ActiveTransferView[]>(fileTransferEngine.getTransfers());
  const [catalogPulls, setCatalogPulls] = useState<CatalogDownloadProgress[]>(downloadsHub.getActivePulls());
  const [trackedCatalogIds, setTrackedCatalogIds] = useState<string[]>([]);

  // Inline file preview modal inside chat
  const [previewState, setPreviewState] = useState<{
    file: File;
    item: DownloadCatalogItem;
    isLocal: boolean;
  } | null>(null);

  const scrollBoxRef = useRef<HTMLDivElement | null>(null);
  const filePickRef = useRef<HTMLInputElement | null>(null);
  const pendingUploadDesktopId = useRef<string>('');
  const pendingUploadOpts = useRef<{ destFolder?: string; openAfterSave?: boolean }>({});
  const autoTriggeredMsgIds = useRef<Set<string>>(new Set());
  const pendingCommandCheckRef = useRef<{ commandId: string; desktopId: string } | null>(null);

  useEffect(() => {
    navContextStore.patchAssistant({ draft: inputText });
  }, [inputText]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    const load = async () => {
      try {
        const [msgRes, statusRes] = await Promise.allSettled([
          apiFetch<{ messages: AssistantMessageDto[] }>('/api/assistant/messages'),
          apiFetch<AiStatusDto>('/api/ai/status'),
        ]);
        if (msgRes.status === 'fulfilled') {
          setMessages(msgRes.value.messages);
          for (const m of msgRes.value.messages) autoTriggeredMsgIds.current.add(m.id);
        }
        if (statusRes.status === 'fulfilled') {
          setAiStatus(statusRes.value);
        }
      } catch {
        // ignore offline history fetch failure
      } finally {
        setLoadingHistory(false);
      }
    };
    void load();

    const unsubTr = fileTransferEngine.subscribe(() => {
      setTransfers(fileTransferEngine.getTransfers());
    });
    const unsubDl = downloadsHub.subscribe(() => {
      setCatalogPulls(downloadsHub.getActivePulls());
    });
    const unsubWs = phoneWs.onStatus((online) => {
      if (online && pendingCommandCheckRef.current) {
        const { commandId, desktopId: deskId } = pendingCommandCheckRef.current;
        pendingCommandCheckRef.current = null;
        void phoneWs
          .sendPcCommand(deskId, { kind: 'check_command', targetCommandId: commandId })
          .then((res) => {
            if (res.ok && res.data?.status === 'done') {
              setSendError(null);
            }
          })
          .catch(() => {});
      }
    });

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      unsubTr();
      unsubDl();
      unsubWs();
    };
  }, []);

  useEffect(() => {
    const el = scrollBoxRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, [messages, sending, chatTransferId, catalogPulls]);

  const startCatalogDownloadInChat = async (item: DownloadCatalogItem) => {
    setTrackedCatalogIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
    try {
      await downloadsHub.downloadToPhone(item);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'تعذّر تنزيل الملف إلى الجوال');
    }
  };

  const openCatalogPreviewInChat = async (item: DownloadCatalogItem) => {
    try {
      const localCopy = await downloadsHub.findLocalBlobForItem(item);
      const file = localCopy || (await downloadsHub.fetchPreviewFile(item));
      setPreviewState({ file, item, isLocal: Boolean(localCopy) });
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'تعذّر فتح معاينة الملف');
    }
  };

  const handleConfirmAction = async (token: string, approve: boolean) => {
    if (confirmingToken || resolvedConfirmTokens[token]) return;
    setConfirmingToken(token);
    setSendError(null);
    try {
      const res = await apiFetch<{ ok: boolean; reply?: AssistantMessageDto }>('/api/assistant/confirm', {
        method: 'POST',
        body: JSON.stringify({ token, approve }),
      });
      setResolvedConfirmTokens((prev) => ({ ...prev, [token]: approve ? 'approved' : 'rejected' }));
      if (res.reply) {
        setMessages((prev) => [...prev, res.reply!]);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'تعذّر تنفيذ التأكيد');
    } finally {
      setConfirmingToken(null);
    }
  };

  const sendMessage = async (textToSend: string, opts: { lowConfidence?: boolean } = {}) => {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;

    setSending(true);
    setSendError(null);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';

    try {
      const res = await apiFetch<{ userMessage: AssistantMessageDto; reply: AssistantMessageDto }>(
        '/api/assistant/message',
        {
          method: 'POST',
          body: JSON.stringify({
            text: trimmed,
            tz,
            now: new Date().toISOString(),
            context: {
              inDesktopStream,
              desktopId,
              viewOnly,
              lowConfidence: opts.lowConfidence,
            },
          }),
        }
      );

      setMessages((prev) => [...prev, res.userMessage, res.reply]);
      if (textToSend === inputText) setInputText('');
      void taskSyncEngine.syncNow();
      if (getAutoSpeak() && res.reply.text) {
        void speak(res.reply.text, { id: res.reply.id });
      }

      for (const c of res.reply.cards) {
        if (typeof c.data?.commandId === 'string' && desktopId) {
          pendingCommandCheckRef.current = { commandId: c.data.commandId, desktopId };
        }
        if (c.data?.autoDownloadCatalogItem && !autoTriggeredMsgIds.current.has(res.reply.id)) {
          autoTriggeredMsgIds.current.add(res.reply.id);
          const item = c.data.autoDownloadCatalogItem as DownloadCatalogItem;
          void startCatalogDownloadInChat(item);
        }
      }
    } catch (err) {
      setSendError(
        err instanceof Error
          ? `${err.message} (إذا انقطع الاتصال أثناء التنفيذ، سيتحقق التطبيق من حالة العملية عند عودة الاتصال)`
          : 'تعذّر إرسال الرسالة'
      );
    } finally {
      setSending(false);
    }
  };

  const handleCardButton = async (btn: AssistantActionButton) => {
    if (btn.action === 'enable_control_mode') {
      onEnableControlMode?.();
      return;
    }

    if (btn.action === 'confirm_action' && btn.payload?.token) {
      await handleConfirmAction(String(btn.payload.token), Boolean(btn.payload.approve));
      return;
    }

    if (btn.action === 'undo' && btn.payload?.undoId) {
      const undoId = String(btn.payload.undoId);
      try {
        await apiFetch(`/api/assistant/undo/${undoId}`, { method: 'POST', body: '{}' });
        setUndoneIds((prev) => new Set(prev).add(undoId));
        void taskSyncEngine.syncNow();
      } catch (err) {
        setSendError(err instanceof Error ? err.message : 'تعذّر التراجع');
      }
      return;
    }

    if (btn.action === 'open_phone_setup') {
      const returnPath = inDesktopStream ? '/computer' : '/assistant';
      navigate(`/phone-setup?returnTo=${encodeURIComponent(returnPath)}`);
      return;
    }

    if (btn.action === 'open_task_edit' && btn.payload?.taskId) {
      const taskId = String(btn.payload.taskId);
      const dateParam = btn.payload.date ? `&date=${encodeURIComponent(String(btn.payload.date))}` : '';
      navigate(`/tasks?editTaskId=${encodeURIComponent(taskId)}${dateParam}`);
      return;
    }

    if (btn.action === 'open_screen') {
      const targetDeskId = String(btn.payload?.desktopId || '');
      const screenNum = btn.payload?.screenNumber ? `&monitor=${btn.payload.screenNumber}` : '';
      navigate(`/computer?desktopId=${targetDeskId}&autoStart=1${screenNum}`);
      return;
    }

    if (btn.action === 'pick_file') {
      pendingUploadDesktopId.current = String(btn.payload?.desktopId || '');
      pendingUploadOpts.current = {
        destFolder: typeof btn.payload?.destFolder === 'string' ? btn.payload.destFolder : undefined,
        openAfterSave: Boolean(btn.payload?.openAfterSave),
      };
      filePickRef.current?.click();
      return;
    }

    if (btn.action === 'download_catalog_item' && btn.payload?.downloadId) {
      const dlId = String(btn.payload.downloadId);
      const cat = await downloadsHub.loadCatalog();
      const found = cat.items.find((x) => x.id === dlId);
      if (found) {
        await startCatalogDownloadInChat(found);
      }
      return;
    }

    if (btn.action === 'preview_catalog_item' && btn.payload?.downloadId) {
      const dlId = String(btn.payload.downloadId);
      const cat = await downloadsHub.loadCatalog();
      const found = cat.items.find((x) => x.id === dlId);
      if (found) {
        await openCatalogPreviewInChat(found);
      }
      return;
    }

    if (btn.replyText) {
      await sendMessage(btn.replyText);
    }
  };

  const handleCardTap = (card: AssistantCard) => {
    if ((card.kind === 'task_created' || card.kind === 'task_updated') && card.data?.taskId) {
      const taskId = String(card.data.taskId);
      const dateParam = card.data.date ? `&date=${encodeURIComponent(String(card.data.date))}` : '';
      navigate(`/tasks?editTaskId=${encodeURIComponent(taskId)}${dateParam}`);
    }
  };

  const handleChatFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    const opts = pendingUploadOpts.current;
    pendingUploadOpts.current = {};

    // Fast direct HTTPS chunked upload straight to the paired PC (works without waiting for WebRTC!)
    try {
      await downloadsHub.handleUploadRequest({
        reqId: `chat_up_${Date.now()}`,
        destFolder: opts.destFolder,
        openAfterSave: opts.openAfterSave,
        prompt: `إرسال ${files.length === 1 ? files[0].name : `${files.length} ملفات`} إلى الكمبيوتر`,
      });
      await downloadsHub.uploadFilesForActiveRequest(files);
      return;
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'تعذّر إرسال الملف إلى الكمبيوتر.');
    }

    // Fallback to WebRTC DataChannel if needed
    const ids = await fileTransferEngine.queueUploads(files, 'default-downloads');
    setChatTransferId(ids[0]);

    if (!fileTransferEngine.isChannelOpen()) {
      const list = await fetchDevices();
      const desk =
        list.find((d) => d.deviceId === pendingUploadDesktopId.current) ??
        list.find((d) => d.online);
      if (desk && desk.online) {
        void rtcSessionManager.start(desk, 'files');
      } else {
        setSendError('الكمبيوتر غير متصل لبدء النقل.');
      }
    }
  };

  const activeChatTransfer = chatTransferId
    ? transfers.find((t) => t.transferId === chatTransferId)
    : undefined;

  const visibleCatalogPulls = catalogPulls.filter((p) => trackedCatalogIds.includes(p.downloadId));

  const suggestions = inDesktopStream
    ? [
        'خذ لقطة شاشة وقل لي وش مفتوح',
        'افتح كروم على يوتيوب',
        'اخفض الصوت إلى 30%',
        'آخر الملفات على الكمبيوتر',
      ]
    : [
        'كيف الطقس اليوم؟',
        'كم الساعة الآن؟',
        'خذ لقطة شاشة من الكمبيوتر',
        'افحص موارد الكمبيوتر',
        'افتح الحاسبة على البي سي',
        'ورّني آخر الملفات المحمّلة',
      ];

  const renderStepsChips = (steps?: AssistantToolStep[]) => {
    if (!steps || steps.length === 0) return null;
    return (
      <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {steps.map((step, idx) => (
          <div
            key={`${step.tool}-${idx}`}
            title={step.detail || step.label}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '4px 9px',
              borderRadius: 999,
              fontSize: '0.76rem',
              fontWeight: 600,
              background: step.ok ? 'rgba(52, 199, 89, 0.14)' : 'rgba(255, 69, 58, 0.14)',
              border: `0.5px solid ${step.ok ? 'rgba(52, 199, 89, 0.36)' : 'rgba(255, 69, 58, 0.36)'}`,
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              color: 'inherit',
              maxWidth: '100%',
            }}
          >
            <ToolStepIcon tool={step.tool} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 210 }}>
              {step.label}
            </span>
            {step.ok ? (
              <CheckCircle2 size={13} color="var(--success)" style={{ flexShrink: 0 }} />
            ) : (
              <XCircle size={13} color="var(--danger)" style={{ flexShrink: 0 }} />
            )}
          </div>
        ))}
      </div>
    );
  };

  return (
    <div
      className={inDesktopStream ? 'col chat-panel-embedded' : 'chat-panel-shell'}
      onPointerDown={(e) => {
        if (inDesktopStream) e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (inDesktopStream) e.stopPropagation();
      }}
    >
      {inDesktopStream && (
        <div className="row-between" style={{ paddingBottom: 6, borderBottom: '0.5px solid var(--border)' }}>
          <div className="row" style={{ gap: 8 }}>
            <Laptop size={18} color="var(--primary)" />
            <strong>التحكم في {desktopName || 'كمبيوتري'}</strong>
          </div>
          {viewOnly && (
            <span className="badge badge-warning">
              <Eye size={13} /> مشاهدة فقط
            </span>
          )}
        </div>
      )}

      {!isOnline && (
        <StateBox
          kind="offline"
          title="المساعد يحتاج اتصالًا بالإنترنت"
          reason="لا يمكنك إرسال أوامر جديدة أثناء انقطاع الاتصال، لكن يمكنك إدارة المهام من تبويب المهام دون إنترنت."
        />
      )}

      {aiStatus && !aiStatus.configured && (
        <div
          className="card col"
          style={{
            padding: 12,
            gap: 8,
            background: 'rgba(10, 132, 255, 0.10)',
            borderColor: 'rgba(10, 132, 255, 0.30)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
          }}
        >
          <div className="row-between" style={{ gap: 8 }}>
            <div className="row" style={{ gap: 8 }}>
              <Sparkles size={17} color="var(--primary)" />
              <strong style={{ fontSize: '0.9rem' }}>فعّل ذكاء Gemini للتحكم الكامل بالكمبيوتر</strong>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setShowAiSetup((v) => !v)}
            >
              {showAiSetup ? 'إخفاء' : 'إعداد المفتاح'}
            </button>
          </div>
          {showAiSetup && (
            <AiSettingsCard
              compact
              onConfigured={(next) => {
                setAiStatus(next);
                setShowAiSetup(false);
              }}
            />
          )}
        </div>
      )}

      {loadingHistory && <StateBox kind="loading" title="جارٍ تحميل المحادثة..." />}

      <div
        ref={scrollBoxRef}
        className={inDesktopStream ? 'col chat-messages-embedded' : 'chat-messages-scroll'}
      >
        {messages.length === 0 && !loadingHistory && (
          <div className="chat-welcome-card">
            <div className="chat-welcome-head">
              <img src="/icon.svg?v=bridge1" alt="" width={34} height={34} className="chat-welcome-icon" />
              <div className="col" style={{ gap: 2, minInlineSize: 0 }}>
                <strong style={{ fontSize: '0.96rem' }}>
                  {inDesktopStream ? `مساعد الكمبيوتر (${desktopName || 'Windows'})` : 'أهلًا بك في مساعد جسر الذكي'}
                </strong>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  اسأل عن أي شيء أو اطلب تنفيذ أوامر مباشرة على كمبيوترك
                </span>
              </div>
              {aiStatus?.configured && (
                <span className="badge badge-success" style={{ fontSize: '0.7rem', flexShrink: 0 }}>
                  <Sparkles size={11} /> مفعّل
                </span>
              )}
            </div>
            <div className="chat-suggestions-grid">
              {suggestions.map((ex) => (
                <button
                  key={ex}
                  type="button"
                  className="chat-suggestion-chip"
                  onClick={() => void sendMessage(ex)}
                >
                  {ex}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div
            key={m.id}
            className={`chat-bubble ${m.role === 'user' ? 'user' : 'bot'}`}
            data-testid={`chat-msg-${m.role}`}
          >
            {m.role === 'assistant' && renderStepsChips(m.metadata?.steps)}
            {m.role === 'assistant' ? (
              <div className="col" style={{ gap: 6 }}>
                <RichArabicText
                  text={m.text}
                  onRunOnPc={(cmd) => void sendMessage(`نفّذ هذا الأمر على الكمبيوتر:\n\`\`\`powershell\n${cmd}\n\`\`\``)}
                />
                {m.text && (
                  <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ padding: '4px 8px', fontSize: '0.72rem' }}
                      onClick={() => void navigator.clipboard?.writeText(m.text)}
                      aria-label="نسخ الرد"
                    >
                      <Copy size={12} />
                      <span>نسخ</span>
                    </button>
                    <SpeakMessageButton text={m.text} messageId={m.id} />
                  </div>
                )}
              </div>
            ) : (
              <div>{m.text}</div>
            )}

            {m.cards.map((card, cIdx) => {
              const isTaskCard = Boolean(
                (card.kind === 'task_created' || card.kind === 'task_updated') && card.data?.taskId
              );
              const confirmToken =
                card.kind === 'confirm' && typeof card.data?.token === 'string' ? card.data.token : null;
              const confirmOutcome = confirmToken ? resolvedConfirmTokens[confirmToken] : undefined;
              const isConfirmLoading = Boolean(confirmToken && confirmingToken === confirmToken);
              const execBadge = card.execStatus ? EXEC_STATUS_BADGE[card.execStatus] : null;

              if (confirmToken) {
                return (
                  <div
                    key={cIdx}
                    className="chat-card"
                    style={{
                      background: 'rgba(255, 159, 10, 0.12)',
                      border: '1px solid rgba(255, 159, 10, 0.38)',
                      backdropFilter: 'blur(18px)',
                      WebkitBackdropFilter: 'blur(18px)',
                    }}
                  >
                    <div className="row-between" style={{ gap: 6, marginBottom: 6 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <ShieldAlert size={16} color="var(--warning)" />
                        <strong>{card.title}</strong>
                      </div>
                      <span
                        className={`badge ${
                          confirmOutcome === 'approved'
                            ? 'badge-success'
                            : confirmOutcome === 'rejected'
                              ? 'badge-muted'
                              : 'badge-warning'
                        }`}
                      >
                        {confirmOutcome === 'approved'
                          ? 'تم التأكيد'
                          : confirmOutcome === 'rejected'
                            ? 'تم الإلغاء'
                            : 'يتطلب تأكيدًا'}
                      </span>
                    </div>
                    {card.lines.map((line, lIdx) => (
                      <div key={lIdx} style={{ fontSize: '0.88rem', marginBottom: 4 }}>
                        <bdi dir="auto">{line}</bdi>
                      </div>
                    ))}
                    {!confirmOutcome && (
                      <div className="row" style={{ gap: 8, marginTop: 10 }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={isConfirmLoading}
                          onClick={() => void handleConfirmAction(confirmToken, true)}
                        >
                          {isConfirmLoading ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                          <span>تأكيد التنفيذ</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isConfirmLoading}
                          onClick={() => void handleConfirmAction(confirmToken, false)}
                        >
                          <X size={14} />
                          <span>إلغاء</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              }

              return (
                <div
                  key={cIdx}
                  className="chat-card"
                  style={{ cursor: isTaskCard ? 'pointer' : 'default' }}
                  onClick={() => isTaskCard && handleCardTap(card)}
                >
                  <div className="row-between" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                    <div className="row" style={{ gap: 6 }}>
                      {card.kind === 'screen' && <Monitor size={15} />}
                      {card.kind === 'transfer' && <Upload size={15} />}
                      {card.kind === 'downloads_list' && <Download size={15} />}
                      {card.kind === 'call' && <PhoneCall size={15} />}
                      {card.kind === 'screenshot' && <Camera size={15} />}
                      <strong>{card.title}</strong>
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      {card.targetScope && (
                        <span className="badge badge-muted">
                          {card.targetScope === 'windows' ? (
                            <>
                              <Laptop size={12} /> تنفيذ على Windows
                            </>
                          ) : (
                            <>
                              <Smartphone size={12} /> إجراء داخل التطبيق
                            </>
                          )}
                        </span>
                      )}
                      {execBadge && <span className={`badge ${execBadge.cls}`}>{execBadge.label}</span>}
                    </div>
                  </div>

                  {card.imageUrl && (
                    <img
                      src={card.imageUrl}
                      alt={card.title}
                      style={{ inlineSize: '100%', borderRadius: 10, marginBottom: 6 }}
                    />
                  )}

                  {card.lines.map((line, lIdx) => (
                    <div key={lIdx} className="muted" style={{ fontSize: '0.86rem' }}>
                      <bdi dir="auto">{line}</bdi>
                    </div>
                  ))}

                  {card.buttons && card.buttons.length > 0 && (
                    <div
                      className="row"
                      style={{ flexWrap: 'wrap', gap: 6, marginTop: 8 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {card.buttons.map((b, bIdx) => {
                        const isUndone =
                          b.action === 'undo' && b.payload?.undoId && undoneIds.has(String(b.payload.undoId));
                        return (
                          <button
                            key={bIdx}
                            type="button"
                            disabled={Boolean(isUndone)}
                            className={`btn btn-sm ${b.action === 'undo' ? 'btn-secondary' : 'btn-primary'}`}
                            onClick={() => void handleCardButton(b)}
                          >
                            {b.action === 'undo' && <Undo2 size={14} />}
                            <span>{isUndone ? 'تم التراجع' : b.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}

        {/* Live catalog downloads triggered from Assistant ("نزّل الثاني على الآيفون") */}
        {visibleCatalogPulls.map((pull) => (
          <div key={pull.downloadId} className="chat-bubble bot" data-testid="chat-catalog-transfer-card">
            <div className="chat-card col" style={{ gap: 6 }}>
              <div className="row-between">
                <strong>
                  {pull.status === 'completed'
                    ? 'اكتمل التنزيل إلى الجوال'
                    : pull.status === 'failed'
                      ? 'تعذّر التنزيل'
                      : 'بدأ النقل'}
                </strong>
                <span className="badge badge-success">{pull.progressPct}%</span>
              </div>
              <div className="muted">
                <bdi dir="auto">{pull.name}</bdi> · <span className="ltr-inline">{formatBytesAr(pull.size)}</span>
              </div>
              <div className="gauge-track">
                <div className="gauge-fill" style={{ width: `${pull.progressPct}%` }} />
              </div>
              {pull.status === 'completed' && (
                <div className="row-between" style={{ marginTop: 4 }}>
                  <span className="row" style={{ color: 'var(--success)', fontSize: '0.82rem' }}>
                    <CheckCircle2 size={15} />
                    <span>تم التحقق من السلامة (SHA-256) وحفظه في التنزيلات</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      const cat = await downloadsHub.loadCatalog();
                      const found = cat.items.find((x) => x.id === pull.downloadId) ?? cat.items.find((x) => x.name === pull.name);
                      if (found) await openCatalogPreviewInChat(found);
                    }}
                  >
                    فتح الملف
                  </button>
                </div>
              )}
              {pull.error && <div style={{ color: 'var(--danger)', fontSize: '0.82rem' }}>{pull.error}</div>}
            </div>
          </div>
        ))}

        {activeChatTransfer && (
          <div className="chat-bubble bot" data-testid="chat-transfer-card">
            <div className="chat-card">
              <div className="row-between">
                <strong>
                  {activeChatTransfer.status === 'completed'
                    ? 'اكتمل النقل'
                    : activeChatTransfer.status === 'failed'
                      ? 'فشل النقل'
                      : 'بدأ النقل'}
                </strong>
                <span className="ltr-inline muted">{activeChatTransfer.progressPct}%</span>
              </div>
              <div className="muted">
                <bdi dir="auto">{activeChatTransfer.name}</bdi> ·{' '}
                <span className="ltr-inline">{formatBytesAr(activeChatTransfer.size)}</span>
              </div>
              {activeChatTransfer.status === 'completed' && (
                <div className="row" style={{ color: 'var(--success)', marginTop: 4 }}>
                  <CheckCircle2 size={15} />
                  <span>تم التحقق من سلامة الملف بنجاح</span>
                </div>
              )}
            </div>
          </div>
        )}

        {sending && (
          <div className="chat-bubble bot" data-testid="chat-running-indicator">
            <div
              className="row"
              style={{
                gap: 8,
                padding: '6px 12px',
                borderRadius: 999,
                background: 'rgba(10, 132, 255, 0.14)',
                border: '0.5px solid rgba(10, 132, 255, 0.34)',
                backdropFilter: 'blur(14px)',
                WebkitBackdropFilter: 'blur(14px)',
              }}
            >
              <Loader2 size={15} color="var(--primary)" style={{ animation: 'spin 1s linear infinite' }} />
              <span style={{ fontSize: '0.86rem', fontWeight: 600 }}>جارٍ التفكير والتنفيذ على الكمبيوتر...</span>
            </div>
          </div>
        )}
      </div>

      {sendError && (
        <StateBox
          kind="error"
          title="تعذّر تنفيذ الأمر"
          reason={sendError}
          actionLabel="إعادة المحاولة"
          onAction={() => void sendMessage(inputText)}
        />
      )}

      <input
        ref={filePickRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => void handleChatFilePicked(e)}
      />

      <div className={inDesktopStream ? 'chat-composer-embedded' : 'chat-composer-dock'}>
        <div className={`chat-composer-pill ${voiceRecordingActive ? 'is-recording' : ''}`}>
          <VoiceRecorderBar
            disabled={!isOnline || sending}
            onActiveChange={setVoiceRecordingActive}
            onSendVoiceText={(voiceText, opts) => void sendMessage(voiceText, opts)}
          />

          {!voiceRecordingActive && (
            <form
              className="chat-composer-form"
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage(inputText);
              }}
            >
              <input
                className="chat-composer-input"
                data-testid={inDesktopStream ? 'computer-assistant-input' : 'assistant-input'}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                placeholder={
                  inDesktopStream
                    ? `اطلب أي أمر على ${desktopName || 'الكمبيوتر'}...`
                    : 'اكتب طلبك أو سؤالك لمساعد جسر...'
                }
                disabled={!isOnline}
              />
              <button
                type="submit"
                className="chat-send-circle"
                data-testid={inDesktopStream ? 'computer-assistant-send-btn' : 'assistant-send-btn'}
                disabled={!isOnline || sending || !inputText.trim()}
                aria-label="إرسال"
              >
                <Send size={17} />
              </button>
            </form>
          )}
        </div>
      </div>

      <FilePreviewModal
        file={previewState?.file ?? null}
        item={previewState?.item ?? null}
        isLocalCopy={Boolean(previewState?.isLocal)}
        onClose={() => setPreviewState(null)}
        onDownloadToPhone={(item) => void startCatalogDownloadInChat(item)}
      />
    </div>
  );
};

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import ReactDOM from 'react-dom/client';
import {
  Home,
  Monitor,
  FolderOpen,
  CheckSquare,
  MessageSquare,
  Sun,
  Moon,
  Send,
  RefreshCw,
  ExternalLink,
  Eye,
  Plus,
  Download,
  AudioLines,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import {
  formatArabicDate,
  formatBytesAr,
  type AssistantMessageDto,
  type DownloadCatalogItem,
  type TaskRecord,
  type DesktopTheme,
} from '@jisr/shared';
import '@fontsource/ibm-plex-sans-arabic/400.css';
import '@fontsource/ibm-plex-sans-arabic/600.css';
import '@fontsource/ibm-plex-sans-arabic/700.css';
import { DesktopLiveVoice } from './DesktopLiveVoice';
import { PhonePreviewModal, type PhonePreviewInfo } from './PhonePreviewModal';
import './style.css';
import jisrLogo from './jisr-logo.png';

type NavTab = 'home' | 'computer' | 'files' | 'tasks' | 'assistant';

interface DesktopApi {
  getState: () => Promise<DesktopState>;
  setServerUrl: (url: string) => Promise<DesktopState>;
  setAutoLaunch: (enabled: boolean) => Promise<DesktopState>;
  setTheme: (theme: DesktopTheme) => Promise<DesktopState>;
  setAssistantFullControl: (enabled: boolean) => Promise<DesktopState>;
  acceptFirstRunConsent: (assistantFullControl: boolean) => Promise<DesktopState>;
  getAiStatus: () => Promise<{ configured: boolean; textModel: string | null; liveModels: string[]; ttsModel: string | null }>;
  setAiKey: (apiKey: string) => Promise<{ ok: boolean; configured: boolean; textModel: string | null }>;
  confirmAssistantAction: (token: string, approve: boolean) => Promise<{ ok: boolean; reply?: AssistantMessageDto }>;
  getLiveVoiceConfig: () => Promise<{ wsUrl: string; serverBase: string; token: string; desktopId: string }>;
  reportVoiceState?: (st: { phase: string; activeTool?: string | null; caption?: string; wakeEnabled: boolean }) => void;
  setWinDownloadsConfig: (enabled: boolean, customDir?: string | null) => Promise<DesktopState>;
  getDownloads: () => Promise<{ items: DownloadCatalogItem[]; syncedAt: string | null; offline: boolean }>;
  syncDownloadsNow: () => Promise<{ items: DownloadCatalogItem[]; syncedAt: string | null; offline: boolean }>;
  openLocalFile: (filePath: string) => Promise<{ ok: boolean }>;
  pullPhoneFile: (downloadId: string, preview: boolean) => Promise<{ ok: boolean; error?: string }>;
  readPreviewFile: (filePath: string) => Promise<Uint8Array<ArrayBuffer>>;
  savePreviewFile: (filePath: string) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
  discardPreviewFile: (filePath: string) => Promise<{ ok: boolean }>;
  getTasks: () => Promise<{ tasks: TaskRecord[] }>;
  createQuickTask: (input: { title: string; date: string; startTime?: string | null }) => Promise<{ ok: boolean }>;
  getAssistantMessages: () => Promise<{ messages: AssistantMessageDto[] }>;
  sendAssistantMessage: (text: string) => Promise<{ userMessage: AssistantMessageDto; reply: AssistantMessageDto }>;
  createPairing: () => Promise<PairingSession>;
  decidePairing: (
    id: string,
    approve: boolean,
    perms?: { view: boolean; control: boolean; files: boolean; unattended?: boolean }
  ) => Promise<unknown>;
  updatePermissions: (pairingId: string, perms: Record<string, boolean>) => Promise<unknown>;
  revokePairing: (pairingId: string) => Promise<unknown>;
  stopActiveSession: () => Promise<unknown>;
  respondSessionRequest: (sessionId: string, accept: boolean) => Promise<unknown>;
  pickAndAddFolder: () => Promise<DesktopState>;
  updateSharedFolders: (folders: DesktopState['sharedFolders']) => Promise<DesktopState>;
  pickAndSendFiles: (phoneId: string) => Promise<{ queued: number }>;
  getUpdateStatus: () => Promise<UpdateStatusInfo>;
  checkForUpdates: () => Promise<UpdateStatusInfo>;
  installUpdateNow: () => Promise<boolean>;
  getTailscaleStatus: () => Promise<TailscaleStatusInfo | null>;
  refreshTailscale: () => Promise<TailscaleStatusInfo | null>;
  installTailscale: () => Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
  loginTailscale: () => Promise<{ ok: boolean; authUrl?: string; error?: string }>;
  getLocalAiStatus: (model?: string) => Promise<LocalAiStatusInfo>;
  installLocalGemma4: (model?: string) => Promise<LocalAiStatusInfo & { canceled?: boolean }>;
  connectLocalGemma4: (
    provider: 'ollama' | 'gemini',
    model?: string
  ) => Promise<{ ok: boolean; error?: string; status: LocalAiStatusInfo }>;
  onEvent: (cb: (event: string, payload: unknown) => void) => () => void;
}

interface LocalAiStatusInfo {
  phase:
    | 'not_installed'
    | 'service_stopped'
    | 'model_missing'
    | 'installing_ollama'
    | 'starting_service'
    | 'pulling_model'
    | 'connecting'
    | 'ready'
    | 'error';
  ollamaInstalled: boolean;
  serviceRunning: boolean;
  connectedToJisr: boolean;
  baseUrl: string;
  activeModel: string | null;
  models: string[];
  percent?: number;
  message: string;
  checkedAt: string;
}

interface TailscaleStatusInfo {
  phase: 'not_installed' | 'logged_out' | 'connected' | 'installing' | 'logging_in' | 'error';
  installed: boolean;
  exePath: string | null;
  ip: string | null;
  dnsName: string | null;
  tailscaleUrl: string | null;
  authUrl: string | null;
  message: string;
  checkedAt: string;
}

interface UpdateStatusInfo {
  version: string;
  phase: 'idle' | 'dev' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  message: string;
  availableVersion?: string;
  percent?: number;
  lastCheckedAt?: string;
}

interface PairingSession {
  pairingId: string;
  qrUrl: string;
  qrDataUrl?: string;
  expiresAt: string;
  status: string;
  phoneName?: string;
  sas?: string;
}

interface DesktopState {
  serverUrl: string;
  publicUrl?: string;
  lanUrl?: string;
  tailscaleUrl?: string;
  autoLaunch?: boolean;
  theme?: DesktopTheme;
  assistantFullControl?: boolean;
  firstRunConsentAccepted?: boolean;
  winDownloadsEnabled?: boolean;
  winDownloadsDir?: string;
  isTestMode?: boolean;
  desktopId: string | null;
  desktopName: string;
  wsConnected: boolean;
  pairings: Array<{
    pairingId: string;
    phoneId: string;
    phoneName: string;
    permissions: { view: boolean; control: boolean; files: boolean; unattended: boolean };
    lastSessionAt: string | null;
  }>;
  sharedFolders: Array<{
    id: string;
    label: string;
    path: string;
    allowReceive: boolean;
    allowBrowse: boolean;
  }>;
  monitors: Array<{
    id: string;
    windowsNumber: number;
    friendlyName: string;
    isPrimary: boolean;
    left: number;
    top: number;
    width: number;
    height: number;
    scale: number;
  }>;
  currentPairing: PairingSession | null;
  activeSession: { sessionId: string; phoneName: string; purpose: string } | null;
  pendingRequests?: Array<{ sessionId: string; phoneId: string; phoneName: string; purpose: string }>;
}

declare global {
  interface Window {
    jisrDesktop: DesktopApi;
  }
}

const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [state, setState] = useState<DesktopState | null>(null);
  const [pairing, setPairing] = useState<PairingSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedPhoneUrl, setCopiedPhoneUrl] = useState(false);
  const [copiedLanUrl, setCopiedLanUrl] = useState(false);
  const [copiedLanProfileUrl, setCopiedLanProfileUrl] = useState(false);
  const [copiedTailscaleUrl, setCopiedTailscaleUrl] = useState(false);
  const [permView, setPermView] = useState(true);
  const [permControl, setPermControl] = useState(true);
  const [permFiles, setPermFiles] = useState(true);
  const [permUnattended, setPermUnattended] = useState<boolean | null>(null);

  // Preserved per-tab context on Windows
  const [dlItems, setDlItems] = useState<DownloadCatalogItem[]>([]);
  const [dlSyncedAt, setDlSyncedAt] = useState<string | null>(null);
  const [dlOffline, setDlOffline] = useState(false);
  const [dlSearch, setDlSearch] = useState('');
  const [dlFilter, setDlFilter] = useState<'all' | 'self' | 'peer'>('all');
  // Fetching a file that lives only on the phone: 'preview' → temp copy shown in a modal, 'download' → saved here.
  const [phonePull, setPhonePull] = useState<{ id: string; mode: 'preview' | 'download' } | null>(null);
  const [phonePullNotice, setPhonePullNotice] = useState<string | null>(null);
  const [phonePreview, setPhonePreview] = useState<PhonePreviewInfo | null>(null);
  const [previewSaving, setPreviewSaving] = useState(false);

  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskTime, setNewTaskTime] = useState('10:00');

  const [chatMessages, setChatMessages] = useState<AssistantMessageDto[]>([]);
  const [chatDraft, setChatDraft] = useState('');
  const [chatSending, setChatSending] = useState(false);
  const [liveVoiceAutoStart, setLiveVoiceAutoStart] = useState(0);
  const [aiStatus, setAiStatus] = useState<{ configured: boolean; textModel: string | null } | null>(null);
  const [aiKeyInput, setAiKeyInput] = useState('');
  const [aiKeySaving, setAiKeySaving] = useState(false);
  const [aiKeyNotice, setAiKeyNotice] = useState<string | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateStatusInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [tailscaleInfo, setTailscaleInfo] = useState<TailscaleStatusInfo | null>(null);
  const [tailscaleSkipped, setTailscaleSkipped] = useState(false);
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const [consentFullControl, setConsentFullControl] = useState(true);
  const [localAiInfo, setLocalAiInfo] = useState<LocalAiStatusInfo | null>(null);
  const [localAiModel, setLocalAiModel] = useState<'gemma4:e2b' | 'gemma4:e4b'>('gemma4:e2b');
  const [localAiBusy, setLocalAiBusy] = useState(false);
  const [cloudUrlInput, setCloudUrlInput] = useState('');
  const [cloudUrlNotice, setCloudUrlNotice] = useState<string | null>(null);

  const applyDocTheme = (th?: DesktopTheme) => {
    const root = document.documentElement;
    root.dataset.theme = th === 'light' ? 'light' : 'dark';
    if (th === 'najdi' || th === 'gazelle') root.dataset.palette = th;
    else delete root.dataset.palette;
  };

  const load = useCallback(async () => {
    try {
      const s = await window.jisrDesktop.getState();
      setState(s);
      applyDocTheme(s.theme);
      setPermUnattended((prev) => (prev === null ? !s.isTestMode : prev));
      if (s.currentPairing) setPairing(s.currentPairing);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'خطأ في تحميل الحالة');
    }
  }, []);

  const loadDownloads = useCallback(async () => {
    try {
      const res = await window.jisrDesktop.getDownloads();
      setDlItems(res.items);
      setDlSyncedAt(res.syncedAt);
      setDlOffline(res.offline);
    } catch {
      // ignore
    }
  }, []);

  const loadTasks = useCallback(async () => {
    try {
      const res = await window.jisrDesktop.getTasks();
      setTasks((res.tasks || []).filter((t) => !t.deletedAt));
    } catch {
      // ignore
    }
  }, []);

  const loadChat = useCallback(async () => {
    try {
      const res = await window.jisrDesktop.getAssistantMessages();
      setChatMessages(res.messages || []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void load();
    void window.jisrDesktop.getUpdateStatus().then(setUpdateInfo).catch(() => {});
    void window.jisrDesktop.getTailscaleStatus().then(setTailscaleInfo).catch(() => {});
    void window.jisrDesktop.getLocalAiStatus().then(setLocalAiInfo).catch(() => {});
    return window.jisrDesktop.onEvent((ev, payload) => {
      if (ev === 'updater:status') {
        setUpdateInfo(payload as UpdateStatusInfo);
        return;
      }
      if (ev === 'tailscale:status') {
        setTailscaleInfo(payload as TailscaleStatusInfo);
        return;
      }
      if (ev === 'localAi:status') {
        setLocalAiInfo(payload as LocalAiStatusInfo);
        return;
      }
      if (ev === 'state:refresh') {
        const next = payload as DesktopState;
        setState(next);
        applyDocTheme(next.theme);
      } else if (ev === 'pairing:update') {
        const nextPairing = payload as PairingSession;
        setPairing(nextPairing);
        if (nextPairing?.status === 'claimed') {
          setActiveTab('home');
        }
      } else if (ev === 'ws:status') {
        const { connected } = payload as { connected: boolean };
        setState((prev) => (prev ? { ...prev, wsConnected: connected } : prev));
      } else if (ev === 'downloads:changed') {
        void loadDownloads();
      } else if (ev === 'phone:previewReady') {
        const next = payload as PhonePreviewInfo;
        setPhonePreview((prev) => {
          if (prev && prev.path !== next.path) void window.jisrDesktop.discardPreviewFile(prev.path);
          return next;
        });
        setPhonePull(null);
        setPhonePullNotice(null);
      } else if (ev === 'tasks:changed') {
        void loadTasks();
      } else if (ev === 'session:started' || ev === 'session:ended' || ev === 'session:incoming') {
        void load();
      } else if (ev === 'voice:wake') {
        setLiveVoiceAutoStart((n) => n + 1);
      }
    });
  }, [load, loadDownloads, loadTasks]);

  useEffect(() => {
    if (activeTab === 'files') void loadDownloads();
    if (activeTab === 'tasks') void loadTasks();
    if (activeTab === 'assistant') void loadChat();
  }, [activeTab, loadDownloads, loadTasks, loadChat]);

  const handleStartPairing = async () => {
    setError(null);
    setCopied(false);
    try {
      const p = await window.jisrDesktop.createPairing();
      setPairing(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر إنشاء رمز الاقتران');
    }
  };

  const handleDecision = async (approve: boolean) => {
    if (!pairing) return;
    try {
      await window.jisrDesktop.decidePairing(pairing.pairingId, approve, {
        view: permView,
        control: permControl,
        files: permFiles,
        unattended: Boolean(permUnattended),
      });
      setPairing(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'فشل تنفيذ القرار');
    }
  };

  const filteredDownloads = useMemo(() => {
    const q = dlSearch.trim().toLowerCase();
    const seen = new Set<string>();
    return dlItems.filter((item) => {
      if (dlFilter === 'self' && item.deviceKind !== 'desktop') return false;
      if (dlFilter === 'peer' && item.deviceKind !== 'phone') return false;
      if (q && !item.name.toLowerCase().includes(q)) return false;
      if (dlFilter === 'all' && item.availableOnBoth) {
        const dedupKey = item.sha256 ? `sha:${item.sha256.toLowerCase()}` : `ns:${item.name.toLowerCase()}:${item.size}`;
        if (seen.has(dedupKey)) return false;
        seen.add(dedupKey);
      }
      return true;
    });
  }, [dlItems, dlFilter, dlSearch]);

  useEffect(() => {
    if (!phonePull) return;
    const timer = window.setTimeout(() => {
      setPhonePull(null);
      setPhonePullNotice('لم يصل الملف من الجوال — تأكد أن تطبيق جسر مفتوح على الجوال ثم حاول مرة أخرى');
    }, PULL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [phonePull]);

  // A pulled phone file has arrived once the server sees a desktop copy of it too.
  useEffect(() => {
    if (phonePull?.mode !== 'download') return;
    if (dlItems.some((i) => i.id === phonePull.id && i.availableOnBoth)) {
      setPhonePull(null);
      setPhonePullNotice('وصل الملف إلى الكمبيوتر — اضغط «فتح»');
    }
  }, [dlItems, phonePull]);

  const requestPhoneFile = async (item: DownloadCatalogItem, mode: 'preview' | 'download') => {
    setPhonePull({ id: item.id, mode });
    setPhonePullNotice(mode === 'preview' ? 'جارٍ جلب المعاينة من الجوال…' : 'جارٍ تنزيل الملف من الجوال…');
    const res = await window.jisrDesktop.pullPhoneFile(item.id, mode === 'preview');
    if (!res.ok) {
      setPhonePull(null);
      setPhonePullNotice(res.error || 'تعذّر طلب الملف من الجوال');
    }
  };

  const closePhonePreview = () => {
    if (phonePreview) void window.jisrDesktop.discardPreviewFile(phonePreview.path);
    setPhonePreview(null);
  };

  const savePhonePreview = async () => {
    if (!phonePreview) return;
    setPreviewSaving(true);
    try {
      const res = await window.jisrDesktop.savePreviewFile(phonePreview.path);
      if (!res.ok) throw new Error(res.error);
      setPhonePreview(null);
      setPhonePullNotice('تم حفظ الملف على الكمبيوتر');
      void loadDownloads();
    } catch (e) {
      setPhonePullNotice(e instanceof Error && e.message ? e.message : 'تعذّر حفظ الملف');
    } finally {
      setPreviewSaving(false);
    }
  };

  if (!state) {
    return <div className="wrap">جارٍ تشغيل عميل جسر...</div>;
  }

  const primaryPhoneName = state.pairings[0]?.phoneName || 'الجوال المقترن';

  return (
    <div className="win-shell">
      {!state.firstRunConsentAccepted && !state.isTestMode && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="موافقة أول تشغيل"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(2, 6, 23, 0.82)',
            backdropFilter: 'blur(8px)',
            display: 'grid',
            placeItems: 'center',
            padding: 20,
          }}
        >
          <div className="card col" style={{ maxWidth: 520, width: '100%', gap: 14 }}>
            <h2 style={{ margin: 0 }}>مرحبًا بك في جسر (Jisr) — إشعار الأمان والتحكم</h2>
            <p className="sub" style={{ margin: 0, lineHeight: 1.7 }}>
              يتيح تطبيق <strong>جسر</strong> التحكم بهذا الكمبيوتر (عرض الشاشة، لوحة المفاتيح والماوس، إدارة الملفات، وتنفيذ أوامر المساعد الذكي) حصريًا للأجهزة التي تقترن بها وتوافق عليها برمز التحقق (SAS).
            </p>
            <div className="item-box">
              <div className="sub" style={{ lineHeight: 1.6 }}>
                • جميع البيانات والشهادات تُحفظ محليًا على جهازك فقط.
                <br />• يمكنك إيقاف أي جلسة تحكم فورًا عبر <strong className="ltr">Ctrl + Alt + Shift + X</strong>.
                <br />• يمكنك تغيير أو إيقاف أي صلاحية في أي وقت من إعدادات الكمبيوتر.
              </div>
            </div>
            <label className="row" style={{ cursor: 'pointer', alignItems: 'flex-start', gap: 10 }}>
              <input
                type="checkbox"
                checked={consentFullControl}
                onChange={(e) => setConsentFullControl(e.target.checked)}
                style={{ marginTop: 4 }}
              />
              <span>
                <strong>تفعيل الصلاحية الكاملة للمساعد الذكي</strong> (تشغيل الأوامر والملفات والنوافذ — يمكنك إيقافها بنقرة واحدة الآن أو لاحقًا)
              </span>
            </label>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 4 }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConsentFullControl(false);
                  void window.jisrDesktop.acceptFirstRunConsent(false).then(setState);
                }}
              >
                المتابعة بدون صلاحية كاملة للمساعد
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void window.jisrDesktop.acceptFirstRunConsent(consentFullControl).then(setState)}
              >
                أوافق وأبدأ استخدام جسر
              </button>
            </div>
          </div>
        </div>
      )}
      <aside className="win-sidebar" aria-label="التنقل الرئيسي">
        <div className="win-brand">
          <img src={jisrLogo} alt="" width={34} height={34} style={{ borderRadius: 9, display: 'block' }} />
          <div>
            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>جسر</div>
            <div className="sub" style={{ fontSize: '0.75rem' }}>Windows 11</div>
          </div>
        </div>

        <button
          type="button"
          className={`win-nav-btn ${activeTab === 'home' ? 'active' : ''}`}
          onClick={() => setActiveTab('home')}
        >
          <Home size={18} />
          <span>الرئيسية</span>
        </button>
        <button
          type="button"
          className={`win-nav-btn ${activeTab === 'computer' ? 'active' : ''}`}
          onClick={() => setActiveTab('computer')}
        >
          <Monitor size={18} />
          <span>الكمبيوتر</span>
        </button>
        <button
          type="button"
          className={`win-nav-btn ${activeTab === 'files' ? 'active' : ''}`}
          onClick={() => setActiveTab('files')}
        >
          <FolderOpen size={18} />
          <span>الملفات</span>
        </button>
        <button
          type="button"
          className={`win-nav-btn ${activeTab === 'tasks' ? 'active' : ''}`}
          onClick={() => setActiveTab('tasks')}
        >
          <CheckSquare size={18} />
          <span>المهام</span>
        </button>
        <button
          type="button"
          className={`win-nav-btn ${activeTab === 'assistant' ? 'active' : ''}`}
          onClick={() => setActiveTab('assistant')}
        >
          <MessageSquare size={18} />
          <span>المساعد</span>
        </button>
      </aside>

      <main className="wrap">
        <header className="topbar">
          <div>
            <h1>جسر — عميل Windows</h1>
            <div className="sub">
              الجهاز: <strong>{state.desktopName}</strong>
            </div>
          </div>
          <div className="row" style={{ gap: 10 }}>
            <button
              type="button"
              className="btn primary"
              title="بدء التحدث الصوتي المباشر مع المتحدث الذكي على الكمبيوتر"
              onClick={() => {
                setActiveTab('assistant');
                setLiveVoiceAutoStart((n) => n + 1);
              }}
            >
              <AudioLines size={16} />
              <span>المتحدث الذكي</span>
            </button>
            <button
              type="button"
              className="btn"
              title="تبديل المظهر"
              onClick={() => {
                const next = state.theme === 'light' ? 'dark' : 'light';
                void window.jisrDesktop.setTheme(next).then((s) => {
                  setState(s);
                  applyDocTheme(s.theme);
                });
              }}
            >
              {state.theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
              <span>{state.theme === 'light' ? 'الوضع الداكن' : 'الوضع الفاتح'}</span>
            </button>
            <span className={`badge ${state.wsConnected ? 'ok' : 'warn'}`}>
              {state.wsConnected ? 'متصل بالخادم' : 'غير متصل بالخادم'}
            </span>
          </div>
        </header>

        {state.activeSession && (
          <section className="card active-banner">
            <div>
              <strong>جلسة نشطة الآن</strong> من <bdi>{state.activeSession.phoneName}</bdi>
            </div>
            <button type="button" className="btn danger" onClick={() => void window.jisrDesktop.stopActiveSession()}>
              إيقاف الجلسة فورًا
            </button>
          </section>
        )}

        {state.pendingRequests && state.pendingRequests.length > 0 && (
          <section className="card" style={{ borderColor: 'var(--primary)', background: 'var(--primary-soft)', marginBottom: 16 }}>
            {state.pendingRequests.map((req) => (
              <div key={req.sessionId} className="row-between">
                <div>
                  <strong>طلب اتصال وارد</strong> من <strong>{req.phoneName}</strong> (
                  {req.purpose === 'desktop' ? 'سطح المكتب' : 'نقل الملفات'})
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void window.jisrDesktop.respondSessionRequest(req.sessionId, true)}
                  >
                    سماح
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    onClick={() => void window.jisrDesktop.respondSessionRequest(req.sessionId, false)}
                  >
                    رفض
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {error && <div className="error-box">{error}</div>}

        <div style={{ marginBottom: activeTab === 'assistant' ? 16 : 0 }}>
          <DesktopLiveVoice
            autoStartSignal={liveVoiceAutoStart}
            compactMode={activeTab !== 'assistant'}
            onExpandToAssistant={() => setActiveTab('assistant')}
          />
        </div>

        {activeTab === 'home' && (
          <div className="col" style={{ gap: 16 }}>
            <div className="grid">
              <section className="card">
                <h2>إقران جوال جديد</h2>
                {(state.lanUrl || state.publicUrl) && (
                  <div className="item-box" style={{ marginBottom: 12 }}>
                    {state.lanUrl && (
                      <>
                        <div className="row-between" style={{ marginBottom: 6 }}>
                          <strong>الرابط الدائم الوحيد (لا يتغير أبدًا مع التحديثات)</strong>
                          <span className="badge ok">موصى به</span>
                        </div>
                        <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                          <input
                            readOnly
                            dir="ltr"
                            className="input ltr"
                            value={state.lanUrl}
                            style={{ fontSize: '0.84rem', fontWeight: 700 }}
                          />
                          <button
                            type="button"
                            className="btn primary"
                            onClick={() => {
                              void navigator.clipboard.writeText(state.lanUrl!);
                              setCopiedLanUrl(true);
                              setTimeout(() => setCopiedLanUrl(false), 2000);
                            }}
                          >
                            {copiedLanUrl ? 'تم النسخ' : 'نسخ الرابط الدائم'}
                          </button>
                        </div>
                        <div className="sub" style={{ marginBottom: 4 }}>
                          ملف التثبيت الدائم للآيفون (شهادة موثوقة + أيقونة جسر على الـ IP الثابت):
                        </div>
                        <div className="row" style={{ gap: 8, marginBottom: 10 }}>
                          <input
                            readOnly
                            dir="ltr"
                            className="input ltr"
                            value={`${state.lanUrl}/install/jisr-lan.mobileconfig`}
                            style={{ fontSize: '0.8rem' }}
                          />
                          <button
                            type="button"
                            className="btn"
                            onClick={() => {
                              void navigator.clipboard.writeText(`${state.lanUrl}/install/jisr-lan.mobileconfig`);
                              setCopiedLanProfileUrl(true);
                              setTimeout(() => setCopiedLanProfileUrl(false), 2000);
                            }}
                          >
                            {copiedLanProfileUrl ? 'تم النسخ' : 'نسخ الملف'}
                          </button>
                        </div>
                      </>
                    )}
                    {state.publicUrl && state.publicUrl !== state.lanUrl && (
                      <>
                        <div className="sub" style={{ marginBottom: 4 }}>
                          رابط خارجي احتياطي (للـ 5G خارج المنزل فقط — يتغير عند إعادة تشغيل الخادم):
                        </div>
                        <div className="row" style={{ gap: 8, marginBottom: state.tailscaleUrl ? 8 : 0 }}>
                          <input
                            readOnly
                            dir="ltr"
                            className="input ltr"
                            value={state.publicUrl}
                            style={{ fontSize: '0.8rem' }}
                          />
                          <button
                            type="button"
                            className="btn"
                            onClick={() => {
                              void navigator.clipboard.writeText(state.publicUrl!);
                              setCopiedPhoneUrl(true);
                              setTimeout(() => setCopiedPhoneUrl(false), 2000);
                            }}
                          >
                            {copiedPhoneUrl ? 'تم النسخ' : 'نسخ'}
                          </button>
                        </div>
                      </>
                    )}
                    {state.tailscaleUrl && (
                      <>
                        <div className="sub" style={{ marginBottom: 4 }}>
                          رابط Tailscale الدائم (واي فاي و5G بعنوان IP ثابت):
                        </div>
                        <div className="row" style={{ gap: 8 }}>
                          <input
                            readOnly
                            dir="ltr"
                            className="input ltr"
                            value={state.tailscaleUrl}
                            style={{ fontSize: '0.82rem' }}
                          />
                          <button
                            type="button"
                            className="btn"
                            onClick={() => {
                              void navigator.clipboard.writeText(state.tailscaleUrl!);
                              setCopiedTailscaleUrl(true);
                              setTimeout(() => setCopiedTailscaleUrl(false), 2000);
                            }}
                          >
                            {copiedTailscaleUrl ? 'تم النسخ' : 'نسخ'}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {!pairing || pairing.status === 'expired' || pairing.status === 'rejected' || pairing.status === 'approved' ? (
                  <div>
                    <p className="sub">اعرض رمز QR مؤقتًا وصالحًا لمرة واحدة لمسحه من تطبيق الجوال.</p>
                    <button type="button" className="btn primary" onClick={() => void handleStartPairing()}>
                      إنشاء رمز QR للاقتران
                    </button>
                  </div>
                ) : pairing.status === 'claimed' ? (
                  <div className="col">
                    <p>
                      طلب اقتران من <strong>{pairing.phoneName || 'جوال'}</strong>. تأكد من تطابق الرمز:
                    </p>
                    <div className="sas" data-testid="desktop-sas">{pairing.sas}</div>
                    <div className="perms">
                      <label>
                        <input type="checkbox" checked={permView} onChange={(e) => setPermView(e.target.checked)} />
                        <span>مشاهدة الشاشة</span>
                      </label>
                      <label>
                        <input type="checkbox" checked={permControl} onChange={(e) => setPermControl(e.target.checked)} />
                        <span>التحكم بالماوس ولوحة المفاتيح</span>
                      </label>
                      <label>
                        <input type="checkbox" checked={permFiles} onChange={(e) => setPermFiles(e.target.checked)} />
                        <span>نقل الملفات</span>
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={Boolean(permUnattended)}
                          onChange={(e) => setPermUnattended(e.target.checked)}
                        />
                        <span>ربط دائم فوري (دون طلب موافقة كل مرة)</span>
                      </label>
                    </div>
                    <div className="row">
                      <button type="button" className="btn primary" onClick={() => void handleDecision(true)}>
                        موافقة على الاقتران
                      </button>
                      <button type="button" className="btn danger" onClick={() => void handleDecision(false)}>
                        رفض
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="col">
                    {pairing.qrDataUrl && (
                      <img src={pairing.qrDataUrl} alt="رمز QR للاقتران" className="qr-img" />
                    )}
                    <div className="row">
                      <input className="input ltr" dir="ltr" readOnly value={pairing.qrUrl} data-testid="qr-url" />
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          void navigator.clipboard.writeText(pairing.qrUrl);
                          setCopied(true);
                        }}
                      >
                        {copied ? 'تم النسخ' : 'نسخ الرابط'}
                      </button>
                    </div>
                    <button type="button" className="btn" onClick={() => void handleStartPairing()}>
                      تحديث الرمز
                    </button>
                  </div>
                )}
              </section>

              <section className="card">
                <h2>الشاشات المتصلة ({state.monitors.length})</h2>
                <div className="col">
                  {state.monitors.map((m) => (
                    <div key={m.id} className="item-box">
                      <div className="row-between">
                        <strong>
                          شاشة {m.windowsNumber}: <span className="ltr">{m.friendlyName}</span>
                        </strong>
                        {m.isPrimary && <span className="badge ok">رئيسية</span>}
                      </div>
                      <div className="sub ltr" style={{ textAlign: 'right' }}>
                        {m.width}×{m.height} @ ({m.left}, {m.top}) · Scale {Math.round(m.scale * 100)}%
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </div>

            <section className="card">
              <h2>الجوالات المقترنة ({state.pairings.length})</h2>
              {state.pairings.length === 0 ? (
                <p className="sub">لا توجد أجهزة جوال مقترنة حتى الآن.</p>
              ) : (
                <div className="col">
                  {state.pairings.map((p) => (
                    <div key={p.pairingId} className="item-box">
                      <div className="row-between">
                        <strong>{p.phoneName}</strong>
                        <div className="row">
                          <button
                            type="button"
                            className="btn primary"
                            disabled={!p.permissions.files}
                            onClick={() => void window.jisrDesktop.pickAndSendFiles(p.phoneId)}
                          >
                            إرسال ملف إلى الجوال
                          </button>
                          <button
                            type="button"
                            className="btn danger"
                            onClick={() => void window.jisrDesktop.revokePairing(p.pairingId)}
                          >
                            إلغاء الاقتران
                          </button>
                        </div>
                      </div>
                      <div className="perms-row" style={{ marginTop: 8 }}>
                        <label>
                          <input
                            type="checkbox"
                            checked={p.permissions.view}
                            onChange={(e) => {
                              const val = e.target.checked;
                              setState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      pairings: prev.pairings.map((x) =>
                                        x.pairingId === p.pairingId
                                          ? { ...x, permissions: { ...x.permissions, view: val } }
                                          : x
                                      ),
                                    }
                                  : prev
                              );
                              void window.jisrDesktop.updatePermissions(p.pairingId, { view: val });
                            }}
                          />
                          <span>مشاهدة</span>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={p.permissions.control}
                            onChange={(e) => {
                              const val = e.target.checked;
                              setState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      pairings: prev.pairings.map((x) =>
                                        x.pairingId === p.pairingId
                                          ? { ...x, permissions: { ...x.permissions, control: val } }
                                          : x
                                      ),
                                    }
                                  : prev
                              );
                              void window.jisrDesktop.updatePermissions(p.pairingId, { control: val });
                            }}
                          />
                          <span>تحكم</span>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={p.permissions.files}
                            onChange={(e) => {
                              const val = e.target.checked;
                              setState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      pairings: prev.pairings.map((x) =>
                                        x.pairingId === p.pairingId
                                          ? { ...x, permissions: { ...x.permissions, files: val } }
                                          : x
                                      ),
                                    }
                                  : prev
                              );
                              void window.jisrDesktop.updatePermissions(p.pairingId, { files: val });
                            }}
                          />
                          <span>ملفات</span>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={p.permissions.unattended}
                            onChange={(e) => {
                              const val = e.target.checked;
                              setState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      pairings: prev.pairings.map((x) =>
                                        x.pairingId === p.pairingId
                                          ? { ...x, permissions: { ...x.permissions, unattended: val } }
                                          : x
                                      ),
                                    }
                                  : prev
                              );
                              void window.jisrDesktop.updatePermissions(p.pairingId, { unattended: val });
                            }}
                          />
                          <span>السماح بالدخول أثناء غيابي</span>
                        </label>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {tailscaleInfo && !(tailscaleInfo.phase === 'not_installed' && tailscaleSkipped) && (
              <section className="card col">
                <div className="row-between">
                  <div>
                    <h2 style={{ margin: 0 }}>ربط فوري عبر Tailscale</h2>
                    <div className="sub">{tailscaleInfo.message}</div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    {tailscaleInfo.phase === 'connected' && (
                      <span className="badge ok">متصل</span>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={tailscaleBusy}
                      onClick={() => {
                        setTailscaleBusy(true);
                        void window.jisrDesktop
                          .refreshTailscale()
                          .then((st) => {
                            if (st) setTailscaleInfo(st);
                          })
                          .finally(() => setTailscaleBusy(false));
                      }}
                    >
                      <RefreshCw size={14} />
                      <span>تحديث</span>
                    </button>
                  </div>
                </div>

                {tailscaleInfo.phase === 'not_installed' && (
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={tailscaleBusy}
                      onClick={() => {
                        setTailscaleBusy(true);
                        void window.jisrDesktop
                          .installTailscale()
                          .finally(() => setTailscaleBusy(false));
                      }}
                    >
                      <Download size={14} />
                      <span>تثبيت Tailscale تلقائيًا</span>
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setTailscaleSkipped(true)}
                    >
                      تخطي
                    </button>
                  </div>
                )}

                {tailscaleInfo.phase === 'logged_out' && (
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={tailscaleBusy}
                      onClick={() => {
                        setTailscaleBusy(true);
                        void window.jisrDesktop
                          .loginTailscale()
                          .finally(() => setTailscaleBusy(false));
                      }}
                    >
                      <ExternalLink size={14} />
                      <span>تسجيل الدخول إلى Tailscale</span>
                    </button>
                  </div>
                )}

                {tailscaleInfo.phase === 'connected' && tailscaleInfo.tailscaleUrl && (
                  <div className="item-box">
                    <div className="sub">الرابط الخارجي الدائم للجوال (عبر Tailscale):</div>
                    <strong className="ltr" style={{ display: 'block', marginTop: 4 }}>
                      {tailscaleInfo.tailscaleUrl}
                    </strong>
                    {tailscaleInfo.dnsName && (
                      <div className="sub ltr" style={{ marginTop: 4 }}>
                        MagicDNS: https://{tailscaleInfo.dnsName}:3457
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {activeTab === 'computer' && (
          <div className="col" style={{ gap: 16 }}>
            <section className="card col">
              <h2>إعدادات الكمبيوتر والشاشات</h2>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={Boolean(state.autoLaunch)}
                  onChange={(e) => void window.jisrDesktop.setAutoLaunch(e.target.checked).then(setState)}
                />
                <span>تشغيل «جسر» تلقائيًا عند بدء Windows</span>
              </label>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={state.assistantFullControl !== false}
                  onChange={(e) => void window.jisrDesktop.setAssistantFullControl(e.target.checked).then(setState)}
                />
                <span>صلاحية المساعد الكاملة على الكمبيوتر (تشغيل الأوامر، التحكم بالملفات والنوافذ والشاشة)</span>
              </label>
              <div className="sub">
                اختصار الإيقاف الفوري لأي جلسة تحكم نشطة: <strong className="ltr">Ctrl + Alt + Shift + X</strong>
              </div>
            </section>

            <section className="card col">
              <h2 style={{ margin: 0 }}>الخادم السحابي الدائم 24/7 (Render)</h2>
              <div className="sub">
                الخادم الحالي: <strong className="ltr">{state.serverUrl}</strong>
                <br />
                أدخل رابط خادمك على Render (مثل <span className="ltr">https://jisr-cloud.onrender.com</span>) ليبقى جسر الجوال ولوحة سدو شغالين 24/7 حتى والكمبيوتر مطفأ.
              </div>
              <form
                className="row"
                style={{ gap: 8 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const clean = cloudUrlInput.trim().replace(/\/+$/, '');
                  if (!/^https?:\/\/.+/.test(clean)) {
                    setCloudUrlNotice('أدخل رابطًا صحيحًا يبدأ بـ https://');
                    return;
                  }
                  setCloudUrlNotice('جارٍ الربط بالخادم…');
                  void window.jisrDesktop
                    .setServerUrl(clean)
                    .then((next) => {
                      setState(next);
                      setCloudUrlInput('');
                      setCloudUrlNotice(`تم الربط بـ ${clean} بنجاح — أعد فتح جسر لتثبيت الاتصال.`);
                    })
                    .catch(() => setCloudUrlNotice('تعذّر حفظ رابط الخادم'));
                }}
              >
                <input
                  type="url"
                  dir="ltr"
                  className="input ltr"
                  placeholder="https://jisr-cloud.onrender.com"
                  value={cloudUrlInput}
                  onChange={(e) => setCloudUrlInput(e.target.value)}
                />
                <button type="submit" className="btn primary" disabled={!cloudUrlInput.trim()}>
                  حفظ وربط
                </button>
                {!/127\.0\.0\.1|localhost/.test(state.serverUrl) && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      void window.jisrDesktop
                        .setServerUrl('http://127.0.0.1:3456')
                        .then((next) => {
                          setState(next);
                          setCloudUrlNotice('تم الرجوع للخادم المحلي (127.0.0.1:3456).');
                        })
                    }
                  >
                    رجوع للمحلي
                  </button>
                )}
              </form>
              {cloudUrlNotice && <div className="sub">{cloudUrlNotice}</div>}
            </section>

            <section className="card col">
              <div className="row-between">
                <div>
                  <h2 style={{ margin: 0 }}>تحديثات تطبيق جسر</h2>
                  <div className="sub">
                    الإصدار الحالي: <strong className="ltr">v{updateInfo?.version || '0.1.0'}</strong>
                    {updateInfo?.availableVersion ? ` · متوفر: v${updateInfo.availableVersion}` : ''}
                  </div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  {updateInfo?.phase === 'downloaded' && (
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => void window.jisrDesktop.installUpdateNow()}
                    >
                      إعادة التشغيل للتثبيت
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={checkingUpdate || updateInfo?.phase === 'checking' || updateInfo?.phase === 'downloading'}
                    onClick={() => {
                      setCheckingUpdate(true);
                      void window.jisrDesktop
                        .checkForUpdates()
                        .then((st) => {
                          if (st) setUpdateInfo(st);
                        })
                        .finally(() => setCheckingUpdate(false));
                    }}
                  >
                    <RefreshCw size={14} />
                    <span>{checkingUpdate || updateInfo?.phase === 'checking' ? 'جارٍ التحقق…' : 'التحقق من التحديثات'}</span>
                  </button>
                </div>
              </div>
              <div className="sub">
                {updateInfo?.message || 'التحقق التلقائي من GitHub Releases مفعّل عند الإقلاع وكل 4 ساعات.'}
              </div>
              {updateInfo?.phase === 'downloading' && typeof updateInfo.percent === 'number' && (
                <div style={{ width: '100%', height: 6, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                  <div style={{ width: `${Math.min(100, Math.max(0, updateInfo.percent))}%`, height: '100%', background: '#38bdf8', transition: 'width 200ms ease' }} />
                </div>
              )}
            </section>

            <section className="card col">
              <div className="row-between">
                <div>
                  <h2 style={{ margin: 0 }}>ذكاء جسر المحلي — Gemma 4 (Ollama)</h2>
                  <div className="sub">
                    {localAiInfo?.message || 'تشغيل ذكاء جسر محليًا بالكامل بدون مفتاح API أو قيود استهلاك.'}
                  </div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  {localAiInfo?.connectedToJisr && (
                    <span className="badge ok">مربوط مباشرة</span>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={localAiBusy}
                    onClick={() => {
                      setLocalAiBusy(true);
                      void window.jisrDesktop
                        .getLocalAiStatus(localAiModel)
                        .then(setLocalAiInfo)
                        .finally(() => setLocalAiBusy(false));
                    }}
                  >
                    <RefreshCw size={14} />
                    <span>فحص</span>
                  </button>
                </div>
              </div>

              <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  className="input"
                  style={{ maxWidth: 260 }}
                  value={localAiModel}
                  disabled={localAiBusy}
                  onChange={(e) => setLocalAiModel(e.target.value as 'gemma4:e2b' | 'gemma4:e4b')}
                >
                  <option value="gemma4:e2b">Gemma 4 e2b — سريع (موصى به لـ 4–6GB VRAM)</option>
                  <option value="gemma4:e4b">Gemma 4 e4b — أعمق (لـ 8GB+ VRAM)</option>
                </select>

                <button
                  type="button"
                  className="btn primary"
                  disabled={localAiBusy}
                  onClick={() => {
                    setLocalAiBusy(true);
                    void window.jisrDesktop
                      .installLocalGemma4(localAiModel)
                      .then((st) => {
                        if (st) setLocalAiInfo(st);
                        return window.jisrDesktop.getAiStatus().then((a) =>
                          setAiStatus({ configured: a.configured, textModel: a.textModel })
                        );
                      })
                      .catch(() => {})
                      .finally(() => setLocalAiBusy(false));
                  }}
                >
                  <Download size={14} />
                  <span>
                    {localAiBusy
                      ? 'جارٍ التثبيت والربط…'
                      : localAiInfo?.phase === 'ready' && localAiInfo.models.includes(localAiModel)
                        ? 'ربط مباشر بـ جسر'
                        : 'تثبيت وربط Gemma 4 محليًا'}
                  </span>
                </button>

                {localAiInfo?.connectedToJisr && (
                  <button
                    type="button"
                    className="btn"
                    disabled={localAiBusy}
                    onClick={() => {
                      setLocalAiBusy(true);
                      void window.jisrDesktop
                        .connectLocalGemma4('gemini', localAiModel)
                        .then((r) => {
                          if (r?.status) setLocalAiInfo(r.status);
                          return window.jisrDesktop.getAiStatus().then((a) =>
                            setAiStatus({ configured: a.configured, textModel: a.textModel })
                          );
                        })
                        .catch(() => {})
                        .finally(() => setLocalAiBusy(false));
                    }}
                  >
                    تبديل إلى Gemini السحابي
                  </button>
                )}
              </div>

              {(localAiInfo?.phase === 'installing_ollama' ||
                localAiInfo?.phase === 'pulling_model' ||
                localAiInfo?.phase === 'connecting') &&
                typeof localAiInfo.percent === 'number' && (
                  <div style={{ width: '100%', height: 7, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${Math.min(100, Math.max(2, localAiInfo.percent))}%`,
                        height: '100%',
                        background: 'linear-gradient(90deg, #38bdf8, #34d399)',
                        transition: 'width 250ms ease',
                      }}
                    />
                  </div>
                )}
            </section>

            <section className="card col">
              <div className="row-between">
                <h2 style={{ margin: 0 }}>الذكاء الاصطناعي (Gemini AI)</h2>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void window.jisrDesktop
                      .getAiStatus()
                      .then((st) => setAiStatus({ configured: st.configured, textModel: st.textModel }))
                      .catch(() => {})
                  }
                >
                  <RefreshCw size={14} />
                  <span>فحص الحالة</span>
                </button>
              </div>
              <div className="sub">
                {aiStatus
                  ? aiStatus.configured
                    ? `مفعّل وجاهز · النموذج النشط: ${aiStatus.textModel || 'Gemini'}`
                    : 'غير مفعّل بعد — أضف مفتاح Gemini API أدناه'
                  : 'اضغط «فحص الحالة» أو أدخل مفتاح Gemini API لتحديثه مباشرة على الخادم.'}
              </div>
              <form
                className="row"
                style={{ gap: 8 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const key = aiKeyInput.trim();
                  if (!key || aiKeySaving) return;
                  setAiKeySaving(true);
                  setAiKeyNotice(null);
                  void window.jisrDesktop
                    .setAiKey(key)
                    .then((res) => {
                      setAiStatus({ configured: res.configured, textModel: res.textModel });
                      setAiKeyInput('');
                      setAiKeyNotice('تم التحقق وحفظ مفتاح Gemini API بنجاح.');
                    })
                    .catch((err) => {
                      setAiKeyNotice(err instanceof Error ? err.message : 'فشل التحقق من المفتاح');
                    })
                    .finally(() => setAiKeySaving(false));
                }}
              >
                <input
                  type="password"
                  dir="ltr"
                  className="input ltr"
                  placeholder="AIza... مفتاح Gemini API"
                  value={aiKeyInput}
                  onChange={(e) => setAiKeyInput(e.target.value)}
                />
                <button type="submit" className="btn primary" disabled={aiKeySaving || aiKeyInput.trim().length < 10}>
                  {aiKeySaving ? 'جارٍ التحقق...' : 'حفظ المفتاح'}
                </button>
              </form>
              {aiKeyNotice && <div className="sub">{aiKeyNotice}</div>}
            </section>

            <section className="card col">
              <h2>ترتيب الشاشات المكتشفة ({state.monitors.length})</h2>
              {state.monitors.map((m) => (
                <div key={m.id} className="item-box">
                  <div className="row-between">
                    <strong>
                      الشاشة {m.windowsNumber} — <bdi>{m.friendlyName}</bdi>
                    </strong>
                    {m.isPrimary && <span className="badge ok">الشاشة الرئيسية</span>}
                  </div>
                  <div className="sub ltr" style={{ textAlign: 'right' }}>
                    {m.width}×{m.height} · الموقع ({m.left}, {m.top}) · التحجيم {Math.round(m.scale * 100)}%
                  </div>
                </div>
              ))}
            </section>
          </div>
        )}

        {activeTab === 'files' && (
          <div className="col" style={{ gap: 16 }}>
            <section className="card col">
              <div className="row-between">
                <div>
                  <h2 style={{ margin: 0 }}>التنزيلات المشتركة بين الكمبيوتر والجوال</h2>
                  <div className="sub">
                    {dlSyncedAt ? `آخر مزامنة: ${new Date(dlSyncedAt).toLocaleTimeString('ar-SA-u-nu-latn')}` : 'تظهر هنا الملفات المستلمة والمحمّلة عبر الجهازين'}
                    {dlOffline && ' · وضع عدم الاتصال (نسخة مخزنة)'}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void window.jisrDesktop.syncDownloadsNow().then((r) => {
                      setDlItems(r.items);
                      setDlSyncedAt(r.syncedAt);
                      setDlOffline(r.offline);
                    })
                  }
                >
                  <RefreshCw size={15} />
                  <span>تحديث التنزيلات</span>
                </button>
              </div>

              <label className="item-box row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={Boolean(state.winDownloadsEnabled)}
                  onChange={(e) =>
                    void window.jisrDesktop.setWinDownloadsConfig(e.target.checked).then((s) => {
                      setState(s);
                      void loadDownloads();
                    })
                  }
                />
                <div>
                  <strong>إظهار مجلد التنزيلات في Windows داخل التطبيق</strong>
                  <div className="sub">يتيح لك تصفح ملفات التنزيلات من المتصفح وفتحها أو سحبها من جوالك مباشرة</div>
                </div>
              </label>

              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <input
                  className="input"
                  placeholder="بحث باسم الملف في التنزيلات..."
                  value={dlSearch}
                  onChange={(e) => setDlSearch(e.target.value)}
                />
                <button
                  type="button"
                  className={`chip ${dlFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setDlFilter('all')}
                >
                  كل الأجهزة
                </button>
                <button
                  type="button"
                  className={`chip ${dlFilter === 'self' ? 'active' : ''}`}
                  onClick={() => setDlFilter('self')}
                >
                  هذا الجهاز
                </button>
                <button
                  type="button"
                  className={`chip ${dlFilter === 'peer' ? 'active' : ''}`}
                  onClick={() => setDlFilter('peer')}
                >
                  {primaryPhoneName}
                </button>
              </div>

              {phonePullNotice && (
                <div className="row" role="status" style={{ gap: 8 }}>
                  <span className="sub">{phonePullNotice}</span>
                  {phonePull && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setPhonePull(null);
                        setPhonePullNotice(null);
                      }}
                    >
                      إلغاء
                    </button>
                  )}
                </div>
              )}

              {filteredDownloads.length === 0 ? (
                <div className="sub">لا توجد ملفات مطابقة في قسم التنزيلات بعد.</div>
              ) : (
                <div className="col">
                  {filteredDownloads.map((item) => (
                    <div key={item.id} className="item-box row-between">
                      <div>
                        <div className="row">
                          <Download size={16} color="var(--primary)" />
                          <strong><bdi dir="auto">{item.name}</bdi></strong>
                          {item.availableOnBoth ? (
                            <span className="badge ok">متاح على الجهازين</span>
                          ) : (
                            <span className="badge info">{item.deviceName}</span>
                          )}
                        </div>
                        <div className="sub ltr" style={{ textAlign: 'right', marginTop: 3 }}>
                          {formatBytesAr(item.size)} · {new Date(item.completedAt).toLocaleString('ar-SA-u-ca-gregory-nu-latn')}
                        </div>
                      </div>
                      <div className="row">
                        {item.deviceKind === 'desktop' && item.localRef ? (
                          <button
                            type="button"
                            className="btn primary"
                            onClick={() => void window.jisrDesktop.openLocalFile(item.localRef!)}
                          >
                            <ExternalLink size={15} />
                            <span>فتح</span>
                          </button>
                        ) : item.deviceKind === 'phone' ? (
                          <>
                            {canPreviewOnPc(item) && (
                              <button
                                type="button"
                                className="btn"
                                disabled={Boolean(phonePull)}
                                onClick={() => void requestPhoneFile(item, 'preview')}
                              >
                                <Eye size={15} />
                                <span>{phonePull?.id === item.id && phonePull.mode === 'preview' ? 'جارٍ الجلب…' : 'معاينة'}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn primary"
                              disabled={Boolean(phonePull)}
                              onClick={() => void requestPhoneFile(item, 'download')}
                            >
                              <Download size={15} />
                              <span>{phonePull?.id === item.id && phonePull.mode === 'download' ? 'جارٍ التنزيل…' : 'تنزيل'}</span>
                            </button>
                          </>
                        ) : (
                          <span className="sub">محفوظ على الجوال</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="card">
              <div className="row-between" style={{ marginBottom: 12 }}>
                <h2 style={{ margin: 0 }}>المجلدات المشاركة لنقل الملفات ({state.sharedFolders?.length || 0})</h2>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void window.jisrDesktop.pickAndAddFolder().then(setState)}
                >
                  إضافة مجلد مشارك
                </button>
              </div>
              <div className="col">
                {(state.sharedFolders || []).map((f, idx) => (
                  <div key={f.id} className="item-box">
                    <div className="row-between">
                      <div>
                        <strong>{f.label}</strong>
                        <div className="sub ltr" style={{ textAlign: 'right' }}>{f.path}</div>
                      </div>
                      <div className="perms-row">
                        <label>
                          <input
                            type="checkbox"
                            checked={f.allowReceive}
                            onChange={(e) => {
                              const next = state.sharedFolders.map((x, i) =>
                                i === idx ? { ...x, allowReceive: e.target.checked } : x
                              );
                              void window.jisrDesktop.updateSharedFolders(next).then(setState);
                            }}
                          />
                          <span>استقبال من الجوال</span>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={f.allowBrowse}
                            onChange={(e) => {
                              const next = state.sharedFolders.map((x, i) =>
                                i === idx ? { ...x, allowBrowse: e.target.checked } : x
                              );
                              void window.jisrDesktop.updateSharedFolders(next).then(setState);
                            }}
                          />
                          <span>تصفح وتنزيل</span>
                        </label>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {activeTab === 'tasks' && (
          <section className="card col">
            <div className="row-between">
              <h2 style={{ margin: 0 }}>المهام والمواعيد المتزامنة ({tasks.length})</h2>
              <button type="button" className="btn" onClick={() => void loadTasks()}>
                <RefreshCw size={15} />
                <span>تحديث</span>
              </button>
            </div>
            {state.pairings.length === 0 ? (
              <p className="sub">اقترن بجوالك لعرض ومزامنة مهامك ومواعيدك هنا.</p>
            ) : (
              <>
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newTaskTitle.trim()) return;
                    const todayIso = new Date().toISOString().slice(0, 10);
                    void window.jisrDesktop
                      .createQuickTask({ title: newTaskTitle, date: todayIso, startTime: newTaskTime || null })
                      .then(() => {
                        setNewTaskTitle('');
                        void loadTasks();
                      });
                  }}
                >
                  <input
                    className="input"
                    placeholder="أضف مهمة أو موعدًا لليوم..."
                    value={newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                  />
                  <input
                    type="time"
                    className="input ltr"
                    style={{ maxInlineSize: 130 }}
                    value={newTaskTime}
                    onChange={(e) => setNewTaskTime(e.target.value)}
                  />
                  <button type="submit" className="btn primary">
                    <Plus size={16} />
                    <span>إضافة</span>
                  </button>
                </form>

                <div className="col">
                  {tasks.length === 0 ? (
                    <div className="sub">لا توجد مهام نشطة بعد.</div>
                  ) : (
                    tasks.slice(0, 30).map((t) => (
                      <div key={t.id} className="item-box row-between">
                        <div>
                          <strong style={{ textDecoration: t.status === 'done' ? 'line-through' : 'none' }}>
                            {t.title}
                          </strong>
                          <div className="sub">
                            {formatArabicDate(t.date, t.tz)} {t.startTime ? `· ${t.startTime}` : '· مهمة مرنة'}
                          </div>
                        </div>
                        <span className={`badge ${t.status === 'done' ? 'ok' : 'info'}`}>
                          {t.status === 'done' ? 'مكتملة' : 'قيد التنفيذ'}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {activeTab === 'assistant' && (
          <div className="col" style={{ gap: 16 }}>
            <section className="card col">
              <h2>المحادثة النصية المشتركة مع المساعد الذكي</h2>
              {state.pairings.length === 0 ? (
                <p className="sub">المتحدث الصوتي المباشر بالأعلى يعمل فورًا على الكمبيوتر. اقترن بجوالك لمزامنة سجل المحادثة النصية بين الجهازين.</p>
              ) : (
                <>
                  <div className="col" style={{ maxBlockSize: '42vh', overflowY: 'auto', padding: 4 }}>
                    {chatMessages.map((m) => (
                      <div
                        key={m.id}
                        className="item-box col"
                        style={{
                          gap: 6,
                          alignSelf: m.role === 'user' ? 'flex-start' : 'flex-end',
                          maxInlineSize: '84%',
                          borderColor: m.role === 'user' ? 'var(--primary)' : 'var(--border)',
                        }}
                      >
                        {m.metadata?.steps && m.metadata.steps.length > 0 && (
                          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                            {m.metadata.steps.map((st, idx) => (
                              <span key={idx} className={`badge ${st.ok ? 'ok' : 'warn'}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                {st.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                                <span>{st.label}</span>
                              </span>
                            ))}
                          </div>
                        )}
                        <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                        {m.cards?.map((card, cIdx) => {
                          const tok = card.kind === 'confirm' && typeof card.data?.token === 'string' ? card.data.token : null;
                          if (!tok) return null;
                          return (
                            <div key={cIdx} className="row" style={{ gap: 8, marginTop: 4 }}>
                              <button
                                type="button"
                                className="btn primary"
                                onClick={() =>
                                  void window.jisrDesktop.confirmAssistantAction(tok, true).then((r) => {
                                    if (r.reply) setChatMessages((prev) => [...prev, r.reply!]);
                                  })
                                }
                              >
                                تأكيد التنفيذ
                              </button>
                              <button
                                type="button"
                                className="btn danger"
                                onClick={() =>
                                  void window.jisrDesktop.confirmAssistantAction(tok, false).then((r) => {
                                    if (r.reply) setChatMessages((prev) => [...prev, r.reply!]);
                                  })
                                }
                              >
                                إلغاء
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  <form
                    className="row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!chatDraft.trim() || chatSending) return;
                      setChatSending(true);
                      void window.jisrDesktop
                        .sendAssistantMessage(chatDraft.trim())
                        .then((res) => {
                          setChatMessages((prev) => [...prev, res.userMessage, res.reply]);
                          setChatDraft('');
                        })
                        .finally(() => setChatSending(false));
                    }}
                  >
                    <input
                      className="input"
                      placeholder="اكتب أمرك بالعربية لينفذه المساعد فورًا على الكمبيوتر..."
                      value={chatDraft}
                      onChange={(e) => setChatDraft(e.target.value)}
                    />
                    <button type="submit" className="btn primary" disabled={chatSending || !chatDraft.trim()}>
                      <Send size={16} />
                      <span>{chatSending ? 'جارٍ التنفيذ...' : 'إرسال'}</span>
                    </button>
                  </form>
                </>
              )}
            </section>
          </div>
        )}
      </main>
      {phonePreview && (
        <PhonePreviewModal
          info={phonePreview}
          isSaving={previewSaving}
          onSave={() => void savePhonePreview()}
          onClose={closePhonePreview}
        />
      )}
    </div>
  );
};

const PREVIEW_MAX_BYTES = 300 * 1024 * 1024;
const PULL_TIMEOUT_MS = 5 * 60_000; // large videos go up in 1.5 MB chunks

/** Photos and videos small enough to load into memory for an in-app preview. */
function canPreviewOnPc(item: DownloadCatalogItem): boolean {
  const media = /^(image|video)\//.test(item.mime) || /\.(png|jpe?g|gif|webp|bmp|mp4|mov|m4v|webm)$/i.test(item.name);
  return media && item.size <= PREVIEW_MAX_BYTES;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

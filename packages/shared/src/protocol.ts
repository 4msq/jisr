/** Desktop app theme; najdi/gazelle are colour palettes layered on dark (synced from the phone). */
export type DesktopTheme = 'dark' | 'light' | 'najdi' | 'gazelle';

export type DeviceKind = 'phone' | 'desktop';

export interface AccountSettings {
  weekStartDay: number; // 6 = Saturday, 0 = Sunday, 1 = Monday
  workStartHour: string; // '09:00'
  workEndHour: string; // '22:00'
  lastViewMode: 'single' | 'dual';
  lastMonitorId?: string;
}

export interface DevicePermissions {
  view: boolean;
  control: boolean;
  files: boolean;
  unattended: boolean;
}

export interface PairedDeviceDto {
  pairingId: string;
  deviceId: string;
  kind: DeviceKind;
  name: string;
  publicKey: string;
  permissions: DevicePermissions;
  online: boolean;
  lastSeenAt: string | null;
  lastSessionAt: string | null;
}

export interface MonitorInfo {
  id: string; // e.g., "\\.\DISPLAY1"
  displayId: string; // Electron display.id as string
  windowsNumber: number; // 1, 2, ...
  friendlyName: string;
  isPrimary: boolean;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  dpi: number;
  scale: number;
  orientation: number; // 0, 90, 180, 270
}

export type ViewMode = 'single' | 'dual';
export type QualityMode = 'responsive' | 'clarity';

export interface ViewStateMessage {
  t: 'view';
  mode: ViewMode;
  monitor: string; // selected monitorId or focused monitorId
  focus: string | null; // focused monitorId when in dual mode
  quality: QualityMode;
}

export type InputDataChannelMessage = {
  t: 'move';
  monitorId: string;
  u: number;
  v: number;
};

export type ControlDataChannelMessage =
  | { t: 'button'; monitorId: string; u: number; v: number; btn: 'left' | 'right' | 'middle'; action: 'down' | 'up' }
  | { t: 'wheel'; monitorId: string; u: number; v: number; dx: number; dy: number }
  | { t: 'key'; vk: number; action: 'down' | 'up' }
  | { t: 'text'; s: string }
  | ViewStateMessage
  | { t: 'ping'; id: number; sentAt: number }
  | { t: 'pong'; id: number; sentAt: number; serverTs: number }
  | { t: 'probe'; seq: number; color: 'black' | 'white'; ts: number; monitorId?: string }
  | { t: 'probe_stop' }
  | { t: 'streams'; items: Array<{ mid: string; monitorId: string }> }
  | { t: 'monitors'; items: MonitorInfo[] }
  | { t: 'protected'; secureDesktop: boolean; foregroundElevated: boolean; selfElevated: boolean; desktopName: string }
  | { t: 'encoder_stats'; items: Array<{ monitorId: string; codec: string; encoderImplementation: string; powerEfficientEncoder: boolean; width: number; height: number; fps: number; encodeTimeMs?: number }> }
  | { t: 'permission_denied'; action: string }
  | { t: 'session_stop'; reason: string };

export type FileControlMessage =
  | { t: 'list_req'; reqId: string; folderId: string; relPath: string }
  | { t: 'list_res'; reqId: string; ok: boolean; entries?: Array<{ name: string; isDir: boolean; size: number; modifiedAt: string }>; error?: string }
  | { t: 'roots_req'; reqId: string }
  | { t: 'roots_res'; reqId: string; roots: Array<{ id: string; label: string; allowReceive: boolean; allowBrowse: boolean }> }
  | { t: 'download_req'; reqId: string; folderId: string; relPath: string; transferId: string }
  | { t: 'offer'; transferId: string; direction: 'upload' | 'download'; name: string; size: number; mime: string; folderId?: string; relPath?: string }
  | { t: 'accept'; transferId: string; offset: number }
  | { t: 'ack'; transferId: string; receivedOffset: number }
  | { t: 'conflict'; transferId: string; existingName: string; existingSize: number }
  | { t: 'conflict_choice'; transferId: string; choice: 'keep_both' | 'replace' | 'skip' }
  | { t: 'reject'; transferId: string; reason: string }
  | { t: 'complete'; transferId: string; sha256: string }
  | { t: 'verified'; transferId: string; savedName: string; savedPath?: string }
  | { t: 'hash_mismatch'; transferId: string }
  | { t: 'cancel'; transferId: string }
  | { t: 'input_activity'; active: boolean };

// Cross-device Downloads Catalog
export type DownloadSourceKind = 'transfer' | 'win_downloads' | 'imported';

export interface DownloadCatalogItem {
  id: string;
  accountId: string;
  deviceId: string;
  deviceName: string;
  deviceKind: DeviceKind;
  name: string;
  mime: string;
  size: number;
  sha256: string | null;
  source: DownloadSourceKind;
  localRef: string | null;
  completedAt: string;
  updatedAt: string;
  availableOnBoth?: boolean;
  peerDeviceNames?: string[];
}

// Remote PC Quick & Assistant Commands (over WS with optional idempotent commandId)
export type PcAppId = 'browser' | 'explorer' | 'notepad' | 'calc' | 'taskmgr' | 'settings' | 'mspaint';

export type PcQuickCommand =
  | { kind: 'sys_info'; commandId?: string }
  | { kind: 'media'; action: 'play_pause' | 'next' | 'prev' | 'vol_up' | 'vol_down' | 'vol_mute'; commandId?: string }
  | { kind: 'screenshot'; monitorNumber?: number; commandId?: string }
  | { kind: 'clipboard_get'; commandId?: string }
  | { kind: 'clipboard_set'; text: string; commandId?: string }
  | { kind: 'open_url'; url: string; commandId?: string }
  | { kind: 'launch_app'; app: PcAppId | (string & {}); commandId?: string }
  | { kind: 'presentation'; action: 'next' | 'prev' | 'start' | 'esc' | 'alttab' | 'desktop'; commandId?: string }
  | {
      kind: 'power';
      action:
        | 'lock'
        | 'monitors_off'
        | 'sleep'
        | 'shutdown'
        | 'restart'
        | 'shutdown_30m'
        | 'shutdown_60m'
        | 'cancel_shutdown';
      commandId?: string;
    }
  | { kind: 'open_file'; filePath?: string; ext?: string; query?: string; unrestricted?: boolean; commandId?: string }
  | { kind: 'read_file_slice'; filePath: string; offset: number; length: number; unrestricted?: boolean; commandId?: string }
  | { kind: 'stat_file'; filePath: string; withSha256?: boolean; unrestricted?: boolean; commandId?: string }
  | {
      kind: 'write_file_chunk';
      uploadId: string;
      fileName: string;
      offset: number;
      b64: string;
      eof: boolean;
      destFolder?: string;
      openAfterSave?: boolean;
      /** Save to a temp preview folder on the PC instead of the downloads folder (no catalog row). */
      preview?: boolean;
      commandId?: string;
    }
  | { kind: 'organize_preview'; filterKind: 'images_today' | 'pdfs_today' | 'all_today'; destFolderName: string; commandId?: string }
  | { kind: 'organize_apply'; sourcePaths: string[]; destDir: string; overwrite?: boolean; commandId?: string }
  | { kind: 'check_command'; targetCommandId: string }
  | { kind: 'sync_downloads' }
  | { kind: 'run_shell'; shell: 'powershell' | 'cmd'; command: string; cwd?: string; timeoutMs?: number; commandId?: string }
  | { kind: 'type_text'; text: string; targetWindow?: string; pressEnter?: boolean; commandId?: string }
  | { kind: 'key_combo'; keys: string[]; targetWindow?: string; commandId?: string }
  | {
      kind: 'mouse_action';
      action: 'move' | 'click' | 'double_click' | 'right_click' | 'scroll';
      x?: number;
      y?: number;
      monitor?: number;
      coordSpace?: 'screenshot' | 'physical' | 'normalized';
      delta?: number;
      commandId?: string;
    }
  | { kind: 'ui_inspect'; windowTitle?: string; maxElements?: number; commandId?: string }
  | {
      kind: 'ui_click';
      elementName: string;
      windowTitle?: string;
      action?: 'click' | 'double_click' | 'right_click' | 'focus';
      commandId?: string;
    }
  | { kind: 'list_dir'; path: string; commandId?: string }
  | { kind: 'read_text_file'; path: string; maxBytes?: number; commandId?: string }
  | { kind: 'write_text_file'; path: string; content: string; append?: boolean; commandId?: string }
  | { kind: 'file_op'; op: 'copy' | 'move' | 'delete' | 'mkdir' | 'rename'; src: string; dest?: string; commandId?: string }
  | { kind: 'window_list'; commandId?: string }
  | { kind: 'window_focus'; titleContains: string; commandId?: string }
  | { kind: 'window_action'; titleContains: string; action: 'minimize' | 'maximize' | 'close'; commandId?: string }
  | { kind: 'process_list'; commandId?: string }
  | { kind: 'process_kill'; name?: string; pid?: number; commandId?: string }
  | { kind: 'volume'; action: 'set' | 'up' | 'down' | 'mute' | 'unmute'; level?: number; commandId?: string }
  | {
      kind: 'search_file_content';
      query: string;
      rootPath?: string;
      extensions?: string[];
      maxResults?: number;
      commandId?: string;
    }
  | { kind: 'capture_webcam'; commandId?: string }
  | { kind: 'toggle_jarvis_hud'; visible?: boolean; commandId?: string }
  | { kind: 'set_guard_state'; armed: boolean; captureOnActivity?: boolean; commandId?: string }
  | {
      kind: 'control_jisr_app';
      target: 'voice_pill' | 'jarvis_hud' | 'main_window' | 'app';
      action:
        | 'move'
        | 'show'
        | 'hide'
        | 'toggle'
        | 'minimize'
        | 'maximize'
        | 'focus'
        | 'set_opacity'
        | 'set_always_on_top'
        | 'set_theme'
        | 'set_wake_word'
        | 'set_hud_title'
        | 'set_hud_buttons'
        | 'reset_layout';
      position?: HudAnchorPosition;
      x?: number;
      y?: number;
      monitor?: number;
      opacity?: number;
      alwaysOnTop?: boolean;
      theme?: DesktopTheme;
      wakeEnabled?: boolean;
      title?: string;
      buttons?: string[];
      commandId?: string;
    }
  | {
      kind: 'get_pc_context';
      includeClipboard?: boolean;
      commandId?: string;
    }
  | {
      kind: 'system_quick_toggle';
      action:
        | 'set_brightness'
        | 'set_theme_dark'
        | 'set_theme_light'
        | 'empty_recycle_bin'
        | 'open_settings'
        | 'network_info';
      value?: number | string;
      commandId?: string;
    }
  | {
      kind: 'grep_files';
      query: string;
      dirPath?: string;
      extensions?: string[];
      regex?: boolean;
      maxMatches?: number;
      commandId?: string;
    }
  | {
      kind: 'run_batch_actions';
      steps: Array<
        | { kind: 'wait'; ms: number }
        | { kind: 'cmd'; cmd: PcQuickCommand }
      >;
      stopOnError?: boolean;
      commandId?: string;
    }
  | {
      kind: 'screen_overlay';
      action: 'highlight' | 'island' | 'clear';
      targetText?: string;
      targetWindow?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      coordSpace?: 'screenshot' | 'normalized' | 'physical';
      anchor?: 'center' | 'topleft';
      label?: string;
      color?: string;
      durationMs?: number;
      status?: 'running' | 'done' | 'error';
      commandId?: string;
    };

export type HudAnchorPosition =
  | 'top-right'
  | 'top-left'
  | 'top-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'center';

export interface ClipboardEntryDto {
  id: string;
  accountId: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  sourceKind: DeviceKind;
  text: string;
  kind?: 'text' | 'url' | 'code' | 'image';
  pinned?: boolean;
  createdAt: string;
}

export interface BackgroundMissionStepDto {
  tool: string;
  label: string;
  ok: boolean;
  detail?: string;
  at: string;
}

export interface BackgroundMissionDto {
  id: string;
  accountId: string;
  goal: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  currentStep: number;
  totalSteps: number;
  progressPct: number;
  steps: BackgroundMissionStepDto[];
  resultSummary: string | null;
  notifyByCall: boolean;
  errorText: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type JisrPersonaMode = 'pilot' | 'balanced' | 'engineer';

export type SmartTriggerEvent =
  | 'battery_low'
  | 'pdf_downloaded'
  | 'download_done'
  | 'build_done'
  | 'cpu_high'
  | 'ram_high';

export type SmartTriggerAction =
  | 'notify'
  | 'interactive_call'
  | 'power_saver_and_notify'
  | 'offer_send_or_summarize_pdf'
  | 'run_background_mission';

export interface SmartTriggerRuleDto {
  id: string;
  nameAr: string;
  event: SmartTriggerEvent;
  threshold?: number;
  action: SmartTriggerAction;
  actionPrompt?: string;
  enabled: boolean;
}

export type AssistantMemoryCategory = 'preference' | 'project' | 'folder' | 'person' | 'routine' | 'general';

export interface AssistantMemoryDto {
  id: string;
  accountId: string;
  category: AssistantMemoryCategory;
  keySlug: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export type PcAlertKind =
  | 'cpu_high'
  | 'ram_high'
  | 'battery_low'
  | 'download_done'
  | 'meeting_soon'
  | 'guard_intrusion'
  | 'guard_locked'
  | 'build_done'
  | 'custom';
export type PcAlertSeverity = 'info' | 'warning' | 'critical';

export interface PcAlertSuggestedAction {
  label: string;
  kind: 'process_kill' | 'run_scene' | 'disarm_guard' | 'open_file';
  payload: Record<string, unknown>;
}

export interface PcAlertDto {
  id: string;
  accountId: string;
  desktopId: string;
  desktopName: string;
  kind: PcAlertKind;
  severity: PcAlertSeverity;
  title: string;
  body: string;
  imageUrl?: string | null;
  suggestedAction?: PcAlertSuggestedAction | null;
  readAt: string | null;
  createdAt: string;
}

export type JarvisSceneStep =
  | { kind: 'launch_app'; app: string }
  | { kind: 'open_url'; url: string }
  | { kind: 'process_kill'; name: string }
  | { kind: 'volume'; action: 'set' | 'mute' | 'unmute'; level?: number }
  | { kind: 'power'; action: 'lock' | 'monitors_off' | 'sleep' | 'shutdown_30m' | 'shutdown_60m' | 'cancel_shutdown' }
  | { kind: 'run_shell'; command: string }
  | { kind: 'set_guard'; armed: boolean }
  | { kind: 'toggle_hud'; visible: boolean };

export interface JarvisSceneDto {
  id: string;
  accountId: string;
  slug: string;
  name: string;
  icon: string;
  description: string;
  steps: JarvisSceneStep[];
  isBuiltin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GuardSettingsDto {
  accountId: string;
  armed: boolean;
  autoLockOnDisconnect: boolean;
  disconnectGraceSec: number;
  captureOnActivity: boolean;
  updatedAt: string;
}

export interface GuardEventDto {
  id: string;
  accountId: string;
  desktopId: string;
  desktopName: string;
  kind: string;
  message: string;
  imageDataUrl: string | null;
  createdAt: string;
}

export interface EmailSummaryDto {
  uid: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
  seen: boolean;
}

export interface EmailDraftDto {
  id: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo: string | null;
  status: 'pending' | 'sent' | 'cancelled';
  createdAt: string;
  sentAt: string | null;
}

export interface DailyBriefingDto {
  generatedAt: string;
  timezone: string;
  dateAr: string;
  hijriDateAr: string;
  time12Ar: string;
  greetingAr: string;
  weather: {
    city: string;
    temperatureC: number;
    feelsLikeC: number;
    conditionAr: string;
    minTempC?: number;
    maxTempC?: number;
  } | null;
  agenda: {
    total: number;
    done: number;
    remaining: number;
    items: Array<{
      id: string;
      title: string;
      startTime: string | null;
      startTimeAr: string | null;
      status: string;
    }>;
  };
  recentFiles: Array<{
    id: string;
    name: string;
    size: number;
    deviceKind: DeviceKind;
    completedAt: string;
  }>;
  pcStatus: {
    online: boolean;
    desktopName: string | null;
    unreadAlerts: number;
  };
  spokenSummaryAr: string;
}

// Signaling & Hub WebSocket messages
export type WsClientMessage =
  | { type: 'auth'; token: string }
  | { type: 'ping' }
  | { type: 'session.request'; sessionId: string; desktopId: string; purpose: 'desktop' | 'files'; ts: number; sig: string }
  | { type: 'session.accept'; sessionId: string }
  | { type: 'session.reject'; sessionId: string; reason: string }
  | { type: 'session.end'; sessionId: string; reason: string }
  | { type: 'rtc.offer'; sessionId: string; targetDeviceId: string; sdp: string; fpSig: string }
  | { type: 'rtc.answer'; sessionId: string; targetDeviceId: string; sdp: string; fpSig: string }
  | { type: 'rtc.ice'; sessionId: string; targetDeviceId: string; candidate: unknown }
  | { type: 'file.incoming'; phoneId: string; files: Array<{ name: string; size: number; mime: string }> }
  | { type: 'pc.command'; reqId: string; desktopId: string; cmd: PcQuickCommand }
  | { type: 'pc.command.result'; reqId: string; phoneId: string; ok: boolean; data?: Record<string, unknown>; error?: string };

export type WsServerMessage =
  | { type: 'auth.ok'; deviceId: string; accountId: string; kind: DeviceKind }
  | { type: 'auth.error'; error: string }
  | { type: 'pong' }
  | { type: 'presence'; desktopId: string; online: boolean; lastSeenAt: string | null }
  | { type: 'pairing.approved'; pairing: PairedDeviceDto }
  | { type: 'pairing.revoked'; pairingId: string; reason: string }
  | { type: 'pairing.updated'; pairingId: string; permissions: DevicePermissions }
  | { type: 'pairing.direct_request'; pairingId: string; phoneId: string; phoneName: string; sas: string; expiresAt: string }
  | { type: 'pairings.changed' }
  | { type: 'session.request'; sessionId: string; phoneId: string; phoneName: string; purpose: 'desktop' | 'files'; ts: number; sig: string }
  | { type: 'session.accepted'; sessionId: string; desktopId: string }
  | { type: 'session.rejected'; sessionId: string; reason: string }
  | { type: 'session.ended'; sessionId: string; reason: string }
  | { type: 'rtc.offer'; sessionId: string; fromDeviceId: string; sdp: string; fpSig: string }
  | { type: 'rtc.answer'; sessionId: string; fromDeviceId: string; sdp: string; fpSig: string }
  | { type: 'rtc.ice'; sessionId: string; fromDeviceId: string; candidate: unknown }
  | { type: 'tasks.changed'; seq: number }
  | { type: 'downloads.changed'; syncedAt: string }
  | { type: 'file.incoming'; desktopId: string; desktopName: string; files: Array<{ name: string; size: number; mime: string }> }
  | {
      type: 'file.push_ready';
      downloadId: string;
      name: string;
      size: number;
      mime: string;
      desktopName: string;
      sha256?: string | null;
    }
  | {
      type: 'file.upload_request';
      reqId: string;
      query?: string;
      catalogItemId?: string;
      destFolder?: string;
      openAfterSave?: boolean;
      prompt: string;
      /** Set when a PC asked for this phone file: send it to that PC and never fall back to the picker. */
      desktopId?: string;
      preview?: boolean;
    }
  | { type: 'clipboard.updated'; entry: ClipboardEntryDto }
  | { type: 'pc.alert'; alert: PcAlertDto }
  | { type: 'incoming.call'; callId: string; topic: string; reason: string; createdAt: string }
  | { type: 'mission.updated'; mission: BackgroundMissionDto }
  | { type: 'continuity.handoff'; title: string; url?: string; text?: string; source: 'desktop' | 'phone'; createdAt: string }
  | { type: 'guard.updated'; settings: GuardSettingsDto }
  | { type: 'pc.command'; reqId: string; phoneId: string; phoneName: string; cmd: PcQuickCommand }
  | { type: 'pc.command.result'; reqId: string; desktopId: string; ok: boolean; data?: Record<string, unknown>; error?: string }
  | {
      type: 'budget.updated';
      title: string;
      amount: number;
      walletName: string | null;
      todayRemaining: number;
      tomorrowProjectedBudget: number;
      noticeTitle?: string;
      noticeBody?: string;
      source: 'apple_pay' | 'bank_sms' | 'manual';
    }
  | { type: 'error'; error: string };

// Tasks & Sync
export type TaskKind = 'appointment' | 'flexible';
export type TaskStatus = 'todo' | 'done';
export type ReminderType = 'none' | 'notification' | 'call';

export interface TaskReminder {
  type: ReminderType;
  offsetMin: number; // e.g., 15 before start
}

export interface TaskRecord {
  id: string;
  accountId: string;
  title: string;
  notes: string;
  kind: TaskKind;
  date: string; // YYYY-MM-DD in task's tz
  startTime: string | null; // HH:mm in task's tz
  tz: string; // IANA e.g. Asia/Riyadh
  durationMin: number;
  priority: 0 | 1 | 2 | 3;
  status: TaskStatus;
  rrule: string | null;
  seriesId: string | null;
  originalDate: string | null; // YYYY-MM-DD for overrides
  exdates: string[]; // YYYY-MM-DD[]
  reminder: TaskReminder;
  version: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface TaskOccurrence {
  task: TaskRecord;
  occurrenceDate: string; // YYYY-MM-DD
  startTime: string | null;
  isOverride: boolean;
  isRecurring: boolean;
}

export interface SyncMutation {
  mutationId: string;
  op: 'upsert' | 'delete';
  task: TaskRecord;
}

// Assistant
export type AssistantActionKind =
  | 'undo'
  | 'open_phone_setup'
  | 'open_screen'
  | 'pick_file'
  | 'apply_proposal'
  | 'cancel_proposal'
  | 'confirm_action'
  | 'retry'
  | 'open_task_edit'
  | 'download_catalog_item'
  | 'preview_catalog_item'
  | 'open_on_pc'
  | 'enable_control_mode';

export interface AssistantActionButton {
  label: string;
  replyText?: string;
  action?: AssistantActionKind;
  payload?: Record<string, unknown>;
}

export type AssistantCardExecStatus = 'running' | 'done' | 'needs_confirm' | 'failed';

export interface AssistantCard {
  kind:
    | 'task_created'
    | 'task_updated'
    | 'agenda'
    | 'proposal'
    | 'transfer'
    | 'screen'
    | 'call'
    | 'confirm'
    | 'info'
    | 'error'
    | 'screenshot'
    | 'sys_info'
    | 'downloads_list'
    | 'pc_action';
  title: string;
  lines: string[];
  imageUrl?: string;
  undoId?: string;
  targetScope?: 'app' | 'windows';
  execStatus?: AssistantCardExecStatus;
  buttons?: AssistantActionButton[];
  data?: Record<string, unknown>;
}

export interface AssistantToolStep {
  tool: string;
  label: string;
  ok: boolean;
  detail?: string;
}

export interface AssistantMessageMetadata {
  steps?: AssistantToolStep[];
  confirmation?: { summary: string; token: string };
  model?: string;
}

export interface AssistantMessageDto {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  cards: AssistantCard[];
  createdAt: string;
  metadata?: AssistantMessageMetadata;
}

// Calls
export type CallJobStatus =
  | 'scheduled'
  | 'dialing'
  | 'ringing'
  | 'no_answer'
  | 'failed'
  | 'confirmed'
  | 'snoozed'
  | 'canceled'
  | 'completed';

export interface CallSettingsDto {
  callsEnabled: boolean;
  allowAnytime: boolean;
  quietStart: string; // HH:mm
  quietEnd: string; // HH:mm
  quietPolicy: 'defer' | 'notify' | 'skip';
  maxRetries: number;
  retryIntervalMin: number;
  privacyMode: boolean;
  fallbackPush: boolean;
  fallbackSms: boolean;
}

export interface CallJobDto {
  id: string;
  taskId: string | null;
  taskTitle: string | null;
  occurrenceDate: string | null;
  kind: 'reminder' | 'test' | 'direct' | 'snooze' | 'retry';
  scheduledAt: string;
  status: CallJobStatus;
  attempt: number;
  provider: string;
  messageText: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

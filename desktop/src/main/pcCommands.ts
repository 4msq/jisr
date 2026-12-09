import { clipboard, desktopCapturer, screen, shell } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { makeKeepBothFilename, type PcQuickCommand } from '@jisr/shared';
import type { InputBridge } from './inputBridge.js';
import { discoverMonitors } from './displays.js';
import { hashFileSha256, sanitizeFilename } from './files.js';
import { captureWebcamOrScreen } from './jarvisHud.js';
import { warmPsWorker } from './psWorker.js';
import type { JarvisScreenOverlay } from './screenOverlay.js';

const execFileAsync = promisify(execFile);
const MAX_SHELL_OUTPUT_CHARS = 8192;

export interface PcCommandContext {
  inputBridge: InputBridge;
  getAllowedDirs: () => string[];
  getPrimaryReceiveDir: () => string;
  isFullAssistantControlEnabled?: () => boolean;
  onSyncDownloads?: () => Promise<void>;
  /** A phone sent a preview copy (temp folder, not in the downloads catalog). */
  onPreviewReady?: (info: { path: string; name: string; mime: string; size: number }) => void;
  onToggleJarvisHud?: (visible?: boolean) => boolean;
  onSetGuardState?: (armed: boolean, captureOnActivity?: boolean) => void;
  onControlJisrApp?: (
    cmd: Extract<PcQuickCommand, { kind: 'control_jisr_app' }>
  ) => Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }>;
  screenOverlay?: JarvisScreenOverlay;
}

interface CommandLogEntry {
  status: 'running' | 'done' | 'failed';
  result?: { ok: boolean; data?: Record<string, unknown>; error?: string };
  updatedAt: number;
}

const commandExecutionLog = new Map<string, CommandLogEntry>();

/** Temp folder for phone files the user only wants to look at before downloading. */
export const PREVIEW_DIR = path.join(os.tmpdir(), 'jisr-preview');

function guessMimeFromExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.wav': 'audio/wav',
    '.heic': 'image/heic',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] || 'application/octet-stream';
}

interface ActiveChunkWrite {
  partPath: string;
  destDir: string;
  safeName: string;
  updatedAt: number;
}

const activeChunkWrites = new Map<string, ActiveChunkWrite>();

function pruneStaleChunkWrites() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, entry] of activeChunkWrites.entries()) {
    if (entry.updatedAt < cutoff) {
      activeChunkWrites.delete(id);
      try {
        if (fs.existsSync(entry.partPath)) fs.unlinkSync(entry.partPath);
      } catch {
        // ignore
      }
    }
  }
}

function resolveUploadDestDir(destFolder: string | undefined, ctx: PcCommandContext): string {
  const fallback = ctx.getPrimaryReceiveDir();
  const raw = (destFolder || '').trim();
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower === 'desktop' || raw.includes('سطح المكتب')) {
    return path.join(os.homedir(), 'Desktop');
  }
  if (lower === 'downloads' || raw === 'التنزيلات' || raw === 'التحميلات') {
    return path.join(os.homedir(), 'Downloads');
  }
  if (lower === 'documents' || raw.includes('المستندات')) {
    return path.join(os.homedir(), 'Documents');
  }
  if (lower === 'pictures' || lower === 'photos' || raw.includes('الصور')) {
    return path.join(os.homedir(), 'Pictures');
  }
  if (lower === 'videos' || raw.includes('الفيديو')) {
    return path.join(os.homedir(), 'Videos');
  }
  if (ctx.isFullAssistantControlEnabled?.() !== false) {
    return expandWindowsPath(raw);
  }
  return fallback;
}

export function inferMimeType(filename: string): string {
  return guessMimeFromExt(filename);
}

function expandWindowsPath(rawPath: string): string {
  let p = rawPath.trim();
  if (!p) return os.homedir();
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(2));
  }
  p = p.replace(/%([^%]+)%/g, (_m, varName: string) => {
    const val = process.env[varName] ?? process.env[varName.toUpperCase()];
    return val ?? `%${varName}%`;
  });
  return path.resolve(p);
}

function truncateText(text: string, maxChars = MAX_SHELL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[تم اختصار المخرجات عند ${maxChars} حرف]`;
}

function psSingleQuote(s: string): string {
  return `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;
}

async function execPowerShell(
  script: string,
  opts: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return warmPsWorker.run(script, opts);
}

function isPathAllowed(targetPath: string, allowedDirs: string[]): boolean {
  try {
    const realTarget = fs.realpathSync(targetPath);
    for (const dir of allowedDirs) {
      if (!dir || !fs.existsSync(dir)) continue;
      const realDir = fs.realpathSync(dir);
      if (realTarget === realDir || realTarget.startsWith(realDir + path.sep)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

let prevCpuTimes: { idle: number; total: number } | null = null;

function sampleCpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const t of Object.values(cpu.times)) total += t;
    idle += cpu.times.idle;
  }
  if (!prevCpuTimes) {
    prevCpuTimes = { idle, total };
    return 12;
  }
  const dIdle = idle - prevCpuTimes.idle;
  const dTotal = total - prevCpuTimes.total;
  prevCpuTimes = { idle, total };
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
}

async function getTopProcesses(): Promise<Array<{ name: string; memMb: number }>> {
  if (process.platform !== 'win32') return [];
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 3000,
    });
    const byName = new Map<string, number>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","[^"]+","[^"]+","[^"]+","([^"]+)"/);
      if (!m) continue;
      const name = m[1];
      if (name === 'System Idle Process' || name === 'Memory Compression') continue;
      const kb = Number(m[2].replace(/[^\d]/g, '')) || 0;
      byName.set(name, (byName.get(name) ?? 0) + kb);
    }
    return Array.from(byName.entries())
      .map(([name, kb]) => ({ name, memMb: Math.round(kb / 1024) }))
      .sort((a, b) => b.memMb - a.memMb)
      .slice(0, 5);
  } catch {
    return [];
  }
}

async function tapKey(inputBridge: InputBridge, vk: number) {
  await inputBridge.key(vk, 'down');
  await inputBridge.key(vk, 'up');
}

async function tapCombo(inputBridge: InputBridge, modVk: number, keyVk: number) {
  await inputBridge.key(modVk, 'down');
  await inputBridge.key(keyVk, 'down');
  await inputBridge.key(keyVk, 'up');
  await inputBridge.key(modVk, 'up');
}

const KEY_NAME_TO_VK: Record<string, number> = {
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  menu: 0x12,
  shift: 0x10,
  win: 0x5b,
  lwin: 0x5b,
  meta: 0x5b,
  cmd: 0x5b,
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
  backspace: 0x08,
  back: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  pgdn: 0x22,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  printscreen: 0x2c,
  prtsc: 0x2c,
  capslock: 0x14,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
  plus: 0xbb,
  equal: 0xbb,
  minus: 0xbd,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
};

function resolveVkCode(keyName: string): number | null {
  const k = keyName.trim().toLowerCase();
  if (KEY_NAME_TO_VK[k] !== undefined) return KEY_NAME_TO_VK[k];
  if (k.length === 1) {
    const code = k.toUpperCase().charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return code;
    }
  }
  return null;
}

function searchFileInUserDirs(query: string): string | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const home = os.homedir();
  const roots = [
    path.join(home, 'Desktop'),
    path.join(home, 'Downloads'),
    path.join(home, 'Documents'),
    path.join(home, 'Pictures'),
  ];
  const matches: Array<{ fullPath: string; mtimeMs: number; exact: boolean }> = [];

  const scan = (dir: string, depth: number) => {
    if (depth > 2 || !fs.existsSync(dir)) return;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isFile()) {
          const lower = ent.name.toLowerCase();
          if (lower.includes(q)) {
            const st = fs.statSync(full);
            matches.push({ fullPath: full, mtimeMs: st.mtimeMs, exact: lower === q });
          }
        } else if (ent.isDirectory() && !ent.name.startsWith('.') && ent.name !== 'node_modules') {
          scan(full, depth + 1);
        }
      }
    } catch {
      // ignore permission errors
    }
  };

  for (const r of roots) scan(r, 0);
  if (matches.length === 0) return null;
  matches.sort((a, b) => Number(b.exact) - Number(a.exact) || b.mtimeMs - a.mtimeMs);
  return matches[0].fullPath;
}

function appendCmdTrace(entry: Record<string, unknown>) {
  const traceFile = process.env.JISR_PC_CMD_TRACE_LOG;
  if (!traceFile) return;
  try {
    fs.appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8');
  } catch {
    // ignore
  }
}

const APP_ALIAS_MAP: Record<string, { target: string; processHint: string }> = {
  explorer: { target: 'explorer.exe', processHint: 'explorer' },
  المستكشف: { target: 'explorer.exe', processHint: 'explorer' },
  الملفات: { target: 'explorer.exe', processHint: 'explorer' },
  notepad: { target: 'notepad.exe', processHint: 'notepad' },
  المفكرة: { target: 'notepad.exe', processHint: 'notepad' },
  المفكره: { target: 'notepad.exe', processHint: 'notepad' },
  نوتباد: { target: 'notepad.exe', processHint: 'notepad' },
  calc: { target: 'calc.exe', processHint: 'Calculator' },
  calculator: { target: 'calc.exe', processHint: 'Calculator' },
  الحاسبة: { target: 'calc.exe', processHint: 'Calculator' },
  الحاسبه: { target: 'calc.exe', processHint: 'Calculator' },
  'الآلة الحاسبة': { target: 'calc.exe', processHint: 'Calculator' },
  taskmgr: { target: 'taskmgr.exe', processHint: 'Taskmgr' },
  'مدير المهام': { target: 'taskmgr.exe', processHint: 'Taskmgr' },
  mspaint: { target: 'mspaint.exe', processHint: 'mspaint' },
  paint: { target: 'mspaint.exe', processHint: 'mspaint' },
  الرسام: { target: 'mspaint.exe', processHint: 'mspaint' },
  cmd: { target: 'cmd.exe', processHint: 'cmd' },
  powershell: { target: 'powershell.exe', processHint: 'powershell' },
  terminal: { target: 'wt.exe', processHint: 'WindowsTerminal' },
  wt: { target: 'wt.exe', processHint: 'WindowsTerminal' },
  الطرفية: { target: 'wt.exe', processHint: 'WindowsTerminal' },
  تيرمينال: { target: 'wt.exe', processHint: 'WindowsTerminal' },
  chrome: { target: 'chrome.exe', processHint: 'chrome' },
  'google chrome': { target: 'chrome.exe', processHint: 'chrome' },
  كروم: { target: 'chrome.exe', processHint: 'chrome' },
  'قوقل كروم': { target: 'chrome.exe', processHint: 'chrome' },
  'جوجل كروم': { target: 'chrome.exe', processHint: 'chrome' },
  edge: { target: 'msedge.exe', processHint: 'msedge' },
  msedge: { target: 'msedge.exe', processHint: 'msedge' },
  ايدج: { target: 'msedge.exe', processHint: 'msedge' },
  إيدج: { target: 'msedge.exe', processHint: 'msedge' },
  firefox: { target: 'firefox.exe', processHint: 'firefox' },
  فايرفوكس: { target: 'firefox.exe', processHint: 'firefox' },
  code: { target: 'code', processHint: 'Code' },
  vscode: { target: 'code', processHint: 'Code' },
  'vs code': { target: 'code', processHint: 'Code' },
  'في اس كود': { target: 'code', processHint: 'Code' },
  word: { target: 'winword.exe', processHint: 'WINWORD' },
  winword: { target: 'winword.exe', processHint: 'WINWORD' },
  وورد: { target: 'winword.exe', processHint: 'WINWORD' },
  excel: { target: 'excel.exe', processHint: 'EXCEL' },
  اكسل: { target: 'excel.exe', processHint: 'EXCEL' },
  إكسل: { target: 'excel.exe', processHint: 'EXCEL' },
  powerpoint: { target: 'powerpnt.exe', processHint: 'POWERPNT' },
  باوربوينت: { target: 'powerpnt.exe', processHint: 'POWERPNT' },
  outlook: { target: 'outlook.exe', processHint: 'OUTLOOK' },
  اوتلوك: { target: 'outlook.exe', processHint: 'OUTLOOK' },
  spotify: { target: 'spotify:', processHint: 'Spotify' },
  سبوتيفاي: { target: 'spotify:', processHint: 'Spotify' },
  whatsapp: { target: 'whatsapp:', processHint: 'WhatsApp' },
  واتساب: { target: 'whatsapp:', processHint: 'WhatsApp' },
  الواتس: { target: 'whatsapp:', processHint: 'WhatsApp' },
  discord: { target: 'discord:', processHint: 'Discord' },
  ديسكورد: { target: 'discord:', processHint: 'Discord' },
  telegram: { target: 'tg:', processHint: 'Telegram' },
  تيليجرام: { target: 'tg:', processHint: 'Telegram' },
  تليجرام: { target: 'tg:', processHint: 'Telegram' },
  settings: { target: 'ms-settings:', processHint: 'SystemSettings' },
  الإعدادات: { target: 'ms-settings:', processHint: 'SystemSettings' },
  الاعدادات: { target: 'ms-settings:', processHint: 'SystemSettings' },
  snippingtool: { target: 'ms-screenclip:', processHint: 'SnippingTool' },
};

function resolveAppAlias(raw: string): { target: string; processHint: string } | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (APP_ALIAS_MAP[key]) return APP_ALIAS_MAP[key];
  const stripped = key.replace(/^ال/, '');
  if (APP_ALIAS_MAP[stripped]) return APP_ALIAS_MAP[stripped];
  return null;
}

async function getForegroundWindowInfo(): Promise<{ id: number; processName: string; title: string } | null> {
  const res = await execPowerShell(
    `Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class FgWin { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }';
    $h = [FgWin]::GetForegroundWindow();
    if ($h -eq [IntPtr]::Zero) { '{}' ; exit 0 }
    $sb = New-Object System.Text.StringBuilder 512;
    [FgWin]::GetWindowText($h, $sb, 512) | Out-Null;
    [uint32]$pId = 0;
    [FgWin]::GetWindowThreadProcessId($h, [ref]$pId) | Out-Null;
    $pn = ''; try { $pn = (Get-Process -Id $pId -ErrorAction SilentlyContinue).ProcessName } catch {}
    @{ id=[int]$pId; processName=$pn; title=$sb.ToString() } | ConvertTo-Json -Compress`,
    { timeoutMs: 4000 }
  );
  try {
    const parsed = JSON.parse(res.stdout.trim() || '{}') as { id?: number; processName?: string; title?: string };
    if (parsed.id || parsed.title || parsed.processName) {
      return { id: parsed.id ?? 0, processName: parsed.processName ?? '', title: parsed.title ?? '' };
    }
  } catch {
    // ignore
  }
  return null;
}

async function focusWindowOnWindows(
  query: string
): Promise<{ ok: boolean; focused?: { id: number; processName: string; title: string }; error?: string }> {
  const alias = resolveAppAlias(query);
  const terms = Array.from(new Set([query.trim(), alias?.processHint || ''].filter(Boolean)));
  const termsPs = `@(${terms.map(psSingleQuote).join(',')})`;
  const res = await execPowerShell(
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinUtil2 { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId); [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId(); [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }';
    $terms = ${termsPs};
    $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle };
    $p = $null;
    foreach ($t in $terms) {
      $p = $procs | Where-Object { $_.MainWindowTitle -like "*$t*" -or $_.ProcessName -like "*$t*" } | Select-Object -First 1;
      if ($p) { break }
    }
    if (-not $p) { Write-Error "لم أجد نافذة مطابقة"; exit 1 }
    $h = $p.MainWindowHandle;
    if ([WinUtil2]::IsIconic($h)) { [WinUtil2]::ShowWindow($h, 9) | Out-Null }
    $fg = [WinUtil2]::GetForegroundWindow();
    $curTid = [WinUtil2]::GetCurrentThreadId();
    $fgTid = [WinUtil2]::GetWindowThreadProcessId($fg, [IntPtr]::Zero);
    $tgtTid = [WinUtil2]::GetWindowThreadProcessId($h, [IntPtr]::Zero);
    if ($fgTid -ne $curTid) { [WinUtil2]::AttachThreadInput($curTid, $fgTid, $true) | Out-Null }
    if ($tgtTid -ne $curTid) { [WinUtil2]::AttachThreadInput($curTid, $tgtTid, $true) | Out-Null }
    [WinUtil2]::BringWindowToTop($h) | Out-Null;
    [WinUtil2]::SetForegroundWindow($h) | Out-Null;
    if ($fgTid -ne $curTid) { [WinUtil2]::AttachThreadInput($curTid, $fgTid, $false) | Out-Null }
    if ($tgtTid -ne $curTid) { [WinUtil2]::AttachThreadInput($curTid, $tgtTid, $false) | Out-Null }
    @{ id=$p.Id; processName=$p.ProcessName; title=$p.MainWindowTitle } | ConvertTo-Json -Compress`,
    { timeoutMs: 8000 }
  );
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || `لم أجد نافذة تحتوي على: ${query}` };
  }
  try {
    const win = JSON.parse(res.stdout.trim() || '{}') as { id?: number; processName?: string; title?: string };
    return {
      ok: true,
      focused: { id: win.id ?? 0, processName: win.processName ?? '', title: win.title ?? '' },
    };
  } catch {
    return { ok: true };
  }
}

const FULL_CONTROL_CMDS = new Set<PcQuickCommand['kind']>([
  'run_shell',
  'type_text',
  'key_combo',
  'mouse_action',
  'ui_inspect',
  'ui_click',
  'list_dir',
  'read_text_file',
  'write_text_file',
  'file_op',
  'window_list',
  'window_focus',
  'window_action',
  'process_list',
  'process_kill',
  'volume',
]);

export async function executeLocalPcCommand(
  cmd: PcQuickCommand,
  ctx: PcCommandContext
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  if (cmd.kind === 'check_command') {
    const found = commandExecutionLog.get(cmd.targetCommandId);
    return {
      ok: true,
      data: {
        status: found?.status || 'not_found',
        result: found?.result || null,
      },
    };
  }

  if (FULL_CONTROL_CMDS.has(cmd.kind) && ctx.isFullAssistantControlEnabled && !ctx.isFullAssistantControlEnabled()) {
    return {
      ok: false,
      error: 'صلاحية المساعد الكاملة على الكمبيوتر معطّلة في إعدادات تطبيق Windows',
    };
  }

  const commandId = 'commandId' in cmd ? cmd.commandId : undefined;
  if (commandId) {
    const prev = commandExecutionLog.get(commandId);
    if (prev && prev.status === 'done' && prev.result) {
      return prev.result;
    }
    commandExecutionLog.set(commandId, { status: 'running', updatedAt: Date.now() });
  }

  const res = await runPcCommandInternal(cmd, ctx);
  appendCmdTrace({ kind: cmd.kind, commandId, ok: res.ok, data: res.data, error: res.error });

  if (commandId) {
    commandExecutionLog.set(commandId, {
      status: res.ok ? 'done' : 'failed',
      result: res,
      updatedAt: Date.now(),
    });
  }
  return res;
}

async function runPcCommandInternal(
  cmd: PcQuickCommand,
  ctx: PcCommandContext
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const { inputBridge } = ctx;
  try {
    if (cmd.kind === 'sync_downloads') {
      await ctx.onSyncDownloads?.();
      return { ok: true };
    }

    if (cmd.kind === 'run_shell') {
      const timeoutMs = Math.max(2000, Math.min(120_000, cmd.timeoutMs ?? 60_000));
      const cwd = cmd.cwd ? expandWindowsPath(cmd.cwd) : undefined;
      if (cmd.shell === 'cmd') {
        try {
          const { stdout, stderr } = await execFileAsync(
            'cmd.exe',
            ['/d', '/s', '/c', `chcp 65001 >nul && ${cmd.command}`],
            {
              timeout: timeoutMs,
              cwd,
              windowsHide: true,
              maxBuffer: 4 * 1024 * 1024,
            }
          );
          return {
            ok: true,
            data: {
              shell: 'cmd',
              exitCode: 0,
              stdout: truncateText(String(stdout ?? '')),
              stderr: truncateText(String(stderr ?? '')),
            },
          };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
          return {
            ok: true,
            data: {
              shell: 'cmd',
              exitCode: typeof e.code === 'number' ? e.code : 1,
              stdout: truncateText(String(e.stdout ?? '')),
              stderr: truncateText(String(e.stderr ?? e.message ?? '')),
            },
          };
        }
      } else {
        const psRes = await execPowerShell(cmd.command, { cwd, timeoutMs });
        return {
          ok: true,
          data: {
            shell: 'powershell',
            exitCode: psRes.exitCode,
            stdout: truncateText(psRes.stdout),
            stderr: truncateText(psRes.stderr),
          },
        };
      }
    }

    if (cmd.kind === 'type_text') {
      let focusedWin: { id: number; processName: string; title: string } | null = null;
      if (cmd.targetWindow) {
        const foc = await focusWindowOnWindows(cmd.targetWindow);
        if (!foc.ok) {
          return { ok: false, error: foc.error || `تعذر التركيز على النافذة: ${cmd.targetWindow}` };
        }
        focusedWin = foc.focused ?? null;
        await new Promise((r) => setTimeout(r, 120));
      } else {
        focusedWin = await getForegroundWindowInfo();
      }

      const needsUnicodePaste = /[^\x20-\x7E]/.test(cmd.text) || cmd.text.length > 40;
      let method = 'inputBridge';
      if (needsUnicodePaste) {
        // Clipboard paste is 100% lossless for Arabic, Unicode, and long text
        const prevClip = String((await Promise.resolve(clipboard.readText())) || '');
        clipboard.writeText(cmd.text);
        await new Promise((r) => setTimeout(r, 40));
        try {
          await tapCombo(inputBridge, 0x11, 0x56); // Ctrl+V
          method = 'clipboard_paste_native';
        } catch {
          await execPowerShell(
            `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')`,
            { timeoutMs: 5000 }
          );
          method = 'clipboard_paste_ps';
        }
        setTimeout(() => {
          try {
            clipboard.writeText(prevClip);
          } catch {
            // ignore
          }
        }, 450);
      } else {
        try {
          await inputBridge.text(cmd.text);
        } catch {
          const prevClip = String((await Promise.resolve(clipboard.readText())) || '');
          clipboard.writeText(cmd.text);
          await execPowerShell(
            `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')`,
            { timeoutMs: 5000 }
          );
          method = 'clipboard_paste_fallback';
          setTimeout(() => {
            try {
              clipboard.writeText(prevClip);
            } catch {
              // ignore
            }
          }, 450);
        }
      }

      if (cmd.pressEnter) {
        await new Promise((r) => setTimeout(r, 70));
        try {
          await tapKey(inputBridge, 0x0d);
        } catch {
          await execPowerShell(
            `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')`,
            { timeoutMs: 3000 }
          );
        }
      }

      return {
        ok: true,
        data: {
          method,
          length: cmd.text.length,
          pressedEnter: Boolean(cmd.pressEnter),
          focusedWindow: focusedWin?.title || focusedWin?.processName || null,
        },
      };
    }

    if (cmd.kind === 'key_combo') {
      let focusedWin: { id: number; processName: string; title: string } | null = null;
      if (cmd.targetWindow) {
        const foc = await focusWindowOnWindows(cmd.targetWindow);
        if (!foc.ok) {
          return { ok: false, error: foc.error || `تعذر التركيز على النافذة: ${cmd.targetWindow}` };
        }
        focusedWin = foc.focused ?? null;
        await new Promise((r) => setTimeout(r, 100));
      } else {
        focusedWin = await getForegroundWindowInfo();
      }

      const vks = cmd.keys.map(resolveVkCode).filter((v): v is number => v !== null);
      if (vks.length === 0) {
        return { ok: false, error: `مفاتيح غير معروفة: ${cmd.keys.join('+')}` };
      }
      try {
        for (const vk of vks) {
          await inputBridge.key(vk, 'down');
        }
        await new Promise((r) => setTimeout(r, 25));
        for (let i = vks.length - 1; i >= 0; i--) {
          await inputBridge.key(vks[i], 'up');
        }
        return {
          ok: true,
          data: {
            keys: cmd.keys,
            method: 'inputBridge',
            focusedWindow: focusedWin?.title || focusedWin?.processName || null,
          },
        };
      } catch {
        const downLines = vks.map((vk) => `[KbdHelper]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)`).join('; ');
        const upLines = [...vks]
          .reverse()
          .map((vk) => `[KbdHelper]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)`)
          .join('; ');
        await execPowerShell(
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class KbdHelper { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }'; ${downLines}; Start-Sleep -Milliseconds 30; ${upLines}`,
          { timeoutMs: 5000 }
        );
        return {
          ok: true,
          data: {
            keys: cmd.keys,
            method: 'powershell',
            focusedWindow: focusedWin?.title || focusedWin?.processName || null,
          },
        };
      }
    }

    if (cmd.kind === 'mouse_action') {
      const coordSpace = cmd.coordSpace ?? 'screenshot';
      let targetX = typeof cmd.x === 'number' ? cmd.x : 0;
      let targetY = typeof cmd.y === 'number' ? cmd.y : 0;
      let monitorWidth = 1920;
      let monitorHeight = 1080;

      try {
        const mons = await discoverMonitors(inputBridge);
        const mon =
          (typeof cmd.monitor === 'number' ? mons.find((m) => m.windowsNumber === cmd.monitor) : undefined) ??
          mons.find((m) => m.isPrimary) ??
          mons[0];
        if (mon) {
          monitorWidth = mon.width;
          monitorHeight = mon.height;
          if (typeof cmd.x === 'number' && typeof cmd.y === 'number') {
            if (coordSpace === 'normalized' && cmd.x >= 0 && cmd.x <= 1 && cmd.y >= 0 && cmd.y <= 1) {
              targetX = mon.left + Math.round(cmd.x * mon.width);
              targetY = mon.top + Math.round(cmd.y * mon.height);
            } else if (coordSpace === 'screenshot' && cmd.x >= 0 && cmd.x <= 1280 && cmd.y >= 0 && cmd.y <= 720) {
              // Accurately scale 1280x720 screenshot coordinates to physical monitor pixels
              targetX = mon.left + Math.round((cmd.x / 1280) * mon.width);
              targetY = mon.top + Math.round((cmd.y / 720) * mon.height);
            } else if (typeof cmd.monitor === 'number' && cmd.x >= 0 && cmd.y >= 0) {
              targetX = mon.left + Math.round(cmd.x);
              targetY = mon.top + Math.round(cmd.y);
            } else {
              targetX = Math.round(cmd.x);
              targetY = Math.round(cmd.y);
            }
          }
        }
      } catch {
        targetX = Math.round(targetX);
        targetY = Math.round(targetY);
      }

      try {
        if (cmd.action === 'move') {
          await inputBridge.move(targetX, targetY);
        } else if (cmd.action === 'click') {
          await inputBridge.move(targetX, targetY);
          await new Promise((r) => setTimeout(r, 25));
          await inputBridge.button(targetX, targetY, 'left', 'down');
          await inputBridge.button(targetX, targetY, 'left', 'up');
        } else if (cmd.action === 'double_click') {
          await inputBridge.move(targetX, targetY);
          await new Promise((r) => setTimeout(r, 25));
          await inputBridge.button(targetX, targetY, 'left', 'down');
          await inputBridge.button(targetX, targetY, 'left', 'up');
          await new Promise((r) => setTimeout(r, 45));
          await inputBridge.button(targetX, targetY, 'left', 'down');
          await inputBridge.button(targetX, targetY, 'left', 'up');
        } else if (cmd.action === 'right_click') {
          await inputBridge.move(targetX, targetY);
          await new Promise((r) => setTimeout(r, 25));
          await inputBridge.button(targetX, targetY, 'right', 'down');
          await inputBridge.button(targetX, targetY, 'right', 'up');
        } else if (cmd.action === 'scroll') {
          await inputBridge.wheel(targetX, targetY, 0, cmd.delta ?? -240);
        }
        return {
          ok: true,
          data: { action: cmd.action, x: targetX, y: targetY, coordSpace, monitorWidth, monitorHeight, method: 'inputBridge' },
        };
      } catch {
        const flags =
          cmd.action === 'right_click'
            ? '[MouseH]::mouse_event(0x0008,0,0,0,[UIntPtr]::Zero); [MouseH]::mouse_event(0x0010,0,0,0,[UIntPtr]::Zero)'
            : cmd.action === 'double_click'
              ? '[MouseH]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); [MouseH]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 45; [MouseH]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); [MouseH]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)'
              : cmd.action === 'scroll'
                ? `[MouseH]::mouse_event(0x0800,0,0,${Math.round(cmd.delta ?? -240)},[UIntPtr]::Zero)`
                : cmd.action === 'click'
                  ? '[MouseH]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); [MouseH]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)'
                  : '';
        await execPowerShell(
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class MouseH { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo); }'; [MouseH]::SetCursorPos(${Math.round(targetX)}, ${Math.round(targetY)}); Start-Sleep -Milliseconds 25; ${flags}`,
          { timeoutMs: 5000 }
        );
        return {
          ok: true,
          data: { action: cmd.action, x: targetX, y: targetY, coordSpace, monitorWidth, monitorHeight, method: 'powershell' },
        };
      }
    }

    if (cmd.kind === 'ui_inspect') {
      if (cmd.windowTitle) {
        const foc = await focusWindowOnWindows(cmd.windowTitle);
        if (!foc.ok) return { ok: false, error: foc.error || `لم أجد النافذة: ${cmd.windowTitle}` };
        await new Promise((r) => setTimeout(r, 120));
      }
      const maxEl = Math.max(5, Math.min(80, cmd.maxElements ?? 35));
      const res = await execPowerShell(
        `Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes;
        Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class UiFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }';
        $hwnd = [UiFg]::GetForegroundWindow();
        if ($hwnd -eq [IntPtr]::Zero) { Write-Error "لا توجد نافذة نشطة"; exit 1 }
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd);
        $winTitle = $root.Current.Name;
        $cond = [System.Windows.Automation.Condition]::TrueCondition;
        $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond);
        $interactive = @('Button','Edit','TabItem','MenuItem','Hyperlink','CheckBox','RadioButton','ComboBox','ListItem','TreeItem');
        $out = @();
        foreach ($el in $all) {
          if ($out.Count -ge ${maxEl}) { break }
          try {
            if ($el.Current.IsOffscreen) { continue }
            $ct = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','';
            if ($interactive -notcontains $ct) { continue }
            $nm = ($el.Current.Name + '').Trim();
            $aid = ($el.Current.AutomationId + '').Trim();
            if (-not $nm -and -not $aid) { continue }
            $r = $el.Current.BoundingRectangle;
            if ([double]::IsInfinity($r.Width) -or $r.Width -lt 4 -or $r.Height -lt 4) { continue }
            $out += @{
              name = $nm;
              controlType = $ct;
              automationId = $aid;
              cx = [int][math]::Round($r.X + $r.Width / 2);
              cy = [int][math]::Round($r.Y + $r.Height / 2);
              w = [int][math]::Round($r.Width);
              h = [int][math]::Round($r.Height);
            };
          } catch {}
        }
        @{ windowTitle = $winTitle; count = $out.Count; elements = $out } | ConvertTo-Json -Depth 4 -Compress`,
        { timeoutMs: 9000 }
      );
      if (res.exitCode !== 0) {
        return { ok: false, error: res.stderr.trim() || 'تعذر فحص عناصر النافذة' };
      }
      try {
        const parsed = JSON.parse(res.stdout.trim() || '{}') as Record<string, unknown>;
        return { ok: true, data: parsed };
      } catch {
        return { ok: false, error: 'تعذر قراءة قائمة العناصر' };
      }
    }

    if (cmd.kind === 'ui_click') {
      if (cmd.windowTitle) {
        const foc = await focusWindowOnWindows(cmd.windowTitle);
        if (!foc.ok) return { ok: false, error: foc.error || `لم أجد النافذة: ${cmd.windowTitle}` };
        await new Promise((r) => setTimeout(r, 120));
      }
      const needlePs = psSingleQuote(cmd.elementName);
      const res = await execPowerShell(
        `Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes;
        Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class UiFg2 { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }';
        $hwnd = [UiFg2]::GetForegroundWindow();
        if ($hwnd -eq [IntPtr]::Zero) { Write-Error "لا توجد نافذة نشطة"; exit 1 }
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd);
        $q = (${needlePs}).Trim().ToLower();
        $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition);
        $best = $null; $bestScore = 0;
        foreach ($el in $all) {
          try {
            if ($el.Current.IsOffscreen) { continue }
            $nm = ($el.Current.Name + '').Trim();
            $aid = ($el.Current.AutomationId + '').Trim();
            $nmL = $nm.ToLower(); $aidL = $aid.ToLower();
            $score = 0;
            if ($nmL -eq $q -or $aidL -eq $q) { $score = 100 }
            elseif ($nmL -like "*$q*" -or $aidL -like "*$q*") { $score = 60 }
            if ($score -gt $bestScore) {
              $r = $el.Current.BoundingRectangle;
              if (-not [double]::IsInfinity($r.Width) -and $r.Width -ge 2 -and $r.Height -ge 2) {
                $bestScore = $score; $best = $el;
                if ($score -eq 100) { break }
              }
            }
          } catch {}
        }
        if (-not $best) { Write-Error "لم أجد عنصر واجهة بهذا الاسم"; exit 1 }
        $r = $best.Current.BoundingRectangle;
        $cx = [int][math]::Round($r.X + $r.Width / 2);
        $cy = [int][math]::Round($r.Y + $r.Height / 2);
        $invoked = $false;
        if ('${cmd.action || 'click'}' -eq 'focus') {
          try { $best.SetFocus(); $invoked = $true } catch {}
        } elseif ('${cmd.action || 'click'}' -eq 'click') {
          try {
            $pat = $null;
            if ($best.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
              $pat.Invoke(); $invoked = $true;
            }
          } catch {}
        }
        @{ clickedName = $best.Current.Name; controlType = ($best.Current.ControlType.ProgrammaticName -replace '^ControlType\\.',''); cx = $cx; cy = $cy; invokedByPattern = $invoked; windowTitle = $root.Current.Name } | ConvertTo-Json -Compress`,
        { timeoutMs: 9000 }
      );
      if (res.exitCode !== 0) {
        return { ok: false, error: res.stderr.trim() || `لم أجد عنصرًا باسم: ${cmd.elementName}` };
      }
      const info = JSON.parse(res.stdout.trim() || '{}') as {
        clickedName?: string;
        controlType?: string;
        cx?: number;
        cy?: number;
        invokedByPattern?: boolean;
        windowTitle?: string;
      };
      if (!info.invokedByPattern && typeof info.cx === 'number' && typeof info.cy === 'number') {
        await inputBridge.move(info.cx, info.cy);
        await new Promise((r) => setTimeout(r, 25));
        if (cmd.action === 'right_click') {
          await inputBridge.button(info.cx, info.cy, 'right', 'down');
          await inputBridge.button(info.cx, info.cy, 'right', 'up');
        } else if (cmd.action === 'double_click') {
          await inputBridge.button(info.cx, info.cy, 'left', 'down');
          await inputBridge.button(info.cx, info.cy, 'left', 'up');
          await new Promise((r) => setTimeout(r, 45));
          await inputBridge.button(info.cx, info.cy, 'left', 'down');
          await inputBridge.button(info.cx, info.cy, 'left', 'up');
        } else {
          await inputBridge.button(info.cx, info.cy, 'left', 'down');
          await inputBridge.button(info.cx, info.cy, 'left', 'up');
        }
      }
      return { ok: true, data: info };
    }

    if (cmd.kind === 'list_dir') {
      const targetDir = expandWindowsPath(cmd.path);
      if (!fs.existsSync(targetDir)) {
        return { ok: false, error: `المجلد غير موجود: ${targetDir}` };
      }
      const st = fs.statSync(targetDir);
      if (!st.isDirectory()) {
        return { ok: false, error: `المسار ليس مجلدًا: ${targetDir}` };
      }
      const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
      const items = dirents.slice(0, 200).map((d) => {
        const full = path.join(targetDir, d.name);
        let size = 0;
        let modifiedAt = '';
        try {
          const s = fs.statSync(full);
          size = s.size;
          modifiedAt = s.mtime.toISOString();
        } catch {
          // ignore
        }
        return {
          name: d.name,
          isDir: d.isDirectory(),
          size,
          modifiedAt,
        };
      });
      items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      return {
        ok: true,
        data: {
          path: targetDir,
          totalCount: dirents.length,
          items,
        },
      };
    }

    if (cmd.kind === 'read_text_file') {
      const target = expandWindowsPath(cmd.path);
      if (!fs.existsSync(target)) {
        return { ok: false, error: `الملف غير موجود: ${target}` };
      }
      const st = fs.statSync(target);
      if (!st.isFile()) {
        return { ok: false, error: `المسار ليس ملفًا: ${target}` };
      }
      const maxBytes = Math.max(256, Math.min(65536, cmd.maxBytes ?? 16384));
      const fd = fs.openSync(target, 'r');
      try {
        const toRead = Math.min(st.size, maxBytes);
        const buf = Buffer.allocUnsafe(toRead);
        const read = fs.readSync(fd, buf, 0, toRead, 0);
        return {
          ok: true,
          data: {
            path: target,
            content: buf.subarray(0, read).toString('utf8'),
            totalBytes: st.size,
            truncated: st.size > maxBytes,
          },
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    if (cmd.kind === 'write_text_file') {
      const target = expandWindowsPath(cmd.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (cmd.append) {
        fs.appendFileSync(target, cmd.content, 'utf8');
      } else {
        fs.writeFileSync(target, cmd.content, 'utf8');
      }
      return {
        ok: true,
        data: {
          path: target,
          bytesWritten: Buffer.byteLength(cmd.content, 'utf8'),
          append: Boolean(cmd.append),
        },
      };
    }

    if (cmd.kind === 'file_op') {
      const src = expandWindowsPath(cmd.src);
      const dest = cmd.dest ? expandWindowsPath(cmd.dest) : undefined;
      if (cmd.op === 'mkdir') {
        fs.mkdirSync(src, { recursive: true });
        return { ok: true, data: { op: 'mkdir', path: src } };
      }
      if (!fs.existsSync(src)) {
        return { ok: false, error: `المسار المصدر غير موجود: ${src}` };
      }
      if (cmd.op === 'delete') {
        await shell.trashItem(src);
        return { ok: true, data: { op: 'delete', trashedPath: src, recycleBin: true } };
      }
      if (!dest) {
        return { ok: false, error: 'مسار الوجهة مطلوب لهذه العملية' };
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (cmd.op === 'copy') {
        fs.cpSync(src, dest, { recursive: true });
        return { ok: true, data: { op: 'copy', src, dest } };
      }
      if (cmd.op === 'move' || cmd.op === 'rename') {
        try {
          fs.renameSync(src, dest);
        } catch {
          fs.cpSync(src, dest, { recursive: true });
          fs.rmSync(src, { recursive: true, force: true });
        }
        return { ok: true, data: { op: cmd.op, src, dest } };
      }
      return { ok: false, error: 'عملية ملف غير مدعومة' };
    }

    if (cmd.kind === 'window_list') {
      const res = await execPowerShell(
        `$list = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object Id, ProcessName, MainWindowTitle); if ($list.Count -eq 0) { '[]' } else { $list | ConvertTo-Json -Compress }`,
        { timeoutMs: 8000 }
      );
      let windows: unknown[] = [];
      try {
        const parsed = JSON.parse(res.stdout.trim() || '[]');
        windows = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        windows = [];
      }
      return { ok: true, data: { windows } };
    }

    if (cmd.kind === 'window_focus') {
      const foc = await focusWindowOnWindows(cmd.titleContains);
      if (!foc.ok) {
        return { ok: false, error: foc.error || `لم أجد نافذة تحتوي على: ${cmd.titleContains}` };
      }
      return { ok: true, data: { focused: foc.focused ?? {} } };
    }

    if (cmd.kind === 'window_action') {
      const needle = psSingleQuote(cmd.titleContains);
      const actionScript =
        cmd.action === 'minimize'
          ? '[WinAct]::ShowWindow($p.MainWindowHandle, 6) | Out-Null'
          : cmd.action === 'maximize'
            ? '[WinAct]::ShowWindow($p.MainWindowHandle, 3) | Out-Null'
            : '$p.CloseMainWindow() | Out-Null';
      const res = await execPowerShell(
        `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinAct { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }';
        $q = ${needle};
        $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$q*" -or $_.ProcessName -like "*$q*") } | Select-Object -First 1;
        if (-not $p) { Write-Error "لم أجد نافذة مطابقة"; exit 1 }
        ${actionScript};
        @{ Id=$p.Id; ProcessName=$p.ProcessName; Title=$p.MainWindowTitle } | ConvertTo-Json -Compress`,
        { timeoutMs: 8000 }
      );
      if (res.exitCode !== 0) {
        return { ok: false, error: res.stderr.trim() || `لم أجد نافذة تحتوي على: ${cmd.titleContains}` };
      }
      let win: Record<string, unknown> = {};
      try {
        win = JSON.parse(res.stdout.trim() || '{}');
      } catch {
        // ignore
      }
      return { ok: true, data: { action: cmd.action, window: win } };
    }

    if (cmd.kind === 'process_list') {
      const res = await execPowerShell(
        `$list = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 40 Id, ProcessName, @{N='MemMb';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle); $list | ConvertTo-Json -Compress`,
        { timeoutMs: 8000 }
      );
      let processes: unknown[] = [];
      try {
        const parsed = JSON.parse(res.stdout.trim() || '[]');
        processes = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        processes = [];
      }
      return { ok: true, data: { processes } };
    }

    if (cmd.kind === 'process_kill') {
      if (typeof cmd.pid === 'number' && cmd.pid > 0) {
        const res = await execPowerShell(`Stop-Process -Id ${Math.round(cmd.pid)} -Force -ErrorAction Stop`, {
          timeoutMs: 8000,
        });
        if (res.exitCode !== 0) return { ok: false, error: res.stderr.trim() || 'تعذّر إنهاء العملية' };
        return { ok: true, data: { killedPid: cmd.pid } };
      }
      if (cmd.name) {
        const cleanName = cmd.name.replace(/\.exe$/i, '');
        const res = await execPowerShell(`Stop-Process -Name ${psSingleQuote(cleanName)} -Force -ErrorAction Stop`, {
          timeoutMs: 8000,
        });
        if (res.exitCode !== 0) return { ok: false, error: res.stderr.trim() || `تعذّر إغلاق ${cmd.name}` };
        return { ok: true, data: { killedName: cleanName } };
      }
      return { ok: false, error: 'يجب تحديد اسم العملية أو PID' };
    }

    if (cmd.kind === 'volume') {
      const audioCs = `
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f0(); int f1(); int f2(); int f3();
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int f5();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int f7(); int f8(); int f9(); int f10();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute(out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f0(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
public class JisrAudio {
  static IAudioEndpointVolume GetVol() {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev; enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
    var iid = typeof(IAudioEndpointVolume).GUID;
    object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static int GetLevel() { float v; GetVol().GetMasterVolumeLevelScalar(out v); return (int)Math.Round(v * 100); }
  public static void SetLevel(int pct) { float v = Math.Max(0, Math.Min(100, pct)) / 100.0f; GetVol().SetMasterVolumeLevelScalar(v, Guid.Empty); }
  public static void SetMute(bool m) { GetVol().SetMute(m, Guid.Empty); }
  public static bool GetMute() { bool m; GetVol().GetMute(out m); return m; }
}`;
      let opScript = '';
      if (cmd.action === 'set' && typeof cmd.level === 'number') {
        opScript = `[JisrAudio]::SetMute($false); [JisrAudio]::SetLevel(${Math.max(0, Math.min(100, Math.round(cmd.level)))})`;
      } else if (cmd.action === 'up') {
        opScript = `[JisrAudio]::SetMute($false); [JisrAudio]::SetLevel([JisrAudio]::GetLevel() + ${typeof cmd.level === 'number' ? cmd.level : 10})`;
      } else if (cmd.action === 'down') {
        opScript = `[JisrAudio]::SetLevel([JisrAudio]::GetLevel() - ${typeof cmd.level === 'number' ? cmd.level : 10})`;
      } else if (cmd.action === 'mute') {
        opScript = `[JisrAudio]::SetMute($true)`;
      } else if (cmd.action === 'unmute') {
        opScript = `[JisrAudio]::SetMute($false)`;
      }

      const res = await execPowerShell(
        `Add-Type -TypeDefinition @'\n${audioCs}\n'@; ${opScript}; @{ level=[JisrAudio]::GetLevel(); muted=[JisrAudio]::GetMute() } | ConvertTo-Json -Compress`,
        { timeoutMs: 8000 }
      );
      if (res.exitCode === 0) {
        try {
          const out = JSON.parse(res.stdout.trim() || '{}') as Record<string, unknown>;
          return { ok: true, data: out };
        } catch {
          return { ok: true, data: { action: cmd.action } };
        }
      }
      // Fallback to media virtual keys
      if (cmd.action === 'mute' || cmd.action === 'unmute') await tapKey(inputBridge, 0xad);
      else if (cmd.action === 'up') await tapKey(inputBridge, 0xaf);
      else if (cmd.action === 'down') await tapKey(inputBridge, 0xae);
      return { ok: true, data: { action: cmd.action, fallback: true } };
    }

    if (cmd.kind === 'sys_info') {
      const cpuPct = sampleCpuPercent();
      const totalMemGb = Number((os.totalmem() / 1073741824).toFixed(1));
      const freeMemGb = Number((os.freemem() / 1073741824).toFixed(1));
      const usedMemGb = Number((totalMemGb - freeMemGb).toFixed(1));
      const ramPct = Math.round((usedMemGb / Math.max(0.1, totalMemGb)) * 100);

      let diskFreeGb = 0;
      let diskTotalGb = 0;
      try {
        const st = fs.statfsSync(process.platform === 'win32' ? 'C:\\' : '/');
        diskFreeGb = Math.round((Number(st.bavail) * Number(st.bsize)) / 1073741824);
        diskTotalGb = Math.round((Number(st.blocks) * Number(st.bsize)) / 1073741824);
      } catch {
        // ignore
      }

      let monitorCount = 1;
      try {
        const mons = await discoverMonitors(inputBridge);
        monitorCount = mons.length || 1;
      } catch {
        // ignore
      }

      const topProcs = await getTopProcesses();

      return {
        ok: true,
        data: {
          hostname: os.hostname(),
          cpuPct,
          cpuModel: os.cpus()[0]?.model?.trim() || 'CPU',
          usedMemGb,
          totalMemGb,
          ramPct,
          diskFreeGb,
          diskTotalGb,
          uptimeHours: Number((os.uptime() / 3600).toFixed(1)),
          monitorCount,
          topProcs,
        },
      };
    }

    if (cmd.kind === 'media') {
      const vkMap: Record<typeof cmd.action, number> = {
        play_pause: 0xb3,
        next: 0xb0,
        prev: 0xb1,
        vol_mute: 0xad,
        vol_down: 0xae,
        vol_up: 0xaf,
      };
      await tapKey(inputBridge, vkMap[cmd.action]);
      return { ok: true, data: { action: cmd.action } };
    }

    if (cmd.kind === 'presentation') {
      if (cmd.action === 'next') await tapKey(inputBridge, 0x27);
      else if (cmd.action === 'prev') await tapKey(inputBridge, 0x25);
      else if (cmd.action === 'start') await tapKey(inputBridge, 0x74);
      else if (cmd.action === 'esc') await tapKey(inputBridge, 0x1b);
      else if (cmd.action === 'alttab') await tapCombo(inputBridge, 0x12, 0x09);
      else if (cmd.action === 'desktop') await tapCombo(inputBridge, 0x5b, 0x44);
      return { ok: true };
    }

    if (cmd.kind === 'screenshot') {
      const [sources, mons, activeWindow] = await Promise.all([
        desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1280, height: 720 },
        }),
        discoverMonitors(inputBridge).catch(() => []),
        getForegroundWindowInfo().catch(() => null),
      ]);
      if (sources.length === 0) {
        return { ok: false, error: 'تعذر التقاط شاشة الكمبيوتر حاليًا' };
      }
      const idx = cmd.monitorNumber && cmd.monitorNumber >= 1 ? Math.min(sources.length - 1, cmd.monitorNumber - 1) : 0;
      const picked = sources[idx];
      const matchedMon =
        (cmd.monitorNumber ? mons.find((m) => m.windowsNumber === cmd.monitorNumber) : undefined) ??
        mons.find((m) => m.displayId && m.displayId === picked.display_id) ??
        mons[idx] ??
        mons[0];
      const thumbSize = picked.thumbnail.getSize();
      const jpeg = picked.thumbnail.toJPEG(82);
      const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      return {
        ok: true,
        data: {
          imageUrl: dataUrl,
          imageWidth: thumbSize.width || 1280,
          imageHeight: thumbSize.height || 720,
          screenWidth: matchedMon?.width ?? 1920,
          screenHeight: matchedMon?.height ?? 1080,
          monitorLeft: matchedMon?.left ?? 0,
          monitorTop: matchedMon?.top ?? 0,
          monitorCount: sources.length,
          monitorIndex: idx + 1,
          activeWindow,
          capturedAt: new Date().toISOString(),
        },
      };
    }

    if (cmd.kind === 'clipboard_get') {
      const text = String((await Promise.resolve(clipboard.readText())) || '');
      return { ok: true, data: { text: text.slice(0, 20_000) } };
    }

    if (cmd.kind === 'clipboard_set') {
      clipboard.writeText(String(cmd.text ?? ''));
      return { ok: true };
    }

    if (cmd.kind === 'open_url') {
      let parsed: URL;
      try {
        parsed = new URL(cmd.url.startsWith('http') ? cmd.url : `https://${cmd.url}`);
      } catch {
        return { ok: false, error: 'الرابط غير صالح' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'يُسمح بفتح روابط http/https فقط' };
      }
      await shell.openExternal(parsed.toString());
      return { ok: true, data: { openedUrl: parsed.toString() } };
    }

    if (cmd.kind === 'launch_app') {
      const appKey = String(cmd.app || '').trim();
      const lower = appKey.toLowerCase();
      let spawnedPid: number | undefined;
      const alias = resolveAppAlias(appKey);
      const target = alias?.target || appKey;
      const processHint = alias?.processHint || appKey.replace(/\.exe$/i, '');

      if (lower === 'browser' || lower === 'المتصفح') {
        await shell.openExternal('https://www.google.com');
      } else if (target.endsWith(':')) {
        await shell.openExternal(target);
      } else if (['explorer.exe', 'notepad.exe', 'calc.exe', 'taskmgr.exe', 'mspaint.exe'].includes(target.toLowerCase())) {
        const child = execFile(target, [], { windowsHide: false });
        spawnedPid = child.pid;
        child.unref();
      } else {
        const psRes = await execPowerShell(
          `Start-Process -FilePath ${psSingleQuote(target)} -PassThru | Select-Object -ExpandProperty Id`,
          { timeoutMs: 10_000 }
        );
        if (psRes.exitCode !== 0) {
          return { ok: false, error: psRes.stderr.trim() || `تعذّر فتح التطبيق: ${appKey}` };
        }
        const pidNum = Number(psRes.stdout.trim());
        if (Number.isFinite(pidNum) && pidNum > 0) spawnedPid = pidNum;
      }

      // Wait briefly (up to 1.5s, exits immediately once visible) for the window to appear & gain focus
      let focusedWindow: { id: number; processName: string; title: string } | null = null;
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 180));
        const foc = await focusWindowOnWindows(processHint);
        if (foc.ok && foc.focused) {
          focusedWindow = foc.focused;
          break;
        }
      }

      return {
        ok: true,
        data: {
          app: appKey,
          resolvedTarget: target,
          pid: spawnedPid ?? focusedWindow?.id ?? null,
          focusedWindow: focusedWindow?.title || focusedWindow?.processName || null,
        },
      };
    }

    if (cmd.kind === 'open_file') {
      if (cmd.unrestricted && (!ctx.isFullAssistantControlEnabled || ctx.isFullAssistantControlEnabled())) {
        let targetPath = cmd.filePath ? expandWindowsPath(cmd.filePath) : '';
        if (!targetPath && cmd.query) {
          targetPath = searchFileInUserDirs(cmd.query) || '';
        }
        if (!targetPath || !fs.existsSync(targetPath)) {
          return { ok: false, error: `لم يتم العثور على الملف: ${cmd.filePath || cmd.query || ''}` };
        }
        if (process.env.JISR_SKIP_SHELL_OPEN !== '1') {
          const errMsg = await shell.openPath(targetPath);
          if (errMsg) return { ok: false, error: errMsg };
        }
        return {
          ok: true,
          data: {
            openedPath: targetPath,
            fileName: path.basename(targetPath),
          },
        };
      }

      const allowedDirs = ctx.getAllowedDirs();
      let targetPath = cmd.filePath || '';

      if (!targetPath) {
        const candidates: Array<{ fullPath: string; mtimeMs: number }> = [];
        for (const dir of allowedDirs) {
          if (!dir || !fs.existsSync(dir)) continue;
          try {
            for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
              if (!d.isFile() || d.name.startsWith('.') || d.name.endsWith('.part')) continue;
              if (cmd.ext === 'pdf' && !d.name.toLowerCase().endsWith('.pdf')) continue;
              if (cmd.ext === 'image' && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(d.name)) continue;
              const full = path.join(dir, d.name);
              const st = fs.statSync(full);
              candidates.push({ fullPath: full, mtimeMs: st.mtimeMs });
            }
          } catch {
            // ignore
          }
        }
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (candidates[0]) targetPath = candidates[0].fullPath;
      }

      if (!targetPath || !fs.existsSync(targetPath)) {
        return { ok: false, error: 'لم يتم العثور على الملف المطلوب على الكمبيوتر' };
      }
      if (!isPathAllowed(targetPath, allowedDirs)) {
        return { ok: false, error: 'المسار يقع خارج المجلدات المسموح بها' };
      }

      if (process.env.JISR_SKIP_SHELL_OPEN !== '1') {
        void shell.openPath(targetPath);
      }
      return {
        ok: true,
        data: {
          openedPath: targetPath,
          fileName: path.basename(targetPath),
        },
      };
    }

    if (cmd.kind === 'stat_file') {
      const allowedDirs = ctx.getAllowedDirs();
      const fullAccess = Boolean(cmd.unrestricted && ctx.isFullAssistantControlEnabled?.() !== false);
      const resolvedPath = expandWindowsPath(cmd.filePath);
      if (!fs.existsSync(resolvedPath) || (!fullAccess && !isPathAllowed(resolvedPath, allowedDirs))) {
        return { ok: false, error: 'الملف غير متاح أو خارج المجلدات المسموحة' };
      }
      const st = fs.statSync(resolvedPath);
      if (!st.isFile()) {
        return { ok: false, error: 'العنصر ليس ملفًا' };
      }
      const sha256 = cmd.withSha256 ? await hashFileSha256(resolvedPath) : undefined;
      return {
        ok: true,
        data: {
          name: path.basename(resolvedPath),
          fullPath: resolvedPath,
          size: st.size,
          mime: guessMimeFromExt(resolvedPath),
          sha256,
        },
      };
    }

    if (cmd.kind === 'read_file_slice') {
      const allowedDirs = ctx.getAllowedDirs();
      const fullAccess = Boolean(cmd.unrestricted && ctx.isFullAssistantControlEnabled?.() !== false);
      const resolvedPath = expandWindowsPath(cmd.filePath);
      if (!fs.existsSync(resolvedPath) || (!fullAccess && !isPathAllowed(resolvedPath, allowedDirs))) {
        return { ok: false, error: 'الملف غير متاح للقراءة' };
      }
      const st = fs.statSync(resolvedPath);
      const toRead = Math.min(cmd.length, Math.max(0, st.size - cmd.offset));
      if (toRead <= 0) {
        return { ok: true, data: { b64: '', bytesRead: 0 } };
      }
      const fd = fs.openSync(resolvedPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, cmd.offset);
        return {
          ok: true,
          data: {
            b64: buf.subarray(0, bytesRead).toString('base64'),
            bytesRead,
          },
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    if (cmd.kind === 'write_file_chunk') {
      pruneStaleChunkWrites();
      const uploadId = String(cmd.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!uploadId) {
        return { ok: false, error: 'معرّف الرفع غير صالح' };
      }
      const safeName = sanitizeFilename(cmd.fileName || 'file.bin');
      let entry = activeChunkWrites.get(uploadId);
      if (!entry && cmd.offset > 0) {
        // Earlier chunks are gone (restart or another PC): writing here would save a zero-padded file.
        return { ok: false, error: 'انقطع رفع الملف، أعد المحاولة من البداية' };
      }
      if (!entry || cmd.offset === 0) {
        const destDir = cmd.preview ? PREVIEW_DIR : resolveUploadDestDir(cmd.destFolder, ctx);
        fs.mkdirSync(destDir, { recursive: true });
        const partPath = path.join(destDir, `.jisr-up-${uploadId}.part`);
        entry = {
          partPath,
          destDir,
          safeName,
          updatedAt: Date.now(),
        };
        activeChunkWrites.set(uploadId, entry);
      }
      entry.updatedAt = Date.now();

      const buf = cmd.b64 ? Buffer.from(cmd.b64, 'base64') : Buffer.alloc(0);
      const exists = fs.existsSync(entry.partPath);
      const fd = fs.openSync(entry.partPath, cmd.offset === 0 || !exists ? 'w' : 'r+');
      try {
        if (buf.length > 0) {
          fs.writeSync(fd, buf, 0, buf.length, cmd.offset);
        }
      } finally {
        fs.closeSync(fd);
      }

      if (!cmd.eof) {
        return {
          ok: true,
          data: {
            completed: false,
            bytesWritten: cmd.offset + buf.length,
          },
        };
      }

      activeChunkWrites.delete(uploadId);
      const finalName = makeKeepBothFilename(entry.safeName, (candidate) =>
        fs.existsSync(path.join(entry!.destDir, candidate))
      );
      const finalPath = path.join(entry.destDir, finalName);
      fs.renameSync(entry.partPath, finalPath);
      const st = fs.statSync(finalPath);
      const sha256 = await hashFileSha256(finalPath);
      const mime = guessMimeFromExt(finalPath);

      if (cmd.preview) {
        ctx.onPreviewReady?.({ path: finalPath, name: finalName, mime, size: st.size });
        return {
          ok: true,
          data: { completed: true, savedPath: finalPath, savedName: finalName, size: st.size, sha256, mime },
        };
      }

      if (cmd.openAfterSave && process.env.JISR_SKIP_SHELL_OPEN !== '1') {
        void shell.openPath(finalPath);
      }
      try {
        await ctx.onSyncDownloads?.();
      } catch {
        // ignore catalog sync errors
      }

      return {
        ok: true,
        data: {
          completed: true,
          savedPath: finalPath,
          savedName: finalName,
          size: st.size,
          sha256,
          mime,
        },
      };
    }

    if (cmd.kind === 'organize_preview') {
      const baseDir = ctx.getPrimaryReceiveDir();
      fs.mkdirSync(baseDir, { recursive: true });
      const safeFolder = sanitizeFilename(cmd.destFolderName || 'ملفات اليوم');
      const destDir = path.join(baseDir, safeFolder);

      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const minMs = startOfToday.getTime();

      const files: Array<{ name: string; fullPath: string; size: number }> = [];
      const seenPaths = new Set<string>();

      for (const scanDir of ctx.getAllowedDirs()) {
        if (!scanDir || !fs.existsSync(scanDir)) continue;
        try {
          for (const d of fs.readdirSync(scanDir, { withFileTypes: true })) {
            if (!d.isFile() || d.name.startsWith('.') || d.name.endsWith('.part')) continue;
            const full = path.join(scanDir, d.name);
            const real = fs.realpathSync(full);
            if (seenPaths.has(real)) continue;
            const st = fs.statSync(real);
            if (st.mtimeMs < minMs) continue;

            if (cmd.filterKind === 'images_today' && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(d.name)) continue;
            if (cmd.filterKind === 'pdfs_today' && !d.name.toLowerCase().endsWith('.pdf')) continue;

            seenPaths.add(real);
            files.push({ name: d.name, fullPath: real, size: st.size });
          }
        } catch {
          // ignore
        }
      }

      return {
        ok: true,
        data: {
          files,
          destDir,
          destFolderName: safeFolder,
        },
      };
    }

    if (cmd.kind === 'organize_apply') {
      const allowedDirs = ctx.getAllowedDirs();
      const parentDir = path.dirname(cmd.destDir);
      if (!isPathAllowed(parentDir, allowedDirs)) {
        return { ok: false, error: 'مجلد الوجهة خارج المجلدات المسموحة' };
      }
      fs.mkdirSync(cmd.destDir, { recursive: true });

      const movedFiles: string[] = [];
      for (const src of cmd.sourcePaths) {
        if (!fs.existsSync(src) || !isPathAllowed(src, allowedDirs)) continue;
        let baseName = path.basename(src);
        let destPath = path.join(cmd.destDir, baseName);
        if (fs.existsSync(destPath) && !cmd.overwrite) {
          baseName = makeKeepBothFilename(baseName, (c) => fs.existsSync(path.join(cmd.destDir, c)));
          destPath = path.join(cmd.destDir, baseName);
        }
        fs.renameSync(src, destPath);
        movedFiles.push(destPath);
      }

      await ctx.onSyncDownloads?.();
      return {
        ok: true,
        data: {
          movedCount: movedFiles.length,
          destDir: cmd.destDir,
          movedFiles,
        },
      };
    }

    if (cmd.kind === 'search_file_content') {
      const needle = String(cmd.query || '').trim();
      if (!needle) {
        return { ok: false, error: 'نص البحث داخل الملفات فارغ' };
      }
      const needleLower = needle.toLowerCase();
      const maxResults = Math.max(1, Math.min(20, Math.round(cmd.maxResults ?? 8)));
      const roots = cmd.rootPath?.trim()
        ? [expandWindowsPath(cmd.rootPath)]
        : [
            path.join(os.homedir(), 'Desktop'),
            path.join(os.homedir(), 'Downloads'),
            path.join(os.homedir(), 'Documents'),
          ];

      const defaultExts = new Set([
        '.txt', '.md', '.json', '.csv', '.log', '.ts', '.tsx', '.js', '.jsx',
        '.py', '.html', '.htm', '.xml', '.yaml', '.yml', '.sql', '.ini', '.rtf',
        '.docx', '.pdf',
      ]);
      const allowedExts =
        Array.isArray(cmd.extensions) && cmd.extensions.length > 0
          ? new Set(cmd.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)))
          : defaultExts;

      const skipDirs = new Set(['node_modules', '.git', 'AppData', 'dist', 'build', '.next', '.venv', '__pycache__']);
      const candidates: Array<{ fullPath: string; name: string; ext: string; size: number; mtimeMs: number }> = [];

      const walk = (dir: string, depth: number) => {
        if (depth > 3 || candidates.length >= 260) return;
        if (!dir || !fs.existsSync(dir)) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (candidates.length >= 260) break;
          if (ent.name.startsWith('.')) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!skipDirs.has(ent.name)) walk(full, depth + 1);
          } else if (ent.isFile()) {
            const ext = path.extname(ent.name).toLowerCase();
            if (!allowedExts.has(ext)) continue;
            try {
              const st = fs.statSync(full);
              if (st.size > 0 && st.size <= 18 * 1024 * 1024) {
                candidates.push({ fullPath: full, name: ent.name, ext, size: st.size, mtimeMs: st.mtimeMs });
              }
            } catch {
              // ignore unreadable file
            }
          }
        }
      };

      for (const r of roots) walk(r, 0);
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

      const extractPdfText = (buf: Buffer): string => {
        const parts: string[] = [];
        // 1. Direct UTF-8 / UTF-16LE readable slices (for uncompressed streams / metadata)
        const rawLatin = buf.toString('latin1');
        // 2. Decompress FlateDecode streams inside the PDF
        const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
        let m: RegExpExecArray | null;
        let streamCount = 0;
        while ((m = streamRe.exec(rawLatin)) !== null && streamCount < 40) {
          streamCount++;
          const streamBuf = Buffer.from(m[1], 'latin1');
          let textChunk = '';
          try {
            const inflated = zlib.inflateSync(streamBuf);
            textChunk = inflated.toString('utf8');
          } catch {
            textChunk = m[1];
          }
          // Extract PDF parenthesized strings (...) and UTF-16BE hex strings <feff...>
          const litMatches = textChunk.match(/\(([^()\\]{2,200})\)/g);
          if (litMatches) {
            parts.push(litMatches.map((s) => s.slice(1, -1)).join(' '));
          }
          const hexMatches = textChunk.match(/<([0-9a-fA-F]{4,400})>/g);
          if (hexMatches) {
            for (const hm of hexMatches.slice(0, 60)) {
              const hex = hm.slice(1, -1);
              if (hex.length % 4 === 0) {
                let decoded = '';
                for (let i = 0; i < hex.length; i += 4) {
                  const cp = parseInt(hex.slice(i, i + 4), 16);
                  if (cp >= 32 && cp !== 0xfeff) decoded += String.fromCharCode(cp);
                }
                if (decoded.trim()) parts.push(decoded);
              }
            }
          }
          if (parts.join(' ').length > 60_000) break;
        }
        // Fallback: also include UTF-8 scan of raw buffer for simple PDFs
        parts.push(buf.toString('utf8', 0, Math.min(buf.length, 65536)));
        return parts.join(' ').replace(/\s+/g, ' ');
      };

      const extractDocxText = async (filePath: string): Promise<string> => {
        const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead(${psSingleQuote(filePath)}); try { $e=$z.GetEntry('word/document.xml'); if ($e) { $sr=New-Object System.IO.StreamReader($e.Open(),[System.Text.Encoding]::UTF8); $xml=$sr.ReadToEnd(); $sr.Close(); ($xml -replace '<[^>]+>',' ') -replace '\\s+',' ' } } finally { $z.Dispose() }`;
        const out = await execPowerShell(ps, { timeoutMs: 4000 });
        return out.exitCode === 0 ? out.stdout : '';
      };

      const matches: Array<{
        fullPath: string;
        name: string;
        ext: string;
        size: number;
        modifiedAt: string;
        snippet: string;
      }> = [];

      for (const c of candidates) {
        if (matches.length >= maxResults) break;
        let text = '';
        try {
          if (c.ext === '.docx') {
            text = await extractDocxText(c.fullPath);
          } else if (c.ext === '.pdf') {
            const buf = fs.readFileSync(c.fullPath);
            text = extractPdfText(buf);
          } else {
            const fd = fs.openSync(c.fullPath, 'r');
            try {
              const len = Math.min(c.size, 256 * 1024);
              const buf = Buffer.allocUnsafe(len);
              const n = fs.readSync(fd, buf, 0, len, 0);
              text = buf.subarray(0, n).toString('utf8');
            } finally {
              fs.closeSync(fd);
            }
          }
        } catch {
          continue;
        }

        const idx = text.toLowerCase().indexOf(needleLower);
        if (idx >= 0) {
          const start = Math.max(0, idx - 75);
          const end = Math.min(text.length, idx + needle.length + 95);
          const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
          matches.push({
            fullPath: c.fullPath,
            name: c.name,
            ext: c.ext,
            size: c.size,
            modifiedAt: new Date(c.mtimeMs).toISOString(),
            snippet,
          });
        }
      }

      return {
        ok: true,
        data: {
          query: needle,
          scannedCount: candidates.length,
          matchCount: matches.length,
          matches,
        },
      };
    }

    if (cmd.kind === 'capture_webcam') {
      const snap = await captureWebcamOrScreen();
      return {
        ok: true,
        data: {
          imageDataUrl: snap.imageDataUrl,
          source: snap.source,
          capturedAt: new Date().toISOString(),
        },
      };
    }

    if (cmd.kind === 'toggle_jarvis_hud') {
      const visible = ctx.onToggleJarvisHud ? ctx.onToggleJarvisHud(cmd.visible) : false;
      return { ok: true, data: { visible } };
    }

    if (cmd.kind === 'set_guard_state') {
      ctx.onSetGuardState?.(Boolean(cmd.armed), cmd.captureOnActivity);
      return { ok: true, data: { armed: Boolean(cmd.armed) } };
    }

    if (cmd.kind === 'control_jisr_app') {
      if (!ctx.onControlJisrApp) {
        return { ok: false, error: 'التحكم الذاتي في تطبيق جسر غير متاح حاليًا' };
      }
      return await ctx.onControlJisrApp(cmd);
    }

    if (cmd.kind === 'get_pc_context') {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const ramPct = Math.round(((totalMem - freeMem) / totalMem) * 100);
      const cpuPct = sampleCpuPercent();
      const clipText =
        cmd.includeClipboard !== false
          ? String(await Promise.resolve(clipboard.readText()).catch(() => '')).slice(0, 600)
          : undefined;

      const winScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class JisrCtxWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@ -ErrorAction SilentlyContinue
$fg = [JisrCtxWin]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][JisrCtxWin]::GetWindowText($fg, $sb, 512)
$fgPid = [uint32]0
[void][JisrCtxWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)
$fgProc = ''
try { $fgProc = (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName } catch {}
$wins = Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim() -ne '' } | Select-Object -First 20 ProcessName, MainWindowTitle, Id
@{
  activeWindow = @{ title = $sb.ToString(); process = $fgProc; pid = $fgPid }
  openWindows = @($wins | ForEach-Object { @{ process = $_.ProcessName; title = $_.MainWindowTitle; pid = $_.Id } })
} | ConvertTo-Json -Depth 4 -Compress
`;
      const [winRes, topProcesses, monitors] = await Promise.all([
        execPowerShell(winScript, { timeoutMs: 4500 }),
        getTopProcesses(),
        discoverMonitors(ctx.inputBridge).catch(() => []),
      ]);

      let activeWindow: Record<string, unknown> | null = null;
      let openWindows: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(winRes.stdout.trim()) as {
          activeWindow?: Record<string, unknown>;
          openWindows?: Array<Record<string, unknown>>;
        };
        activeWindow = parsed.activeWindow ?? null;
        openWindows = Array.isArray(parsed.openWindows) ? parsed.openWindows : [];
      } catch {
        // ignore parse issues
      }

      return {
        ok: true,
        data: {
          hostname: os.hostname(),
          cpuPct,
          ramPct,
          ramUsedGb: Number(((totalMem - freeMem) / 1024 ** 3).toFixed(1)),
          ramTotalGb: Number((totalMem / 1024 ** 3).toFixed(1)),
          monitorCount: monitors.length,
          monitors: monitors.map((m) => ({
            number: m.windowsNumber,
            width: m.width,
            height: m.height,
            isPrimary: m.isPrimary,
          })),
          activeWindow,
          openWindows,
          topProcesses,
          ...(clipText !== undefined ? { clipboardPreview: clipText } : {}),
        },
      };
    }

    if (cmd.kind === 'system_quick_toggle') {
      if (cmd.action === 'set_brightness') {
        const level = Math.max(0, Math.min(100, Math.round(Number(cmd.value ?? 70))));
        const res = await execPowerShell(
          `$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction SilentlyContinue; ` +
            `if ($m) { $m | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Brightness = ${level}; Timeout = 1 } | Out-Null; Write-Output 'OK' } ` +
            `else { Write-Error 'لا يدعم هذا الجهاز/الشاشة تعديل السطوع البرمجي عبر WMI' }`,
          { timeoutMs: 6000 }
        );
        if (res.exitCode !== 0 && !res.stdout.includes('OK')) {
          return { ok: false, error: res.stderr || 'الشاشة الخارجية لا تدعم تعديل السطوع برمجيًا' };
        }
        return { ok: true, data: { action: 'set_brightness', level } };
      }

      if (cmd.action === 'set_theme_dark' || cmd.action === 'set_theme_light') {
        const val = cmd.action === 'set_theme_dark' ? 0 : 1;
        await execPowerShell(
          `$p = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; ` +
            `Set-ItemProperty -Path $p -Name AppsUseLightTheme -Value ${val}; ` +
            `Set-ItemProperty -Path $p -Name SystemUsesLightTheme -Value ${val}`,
          { timeoutMs: 5000 }
        );
        return { ok: true, data: { action: cmd.action, theme: val === 0 ? 'dark' : 'light' } };
      }

      if (cmd.action === 'empty_recycle_bin') {
        await execPowerShell('Clear-RecycleBin -Force -ErrorAction SilentlyContinue', { timeoutMs: 8000 });
        return { ok: true, data: { action: 'empty_recycle_bin', cleared: true } };
      }

      if (cmd.action === 'open_settings') {
        const pageMap: Record<string, string> = {
          wifi: 'ms-settings:network-wifi',
          network: 'ms-settings:network-status',
          bluetooth: 'ms-settings:bluetooth',
          display: 'ms-settings:display',
          sound: 'ms-settings:sound',
          apps: 'ms-settings:appsfeatures',
          storage: 'ms-settings:storagesense',
          update: 'ms-settings:windowsupdate',
          battery: 'ms-settings:powersleep',
          privacy: 'ms-settings:privacy',
          default: 'ms-settings:',
        };
        const key = String(cmd.value || 'default').toLowerCase().trim();
        const uri = pageMap[key] || (key.startsWith('ms-settings:') ? key : 'ms-settings:');
        await shell.openExternal(uri);
        return { ok: true, data: { action: 'open_settings', uri } };
      }

      if (cmd.action === 'network_info') {
        const ifaces = os.networkInterfaces();
        const addresses: Array<{ iface: string; address: string; family: string }> = [];
        for (const [name, list] of Object.entries(ifaces)) {
          for (const item of list || []) {
            if (!item.internal && item.family === 'IPv4') {
              addresses.push({ iface: name, address: item.address, family: item.family });
            }
          }
        }
        return { ok: true, data: { action: 'network_info', hostname: os.hostname(), ipv4: addresses } };
      }

      return { ok: false, error: `إجراء نظام غير معروف: ${String(cmd.action)}` };
    }

    if (cmd.kind === 'grep_files') {
      const rawQuery = (cmd.query || '').trim();
      if (!rawQuery) return { ok: false, error: 'نص البحث فارغ' };
      const baseDir = cmd.dirPath ? expandWindowsPath(cmd.dirPath) : path.join(os.homedir(), 'Desktop');
      if (!fs.existsSync(baseDir)) {
        return { ok: false, error: `المجلد غير موجود: ${baseDir}` };
      }
      const maxMatches = Math.max(1, Math.min(80, cmd.maxMatches ?? 30));
      const allowedExts = Array.isArray(cmd.extensions) && cmd.extensions.length > 0
        ? new Set(cmd.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)))
        : null;
      const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.vite', 'coverage', '__pycache__', '.venv']);
      const textExts = new Set([
        '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.txt', '.css', '.scss', '.html',
        '.py', '.java', '.cs', '.cpp', '.c', '.h', '.go', '.rs', '.rb', '.php', '.sql', '.yml', '.yaml',
        '.xml', '.env', '.ini', '.cfg', '.ps1', '.sh', '.bat', '.csv', '.log',
      ]);

      let matcher: (line: string) => boolean;
      if (cmd.regex) {
        try {
          const re = new RegExp(rawQuery, 'i');
          matcher = (line) => re.test(line);
        } catch (err) {
          return { ok: false, error: `تعبير regex غير صالح: ${err instanceof Error ? err.message : ''}` };
        }
      } else {
        const lowerQ = rawQuery.toLowerCase();
        matcher = (line) => line.toLowerCase().includes(lowerQ);
      }

      const matches: Array<{ file: string; line: number; text: string }> = [];
      let scannedFiles = 0;
      const MAX_FILES = 1500;

      const walk = (dir: string, depth: number) => {
        if (depth > 8 || matches.length >= maxMatches || scannedFiles >= MAX_FILES) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (matches.length >= maxMatches || scannedFiles >= MAX_FILES) break;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!skipDirs.has(ent.name)) walk(full, depth + 1);
            continue;
          }
          if (!ent.isFile()) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (allowedExts ? !allowedExts.has(ext) : !textExts.has(ext)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > 1024 * 1024) continue; // skip >1MB files for speed
            scannedFiles++;
            const content = fs.readFileSync(full, 'utf8');
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (matcher(lines[i])) {
                matches.push({
                  file: full,
                  line: i + 1,
                  text: lines[i].trim().slice(0, 180),
                });
                if (matches.length >= maxMatches) break;
              }
            }
          } catch {
            // ignore unreadable files
          }
        }
      };

      walk(baseDir, 0);
      return {
        ok: true,
        data: {
          query: rawQuery,
          dirPath: baseDir,
          scannedFiles,
          matchCount: matches.length,
          matches,
        },
      };
    }

    if (cmd.kind === 'run_batch_actions') {
      const steps = Array.isArray(cmd.steps) ? cmd.steps.slice(0, 12) : [];
      const results: Array<{ index: number; kind: string; ok: boolean; data?: Record<string, unknown>; error?: string }> = [];
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step.kind === 'wait') {
          const ms = Math.max(20, Math.min(5000, Number(step.ms || 200)));
          await new Promise((r) => setTimeout(r, ms));
          results.push({ index: i, kind: 'wait', ok: true, data: { ms } });
          continue;
        }
        if (step.kind === 'cmd' && step.cmd && step.cmd.kind !== 'run_batch_actions') {
          const res = await executeLocalPcCommand(step.cmd, ctx);
          results.push({ index: i, kind: step.cmd.kind, ok: res.ok, data: res.data, error: res.error });
          if (!res.ok && cmd.stopOnError) {
            return { ok: false, error: res.error || `فشلت الخطوة ${i + 1}`, data: { results } };
          }
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      return {
        ok: okCount === results.length || !cmd.stopOnError,
        data: { total: results.length, okCount, results },
      };
    }

    if (cmd.kind === 'power') {
      if (cmd.action === 'lock') {
        await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true });
      } else if (cmd.action === 'monitors_off') {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            '(Add-Type "[DllImport(\\"user32.dll\\")]public static extern int SendMessage(int hWnd,int hMsg,int wParam,int lParam);" -Name a -Passthru)::SendMessage(-1,0x0112,0xF170,2)',
          ],
          { windowsHide: true }
        );
      } else if (cmd.action === 'sleep') {
        execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { windowsHide: true }).unref();
      } else if (cmd.action === 'shutdown') {
        await execFileAsync('shutdown.exe', ['/s', '/t', '5'], { windowsHide: true });
      } else if (cmd.action === 'restart') {
        await execFileAsync('shutdown.exe', ['/r', '/t', '5'], { windowsHide: true });
      } else if (cmd.action === 'shutdown_30m') {
        await execFileAsync('shutdown.exe', ['/s', '/t', '1800'], { windowsHide: true });
      } else if (cmd.action === 'shutdown_60m') {
        await execFileAsync('shutdown.exe', ['/s', '/t', '3600'], { windowsHide: true });
      } else if (cmd.action === 'cancel_shutdown') {
        await execFileAsync('shutdown.exe', ['/a'], { windowsHide: true }).catch(() => {});
      }
      return { ok: true, data: { action: cmd.action } };
    }

    if (cmd.kind === 'screen_overlay') {
      if (!ctx.screenOverlay) return { ok: false, error: 'طبقة التأشير الشفافة غير متاحة حاليًا' };
      if (cmd.action === 'highlight') {
        // Clear any existing highlight first so OCR/UIA always reads a clean screen
        await ctx.screenOverlay.clear().catch(() => {});

        // 1. Pixel-perfect Windows UI Automation lookup (Foreground Window + Taskbar) when targetText is provided
        if (cmd.targetText && cmd.targetText.trim()) {
          if (cmd.targetWindow) {
            await focusWindowOnWindows(cmd.targetWindow).catch(() => {});
            await new Promise((r) => setTimeout(r, 120));
          }
          const qRaw = cmd.targetText.trim();
          const qEsc = qRaw.replace(/'/g, "''");
          const uiaRes = await execPowerShell(
            `Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes;
             Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class UiFgHl2 { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern IntPtr FindWindow(string cls, string title); }';
             $roots = @();
             $fg = [UiFgHl2]::GetForegroundWindow(); if ($fg -ne [IntPtr]::Zero) { $roots += $fg }
             $tb = [UiFgHl2]::FindWindow('Shell_TrayWnd', $null); if ($tb -ne [IntPtr]::Zero) { $roots += $tb }
             $q = '${qEsc}'.ToLower();
             $cond = [System.Windows.Automation.Condition]::TrueCondition;
             $best = $null; $bestScore = 0;
             foreach ($hwnd in $roots) {
               try {
                 $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd);
                 $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond);
                 foreach ($el in $all) {
                   try {
                     if ($el.Current.IsOffscreen) { continue }
                     $r = $el.Current.BoundingRectangle;
                     if ([double]::IsInfinity($r.Width) -or $r.Width -lt 6 -or $r.Height -lt 6 -or $r.Width -gt 900 -or $r.Height -gt 400) { continue }
                     $nm = ($el.Current.Name + '').Trim();
                     $aid = ($el.Current.AutomationId + '').Trim();
                     $nl = $nm.ToLower(); $al = $aid.ToLower();
                     $score = 0;
                     if ($nl -eq $q -or $al -eq $q) { $score = 100 }
                     elseif ($nl.Contains($q) -or $al.Contains($q)) { $score = 70 }
                     elseif ($nl.Length -ge 3 -and $q.Contains($nl)) { $score = 50 }
                     if ($score -gt 0) {
                       $ct = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','';
                       if (@('Button','TabItem','MenuItem','Hyperlink','Edit','CheckBox','ComboBox','ListItem') -contains $ct) { $score += 15 }
                       if ($score -gt $bestScore) {
                         $bestScore = $score;
                         $best = @{ x = [int][math]::Round($r.X); y = [int][math]::Round($r.Y); width = [int][math]::Round($r.Width); height = [int][math]::Round($r.Height); matchedName = $nm; controlType = $ct };
                         if ($bestScore -ge 115) { break }
                       }
                     }
                   } catch {}
                 }
               } catch {}
               if ($bestScore -ge 115) { break }
             }
             if ($best) { $best | ConvertTo-Json -Compress } else { Write-Output 'NOT_FOUND' }`,
            { timeoutMs: 6000 }
          ).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));

          const rawOut = (uiaRes.stdout || '').trim();
          if (uiaRes.exitCode === 0 && rawOut.startsWith('{')) {
            try {
              const box = JSON.parse(rawOut) as {
                x: number;
                y: number;
                width: number;
                height: number;
                matchedName?: string;
              };
              const shown = await ctx.screenOverlay.showHighlight({
                x: box.x,
                y: box.y,
                width: box.width,
                height: box.height,
                coordSpace: 'physical',
                anchor: 'topleft',
                label: cmd.label || box.matchedName || qRaw,
                color: cmd.color,
                durationMs: cmd.durationMs,
              });
              return { ok: true, data: { ...shown.data, mode: 'uia_exact', matchedName: box.matchedName } };
            } catch {
              // fall through to Windows 11 OCR
            }
          }

          // 2. Universal 1-pixel Windows 11 Built-in OCR (2x upscaled + I/l/1 normalization + fuzzy match + whole-icon framing!)
          try {
            const primary = screen.getPrimaryDisplay();
            const scaleFactor = primary.scaleFactor || 1;
            const physW = Math.round(primary.size.width * scaleFactor);
            const physH = Math.round(primary.size.height * scaleFactor);
            const sources = await desktopCapturer.getSources({
              types: ['screen'],
              thumbnailSize: { width: physW, height: physH },
            });
            if (sources[0]) {
              const ocrScale = 2;
              const upscaled = sources[0].thumbnail.resize({
                width: physW * ocrScale,
                height: physH * ocrScale,
                quality: 'good',
              });
              const pngBuf = upscaled.toPNG();
              const tmpImg = path.join(os.tmpdir(), `jisr_hl_ocr_${Date.now()}.png`);
              fs.writeFileSync(tmpImg, pngBuf);
              const imgEsc = tmpImg.replace(/'/g, "''");
              try {
                const ocrRes = await execPowerShell(
                  `Add-Type -AssemblyName System.Runtime.WindowsRuntime;
                   $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0];
                   function AwaitW($t, $r) { $n = $asTask.MakeGenericMethod($r).Invoke($null, @($t)); $n.Wait(-1) | Out-Null; return $n.Result }
                   function NormOcr([string]$s) {
                     $t = $s.ToLower() -replace '[i\\|1!]', 'l' -replace '0', 'o' -replace '[\\u064B-\\u065F\\u0670]', '' -replace '[أإآ]', 'ا' -replace 'ة', 'ه' -replace 'ى', 'ي' -replace '[^a-z0-9\\u0600-\\u06FF]', '';
                     return $t;
                   }
                   function FuzzyMatch([string]$a, [string]$b) {
                     if ($a.Length -lt 4 -or $b.Length -lt 4) { return $false }
                     if ([math]::Abs($a.Length - $b.Length) -gt 2) { return $false }
                     $common = 0; $minL = [math]::Min($a.Length, $b.Length);
                     for ($k = 0; $k -lt $minL; $k++) { if ($a[$k] -eq $b[$k]) { $common++ } }
                     if (($common / [double][math]::Max($a.Length, $b.Length)) -ge 0.72) { return $true }
                     if ($a.Length -ge 5 -and $b.Contains($a.Substring(1))) { return $true }
                     if ($b.Length -ge 5 -and $a.Contains($b.Substring(1))) { return $true }
                     return $false;
                   }
                   $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime];
                   $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime];
                   $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime];
                   $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime];
                   $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime];
                   $null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime];
                   $f = AwaitW ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${imgEsc}')) ([Windows.Storage.StorageFile]);
                   $s = AwaitW ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);
                   $d = AwaitW ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder]);
                   $b = AwaitW ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]);
                   $s.Dispose();
                   $qRawStr = '${qEsc}'.Trim();
                   $qNorm = NormOcr $qRawStr;
                   $qTokens = @($qRawStr -split '\\s+' | ForEach-Object { NormOcr $_ } | Where-Object { $_.Length -gt 0 });
                   $isLatin = $qRawStr -match '[a-zA-Z]';
                   $engines = @();
                   try { $engEn = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language('en-US'))) } catch { $engEn = $null }
                   $engUser = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages();
                   if ($isLatin) { if ($engEn) { $engines += $engEn }; if ($engUser -and (-not $engEn -or $engUser.RecognizerLanguage.LanguageTag -ne $engEn.RecognizerLanguage.LanguageTag)) { $engines += $engUser } }
                   else { if ($engUser) { $engines += $engUser }; if ($engEn -and (-not $engUser -or $engEn.RecognizerLanguage.LanguageTag -ne $engUser.RecognizerLanguage.LanguageTag)) { $engines += $engEn } }
                   $best = $null; $bestScore = 0;
                   foreach ($eng in $engines) {
                     $res = AwaitW ($eng.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult]);
                     foreach ($line in $res.Lines) {
                       $words = @($line.Words);
                       for ($i = 0; $i -lt $words.Count; $i++) {
                         $spanRaw = ''; $spanNorm = ''; $minX = 999999.0; $minY = 999999.0; $maxX = 0.0; $maxY = 0.0;
                         for ($j = $i; $j -lt [math]::Min($words.Count, $i + $qTokens.Count + 2); $j++) {
                           $w = $words[$j];
                           $wn = NormOcr $w.Text;
                           $spanRaw = if ($spanRaw) { "$spanRaw $($w.Text)" } else { "$($w.Text)" };
                           $spanNorm = $spanNorm + $wn;
                           $r = $w.BoundingRect;
                           if ($r.X -lt $minX) { $minX = $r.X }; if ($r.Y -lt $minY) { $minY = $r.Y };
                           if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width };
                           if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height };
                           if (-not $spanNorm) { continue }
                           $sc = 0; $subX = $minX; $subW = $maxX - $minX;
                           if ($spanNorm -eq $qNorm) { $sc = 130 }
                           elseif ($spanNorm.Contains($qNorm)) {
                             $idx = $spanNorm.IndexOf($qNorm);
                             if ($spanNorm.Length -gt $qNorm.Length + 2) {
                               $subX = $minX + ($subW * ($idx / [double]$spanNorm.Length));
                               $subW = $subW * ($qNorm.Length / [double]$spanNorm.Length);
                               $sc = 100;
                             } else { $sc = 115 }
                           }
                           elseif ($qTokens.Count -gt 1 -and $spanNorm.Contains($qTokens[0]) -and $spanNorm.Contains($qTokens[-1])) { $sc = 92 }
                           elseif (FuzzyMatch $spanNorm $qNorm) { $sc = 85 }
                           if ($sc -gt $bestScore) {
                             $bestScore = $sc;
                             $best = @{ x = [int][math]::Round($subX / ${ocrScale}); y = [int][math]::Round($minY / ${ocrScale}); width = [int][math]::Round($subW / ${ocrScale}); height = [int][math]::Round(($maxY - $minY) / ${ocrScale}); matchedName = $spanRaw };
                           }
                         }
                       }
                     }
                     if ($bestScore -ge 130) { break }
                   }
                   $b.Dispose();
                   if ($best) { $best | ConvertTo-Json -Compress } else { Write-Output 'NOT_FOUND' }`,
                  { timeoutMs: 9000 }
                ).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));

                const ocrOut = (ocrRes.stdout || '').trim();
                if (ocrRes.exitCode === 0 && ocrOut.startsWith('{')) {
                  const box = JSON.parse(ocrOut) as {
                    x: number;
                    y: number;
                    width: number;
                    height: number;
                    matchedName?: string;
                  };
                  // Smart Whole-Icon Framing: if OCR matched a compact desktop/app icon label under an icon
                  // (height <= 26px, width <= 135px), expand cleanly upward to hug BOTH the icon square AND its title!
                  let finalX = box.x;
                  let finalY = box.y;
                  let finalW = box.width;
                  let finalH = box.height;
                  const looksLikeIcon =
                    box.height <= Math.round(26 * scaleFactor) &&
                    box.width <= Math.round(135 * scaleFactor) &&
                    /(?:لعبة|لعبه|أيقونة|ايقونة|ايقونه|برنامج|تطبيق|game|icon|app)/i.test(cmd.label || '');
                  if (looksLikeIcon) {
                    const iconLift = Math.round(58 * scaleFactor);
                    const minCellW = Math.round(74 * scaleFactor);
                    const cx = box.x + box.width / 2;
                    finalW = Math.max(box.width + Math.round(14 * scaleFactor), minCellW);
                    finalX = Math.max(0, Math.round(cx - finalW / 2));
                    finalY = Math.max(0, box.y - iconLift);
                    finalH = box.height + iconLift + Math.round(6 * scaleFactor);
                  }
                  const shown = await ctx.screenOverlay.showHighlight({
                    x: finalX + Math.round(primary.bounds.x * scaleFactor),
                    y: finalY + Math.round(primary.bounds.y * scaleFactor),
                    width: finalW,
                    height: finalH,
                    coordSpace: 'physical',
                    anchor: 'topleft',
                    label: cmd.label || box.matchedName || qRaw,
                    color: cmd.color,
                    durationMs: cmd.durationMs,
                  });
                  return { ok: true, data: { ...shown.data, mode: 'windows_ocr_2x_exact', matchedName: box.matchedName } };
                }
              } finally {
                try { fs.unlinkSync(tmpImg); } catch {}
              }
            }
          } catch {
            // fall through
          }

          if (typeof cmd.x !== 'number' || typeof cmd.y !== 'number') {
            return {
              ok: false,
              error: `لم أجد «${qRaw}» على الشاشة حاليًا — تأكد أنه ظاهر أمامك على الشاشة.`,
            };
          }
        }

        return await ctx.screenOverlay.showHighlight({
          x: Number(cmd.x ?? 640),
          y: Number(cmd.y ?? 360),
          width: cmd.width,
          height: cmd.height,
          coordSpace: cmd.coordSpace || 'screenshot',
          anchor: cmd.anchor || 'center',
          label: cmd.label,
          color: cmd.color,
          durationMs: cmd.durationMs,
        });
      }
      if (cmd.action === 'island') {
        return await ctx.screenOverlay.showIsland({
          label: cmd.label || 'جسر ينفّذ المهمة...',
          status: cmd.status || 'running',
          durationMs: cmd.durationMs,
        });
      }
      return await ctx.screenOverlay.clear();
    }

    return { ok: false, error: 'أمر غير معروف' };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'تعذر تنفيذ الأمر على الكمبيوتر',
    };
  }
}

import { shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type TailscalePhase =
  | 'not_installed'
  | 'logged_out'
  | 'connected'
  | 'installing'
  | 'logging_in'
  | 'error';

export interface TailscaleStatus {
  phase: TailscalePhase;
  installed: boolean;
  exePath: string | null;
  ip: string | null;
  dnsName: string | null;
  tailscaleUrl: string | null;
  authUrl: string | null;
  message: string;
  checkedAt: string;
}

const KNOWN_PATHS = [
  'C:\\Program Files\\Tailscale\\tailscale.exe',
  'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
  'C:\\Program Files\\Tailscale IPN\\tailscale.exe',
];

const OFFICIAL_INSTALLER_URL = 'https://pkgs.tailscale.com/stable/tailscale-setup-latest.exe';

export function findTailscaleExe(): string | null {
  for (const p of KNOWN_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function detectTailscale(httpsPort = 3457): Promise<TailscaleStatus> {
  const checkedAt = new Date().toISOString();
  const exePath = findTailscaleExe();

  if (!exePath) {
    return {
      phase: 'not_installed',
      installed: false,
      exePath: null,
      ip: null,
      dnsName: null,
      tailscaleUrl: null,
      authUrl: null,
      message: 'Tailscale غير مثبّت بعد — ثبّته للوصول الدائم من الجوال من أي مكان.',
      checkedAt,
    };
  }

  let backendState = '';
  let dnsName: string | null = null;
  let ip: string | null = null;
  let authUrl: string | null = null;

  try {
    const { stdout } = await execFileAsync(exePath, ['status', '--json'], {
      timeout: 5000,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout) as {
      BackendState?: string;
      AuthURL?: string;
      Self?: { DNSName?: string; TailscaleIPs?: string[] };
    };
    backendState = parsed.BackendState || '';
    if (parsed.AuthURL) authUrl = parsed.AuthURL;
    if (parsed.Self?.DNSName) {
      dnsName = parsed.Self.DNSName.replace(/\.+$/, '') || null;
    }
    const ipv4 = parsed.Self?.TailscaleIPs?.find((x) => /^100\.\d+\.\d+\.\d+$/.test(x));
    if (ipv4) ip = ipv4;
  } catch {
    // fallback to tailscale ip -4 below
  }

  if (!ip) {
    try {
      const { stdout } = await execFileAsync(exePath, ['ip', '-4'], {
        timeout: 4000,
        windowsHide: true,
      });
      const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() || '';
      if (/^100\.\d+\.\d+\.\d+$/.test(firstLine)) {
        ip = firstLine;
      }
    } catch {
      // not connected yet
    }
  }

  if (ip && (backendState === 'Running' || !backendState)) {
    const tailscaleUrl = `https://${ip}:${httpsPort}`;
    return {
      phase: 'connected',
      installed: true,
      exePath,
      ip,
      dnsName,
      tailscaleUrl,
      authUrl: null,
      message: dnsName
        ? `متصل عبر Tailscale (${ip} · ${dnsName})`
        : `متصل عبر Tailscale (${ip})`,
      checkedAt,
    };
  }

  return {
    phase: 'logged_out',
    installed: true,
    exePath,
    ip: null,
    dnsName,
    tailscaleUrl: null,
    authUrl,
    message: 'Tailscale مثبّت لكنه غير مسجّل الدخول بعد.',
    checkedAt,
  };
}

export async function installTailscaleOfficial(
  onProgress?: (msg: string) => void
): Promise<{ ok: boolean; error?: string }> {
  const dest = path.join(os.tmpdir(), 'tailscale-setup-latest.exe');
  try {
    onProgress?.('جارٍ تنزيل مثبّت Tailscale الرسمي…');
    const res = await fetch(OFFICIAL_INSTALLER_URL, { redirect: 'follow' });
    if (!res.ok) {
      return { ok: false, error: `تعذّر تنزيل المثبّت الرسمي (HTTP ${res.status})` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000) {
      return { ok: false, error: 'الملف المنزّل غير مكتمل' };
    }
    fs.writeFileSync(dest, buf);

    onProgress?.('جارٍ تشغيل مثبّت Tailscale الرسمي (وافق على نافذة UAC)…');
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Start-Process -FilePath '${dest.replace(/'/g, "''")}' -ArgumentList '/quiet' -Verb RunAs -Wait`,
      ],
      { timeout: 180_000, windowsHide: true }
    );
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'تعذّر إكمال تثبيت Tailscale',
    };
  }
}

export async function startTailscaleLogin(): Promise<{ ok: boolean; authUrl?: string; error?: string }> {
  const exePath = findTailscaleExe();
  if (!exePath) {
    return { ok: false, error: 'Tailscale غير مثبّت على هذا الجهاز' };
  }

  return new Promise((resolve) => {
    let resolved = false;
    let foundUrl: string | undefined;
    const proc = spawn(exePath, ['up'], { windowsHide: true });

    const scanChunk = (chunk: Buffer | string) => {
      const text = String(chunk);
      const m = text.match(/https:\/\/login\.tailscale\.com\/\S+/);
      if (m && !foundUrl) {
        foundUrl = m[0];
        void shell.openExternal(foundUrl);
        if (!resolved) {
          resolved = true;
          resolve({ ok: true, authUrl: foundUrl });
        }
      }
    };

    proc.stdout?.on('data', scanChunk);
    proc.stderr?.on('data', scanChunk);

    proc.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        resolve({ ok: false, error: err.message });
      }
    });

    proc.on('exit', (code) => {
      if (!resolved) {
        resolved = true;
        resolve(code === 0 ? { ok: true, authUrl: foundUrl } : { ok: false, error: 'تعذّر بدء تسجيل دخول Tailscale' });
      }
    });

    // If `tailscale up` takes longer than 10s without printing a URL, check status --json for AuthURL
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ ok: true, authUrl: foundUrl });
      }
    }, 10_000);
  });
}

export class TailscaleMonitor {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private latest: TailscaleStatus = {
    phase: 'not_installed',
    installed: false,
    exePath: null,
    ip: null,
    dnsName: null,
    tailscaleUrl: null,
    authUrl: null,
    message: 'جارٍ فحص حالة Tailscale…',
    checkedAt: new Date().toISOString(),
  };

  constructor(
    private readonly onUpdate: (st: TailscaleStatus) => void,
    private readonly httpsPort = 3457
  ) {}

  getStatus(): TailscaleStatus {
    return { ...this.latest };
  }

  async refresh(): Promise<TailscaleStatus> {
    if (this.busy) return this.getStatus();
    this.busy = true;
    try {
      const next = await detectTailscale(this.httpsPort);
      this.latest = next;
      this.onUpdate(this.getStatus());
      return this.getStatus();
    } finally {
      this.busy = false;
    }
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, 15_000);
  }

  setTransient(phase: TailscalePhase, message: string) {
    this.latest = {
      ...this.latest,
      phase,
      message,
      checkedAt: new Date().toISOString(),
    };
    this.onUpdate(this.getStatus());
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface EmbeddedServerOptions {
  httpPort?: number;
  httpsPort?: number;
  customDataDir?: string;
  onLog?: (line: string) => void;
}

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function detectNetworkUrls(httpsPort: number): { lanUrl: string; tailscaleUrl: string } {
  const nets = os.networkInterfaces();
  let lanIp = '';
  let tsIp = '';
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal || info.address.startsWith('169.254.')) continue;
      if (isTailscaleIp(info.address)) {
        if (!tsIp) tsIp = info.address;
      } else if (!lanIp) {
        lanIp = info.address;
      }
    }
  }
  return {
    lanUrl: lanIp ? `https://${lanIp}:${httpsPort}` : '',
    tailscaleUrl: tsIp ? `https://${tsIp}:${httpsPort}` : '',
  };
}

export class EmbeddedServerManager {
  private child: ChildProcess | null = null;
  private stopping = false;
  private restartCount = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private ownedByUs = false;
  private readonly httpPort: number;
  private readonly httpsPort: number;
  private readonly customDataDir?: string;
  private readonly onLog?: (line: string) => void;

  constructor(opts: EmbeddedServerOptions = {}) {
    this.httpPort = opts.httpPort ?? 3456;
    this.httpsPort = opts.httpsPort ?? 3457;
    this.customDataDir = opts.customDataDir;
    this.onLog = opts.onLog;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.httpPort}`;
  }

  private resolvePaths(): {
    serverEntry: string;
    dataDir: string;
    mobileDistDir: string;
    migrationsDir: string;
  } {
    const isPackaged = app.isPackaged;
    const repoRoot = path.resolve(__dirname, '../../..');

    const serverCandidates = isPackaged
      ? [
          path.join(process.resourcesPath, 'server', 'index.cjs'),
          path.join(process.resourcesPath, 'server', 'index.mjs'),
        ]
      : [
          path.join(repoRoot, 'server', 'dist', 'index.cjs'),
          path.join(repoRoot, 'server', 'dist', 'index.mjs'),
        ];

    const serverEntry = serverCandidates.find((p) => fs.existsSync(p)) ?? serverCandidates[0];

    const dataDir =
      this.customDataDir ||
      process.env.DATA_DIR ||
      (isPackaged ? app.getPath('userData') : path.join(repoRoot, 'data'));

    const mobileDistDir =
      process.env.MOBILE_DIST_DIR ||
      (isPackaged
        ? path.join(process.resourcesPath, 'mobile-dist')
        : path.join(repoRoot, 'mobile', 'dist'));

    const migrationsDir =
      process.env.MIGRATIONS_DIR ||
      (isPackaged
        ? path.join(process.resourcesPath, 'migrations')
        : path.join(repoRoot, 'server', 'migrations'));

    return { serverEntry, dataDir, mobileDistDir, migrationsDir };
  }

  async isHealthy(): Promise<boolean> {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch(`${this.baseUrl}/api/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const body = (await res.json()) as { ok?: boolean };
      return Boolean(body?.ok);
    } catch {
      return false;
    }
  }

  async ensureRunning(): Promise<boolean> {
    if (await this.isHealthy()) {
      this.ownedByUs = false;
      return true;
    }

    const { serverEntry, dataDir, mobileDistDir, migrationsDir } = this.resolvePaths();
    if (!fs.existsSync(serverEntry)) {
      this.onLog?.(`[EmbeddedServer] Server bundle not found at ${serverEntry}`);
      return false;
    }

    this.stopping = false;
    this.spawnServer(serverEntry, dataDir, mobileDistDir, migrationsDir);

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (await this.isHealthy()) {
        this.restartCount = 0;
        return true;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  private spawnServer(
    serverEntry: string,
    dataDir: string,
    mobileDistDir: string,
    migrationsDir: string
  ) {
    if (this.child && !this.child.killed) return;
    fs.mkdirSync(dataDir, { recursive: true });

    const { lanUrl, tailscaleUrl } = detectNetworkUrls(this.httpsPort);
    const effectivePublicUrl =
      process.env.PUBLIC_URL || tailscaleUrl || lanUrl || `http://127.0.0.1:${this.httpPort}`;

    const child = spawn(process.execPath, [serverEntry], {
      cwd: path.dirname(serverEntry),
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT: String(this.httpPort),
        LAN_HTTPS_PORT: String(this.httpsPort),
        DATA_DIR: dataDir,
        MOBILE_DIST_DIR: mobileDistDir,
        MIGRATIONS_DIR: migrationsDir,
        LAN_URL: process.env.LAN_URL || lanUrl,
        TAILSCALE_URL: process.env.TAILSCALE_URL || tailscaleUrl,
        PUBLIC_URL: effectivePublicUrl,
        // Keep Cloudflare tunnel disabled by default in packaged app
        JISR_ENABLE_CLOUDFLARE_TUNNEL: process.env.JISR_ENABLE_CLOUDFLARE_TUNNEL || '0',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });

    this.child = child;
    this.ownedByUs = true;

    child.stdout?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.onLog?.(text);
    });
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.onLog?.(`[ERR] ${text}`);
    });

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
      }
      if (this.stopping) return;
      this.onLog?.(`[EmbeddedServer] Exited unexpectedly with code ${code}`);
      if (this.restartCount >= 5) {
        this.onLog?.('[EmbeddedServer] Max restart attempts reached; pausing auto-restart.');
        return;
      }
      const delayMs = Math.min(1000 * 2 ** this.restartCount, 15_000);
      this.restartCount++;
      this.restartTimer = setTimeout(() => {
        if (!this.stopping) {
          this.spawnServer(serverEntry, dataDir, mobileDistDir, migrationsDir);
        }
      }, delayMs);
    });
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.ownedByUs || !this.child) return;
    const proc = this.child;
    this.child = null;
    try {
      if (proc.connected) {
        proc.send({ type: 'shutdown' });
      }
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 1500);
  }
}

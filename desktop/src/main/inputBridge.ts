import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export interface NativeMonitor {
  deviceName: string;
  windowsNumber: number;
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
  orientation: number;
}

export interface DesktopSecurityState {
  desktopName: string;
  secureDesktop: boolean;
  foregroundElevated: boolean;
  selfElevated: boolean;
}

export class InputBridge {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private exePath: string) {}

  static resolveExePath(): string {
    const candidates = [
      path.resolve(process.cwd(), 'native/bin/InputHelper.exe'),
      path.resolve(process.cwd(), 'desktop/native/bin/InputHelper.exe'),
      path.resolve(__dirname, '../../native/bin/InputHelper.exe'),
      path.resolve(process.resourcesPath || '', 'native/InputHelper.exe'),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  private ensureStarted() {
    if (this.proc && !this.proc.killed) return;
    if (!fs.existsSync(this.exePath)) {
      throw new Error(`InputHelper.exe not found at ${this.exePath}`);
    }
    const proc = spawn(this.exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const res = JSON.parse(line) as { id?: number; ok: boolean; data?: unknown; error?: string };
        if (typeof res.id === 'number') {
          const entry = this.pending.get(res.id);
          if (entry) {
            this.pending.delete(res.id);
            if (res.ok) entry.resolve(res.data);
            else entry.reject(new Error(res.error || 'InputHelper error'));
          }
        }
      } catch {
        // ignore malformed line
      }
    });

    proc.on('exit', () => {
      this.proc = null;
      for (const [, entry] of this.pending) {
        entry.reject(new Error('InputHelper exited'));
      }
      this.pending.clear();
    });
  }

  private send<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    this.ensureStarted();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.proc!.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
    });
  }

  async getMonitors(): Promise<NativeMonitor[]> {
    return this.send<NativeMonitor[]>({ cmd: 'monitors' });
  }

  async move(x: number, y: number): Promise<void> {
    await this.send({ cmd: 'move', x: Math.round(x), y: Math.round(y) });
  }

  async button(x: number, y: number, btn: 'left' | 'right' | 'middle', action: 'down' | 'up'): Promise<void> {
    await this.send({ cmd: 'button', x: Math.round(x), y: Math.round(y), btn, action });
  }

  async wheel(x: number, y: number, dx: number, dy: number): Promise<void> {
    await this.send({ cmd: 'wheel', x: Math.round(x), y: Math.round(y), dx, dy });
  }

  async key(vk: number, action: 'down' | 'up'): Promise<void> {
    await this.send({ cmd: 'key', vk, action });
  }

  async text(s: string): Promise<void> {
    await this.send({ cmd: 'text', s });
  }

  async desktopState(): Promise<DesktopSecurityState> {
    return this.send<DesktopSecurityState>({ cmd: 'desktopState' });
  }

  dispose() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}

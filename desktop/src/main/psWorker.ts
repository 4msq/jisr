import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface QueuedTask {
  id: string;
  script: string;
  cwd?: string;
  timeoutMs: number;
  resolve: (res: { stdout: string; stderr: string; exitCode: number }) => void;
}

/**
 * Persistent Warm PowerShell Worker for Windows 11.
 * Keeps a single UTF-8 PowerShell host warm in the background so repeated
 * Windows automation / UIA / shell calls run in ~15-40ms instead of paying
 * a 600-1200ms CLR cold-start penalty on every single command.
 */
class WarmPowerShellWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private queue: QueuedTask[] = [];
  private active: QueuedTask | null = null;
  private activeTimer: NodeJS.Timeout | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private seq = 0;
  private disposed = false;

  private ensureProc(): ChildProcessWithoutNullStreams | null {
    if (this.disposed || process.platform !== 'win32') return null;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    try {
      const child = spawn(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          '-',
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );

      this.proc = child;
      this.stdoutBuf = '';
      this.stderrBuf = '';

      // Initialize UTF-8 once inside the warm host
      child.stdin.write(
        '$ErrorActionPreference = "Continue"; ' +
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; ' +
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
          '$OutputEncoding = [System.Text.Encoding]::UTF8\r\n'
      );

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      child.stdout.on('data', (chunk: string) => {
        if (!this.active) return;
        this.stdoutBuf += chunk;
        this.checkSentinel();
      });

      child.stderr.on('data', (chunk: string) => {
        if (!this.active) return;
        this.stderrBuf += chunk;
      });

      child.on('exit', () => {
        if (this.proc === child) this.proc = null;
        if (this.active) {
          const cur = this.active;
          this.clearActive();
          cur.resolve({
            stdout: this.stdoutBuf,
            stderr: this.stderrBuf || 'PowerShell worker exited unexpectedly',
            exitCode: 1,
          });
        }
        this.pump();
      });

      child.on('error', () => {
        if (this.proc === child) this.proc = null;
        if (this.active) {
          const cur = this.active;
          this.clearActive();
          cur.resolve({
            stdout: '',
            stderr: 'Failed to launch PowerShell worker',
            exitCode: 1,
          });
        }
        this.pump();
      });

      return child;
    } catch {
      this.proc = null;
      return null;
    }
  }

  private clearActive() {
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    this.active = null;
  }

  private killProc() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  private checkSentinel() {
    if (!this.active) return;
    const prefix = `__JISR_PS_DONE_${this.active.id}_`;
    const idx = this.stdoutBuf.indexOf(prefix);
    if (idx === -1) return;
    const endIdx = this.stdoutBuf.indexOf('__', idx + prefix.length);
    if (endIdx === -1) return;

    const codeStr = this.stdoutBuf.slice(idx + prefix.length, endIdx).trim();
    const exitCode = Number.isFinite(Number(codeStr)) ? Number(codeStr) : 0;
    const cleanStdout = this.stdoutBuf.slice(0, idx).replace(/\r?\n$/, '');
    const cleanStderr = this.stderrBuf.trim();

    const cur = this.active;
    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.clearActive();
    cur.resolve({ stdout: cleanStdout, stderr: cleanStderr, exitCode });
    this.pump();
  }

  private pump() {
    if (this.active || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    const proc = this.ensureProc();
    if (!proc) {
      void fallbackExecPowerShell(next.script, { cwd: next.cwd, timeoutMs: next.timeoutMs }).then(next.resolve);
      this.pump();
      return;
    }

    this.active = next;
    this.stdoutBuf = '';
    this.stderrBuf = '';

    this.activeTimer = setTimeout(() => {
      if (this.active !== next) return;
      const out = this.stdoutBuf;
      const err = this.stderrBuf || `انتهت مهلة تنفيذ الأمر (${next.timeoutMs}ms)`;
      this.clearActive();
      this.killProc();
      next.resolve({ stdout: out, stderr: err, exitCode: 124 });
      this.pump();
    }, next.timeoutMs);

    // Transport script via Base64 UTF-8 so Arabic text, quotes & multi-line scripts never corrupt stdin framing
    const wrappedScript = next.cwd
      ? `$__jisrPrevLoc = Get-Location; try { Set-Location -LiteralPath '${next.cwd.replace(/['‘’‚‛]/g, '$&$&')}'; ${next.script}\n } finally { Set-Location -LiteralPath $__jisrPrevLoc.Path }`
      : next.script;
    const b64 = Buffer.from(wrappedScript, 'utf8').toString('base64');
    const sentinelPrefix = `__JISR_PS_DONE_${next.id}_`;
    const runnerLine =
      `$global:LASTEXITCODE = 0; $__jisrEc = 0; ` +
      `try { ` +
      `$__jisrCode = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); ` +
      `Invoke-Expression $__jisrCode; ` +
      `if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { $__jisrEc = [int]$LASTEXITCODE } ` +
      `} catch { ` +
      `[Console]::Error.WriteLine($_.Exception.Message); $__jisrEc = 1 ` +
      `}; ` +
      `[Console]::Out.WriteLine("${sentinelPrefix}$__jisrEc" + "__")\r\n`;

    try {
      proc.stdin.write(runnerLine);
    } catch {
      this.clearActive();
      this.killProc();
      void fallbackExecPowerShell(next.script, { cwd: next.cwd, timeoutMs: next.timeoutMs }).then(next.resolve);
      this.pump();
    }
  }

  run(script: string, opts: { cwd?: string; timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.disposed || process.platform !== 'win32') {
      return fallbackExecPowerShell(script, opts);
    }
    const id = `${Date.now().toString(36)}_${++this.seq}`;
    const timeoutMs = Math.max(1000, Math.min(60_000, opts.timeoutMs ?? 25_000));
    return new Promise((resolve) => {
      this.queue.push({ id, script, cwd: opts.cwd, timeoutMs, resolve });
      this.pump();
    });
  }

  warmUp() {
    this.ensureProc();
  }

  dispose() {
    this.disposed = true;
    this.clearActive();
    this.killProc();
    for (const q of this.queue) {
      q.resolve({ stdout: '', stderr: 'Worker disposed', exitCode: 1 });
    }
    this.queue = [];
  }
}

async function fallbackExecPowerShell(
  script: string,
  opts: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fullCmd = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`;
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', fullCmd],
      {
        timeout: opts.timeoutMs ?? 30_000,
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

export const warmPsWorker = new WarmPowerShellWorker();

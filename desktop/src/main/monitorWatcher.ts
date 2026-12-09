import { clipboard, powerMonitor } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ServerClient } from './serverClient.js';
import { captureWebcamOrScreen } from './jarvisHud.js';

const execFileAsync = promisify(execFile);

export class DesktopProWatcher {
  private clipTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private batteryTimer: NodeJS.Timeout | null = null;
  private guardTimer: NodeJS.Timeout | null = null;
  private lastClipboardText = '';
  private suppressedClipboardText: string | null = null;
  private prevCpu: { idle: number; total: number } | null = null;
  private highCpuStreak = 0;
  private highRamStreak = 0;
  private lastAlertAt = new Map<string, number>();
  private knownDownloads = new Map<string, number>();
  private initializedDownloads = false;
  private guardArmed = false;
  private captureOnActivity = true;
  private prevIdleSec = 0;

  constructor(
    private serverClient: ServerClient,
    private getWatchDirs: () => string[],
    private hasPairings: () => boolean
  ) {}

  start() {
    this.stop();
    void Promise.resolve()
      .then(() => clipboard.readText())
      .then((txt) => {
        this.lastClipboardText = typeof txt === 'string' ? txt : '';
      })
      .catch(() => {
        this.lastClipboardText = '';
      });

    // 1. Universal Clipboard poller (1.4s — ultra-lightweight, zero flicker)
    this.clipTimer = setInterval(() => {
      void this.pollClipboard();
    }, 1400);

    // 2. Smart PC Health & Completed Large Downloads monitor (20s)
    this.seedKnownDownloads();
    this.monitorTimer = setInterval(() => {
      void this.pollHealthAndDownloads();
    }, 20_000);

    // 3. Battery monitor (every 3 minutes — only fires on laptops with low discharging battery)
    this.batteryTimer = setInterval(() => {
      void this.pollBattery();
    }, 180_000);

    // 4. Guard Mode intrusion activity watcher (every 2s when armed)
    void this.syncGuardSettingsFromServer();
    this.guardTimer = setInterval(() => {
      void this.pollGuardActivity();
    }, 2000);
  }

  stop() {
    if (this.clipTimer) clearInterval(this.clipTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    if (this.batteryTimer) clearInterval(this.batteryTimer);
    if (this.guardTimer) clearInterval(this.guardTimer);
    this.clipTimer = null;
    this.monitorTimer = null;
    this.batteryTimer = null;
    this.guardTimer = null;
  }

  setGuardState(armed: boolean, captureOnActivity = true) {
    this.guardArmed = Boolean(armed);
    this.captureOnActivity = Boolean(captureOnActivity);
    this.prevIdleSec = 0;
  }

  private async syncGuardSettingsFromServer() {
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;
    try {
      const res = (await this.serverClient.authFetch('/api/guard/settings')) as {
        settings?: { armed?: boolean; captureOnActivity?: boolean };
      };
      if (res.settings) {
        this.guardArmed = Boolean(res.settings.armed);
        this.captureOnActivity = res.settings.captureOnActivity !== false;
      }
    } catch {
      // ignore
    }
  }

  private async pollGuardActivity() {
    if (!this.guardArmed || !this.captureOnActivity) return;
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;
    let idleSec = 0;
    try {
      idleSec = powerMonitor.getSystemIdleTime();
    } catch {
      return;
    }
    const wasIdle = this.prevIdleSec >= 5;
    this.prevIdleSec = idleSec;
    // Someone moved the mouse or pressed a key while Guard Mode is armed!
    if (wasIdle && idleSec <= 2 && this.canEmit('guard_intrusion', 45_000)) {
      let imageDataUrl: string | null = null;
      let source: 'webcam' | 'screen' = 'webcam';
      try {
        const snap = await captureWebcamOrScreen();
        imageDataUrl = snap.imageDataUrl;
        source = snap.source;
      } catch {
        // send alert even without camera
      }
      try {
        await this.serverClient.authFetch('/api/guard/event', {
          method: 'POST',
          body: JSON.stringify({
            kind: 'guard_intrusion',
            message:
              source === 'webcam'
                ? 'تم رصد حركة أو محاولة استخدام لكمبيوترك أثناء تفعيل الحماية — تم التقاط صورة بالكاميرا.'
                : 'تم رصد نشاط على كمبيوترك أثناء تفعيل وضع الحماية.',
            imageDataUrl,
          }),
        });
      } catch {
        // ignore
      }
    }
  }

  private async findTopCulpritProcess(sortBy: 'cpu' | 'ram'): Promise<{ name: string; memGb: number } | null> {
    try {
      const prop = sortBy === 'cpu' ? 'CPU' : 'WorkingSet64';
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process | Where-Object { $_.ProcessName -notmatch '^(Idle|System|Memory Compression|Registry|svchost)$' } | Sort-Object ${prop} -Descending | Select-Object -First 1 ProcessName, @{N='MemGb';E={[math]::Round($_.WorkingSet64/1GB,2)}}; if ($p) { $p | ConvertTo-Json -Compress }`,
        ],
        { timeout: 4000, windowsHide: true }
      );
      const raw = stdout.trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { ProcessName?: string; MemGb?: number };
      if (!parsed.ProcessName) return null;
      return { name: parsed.ProcessName, memGb: Number(parsed.MemGb ?? 0) };
    } catch {
      return null;
    }
  }

  /** Called when the phone pushes clipboard text to this PC so we don't echo it back */
  applyRemoteClipboard(text: string) {
    if (!text) return;
    this.suppressedClipboardText = text;
    this.lastClipboardText = text;
    try {
      clipboard.writeText(text);
    } catch {
      // ignore
    }
  }

  private async pollClipboard() {
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;
    let current = '';
    try {
      const raw = await Promise.resolve(clipboard.readText());
      current = typeof raw === 'string' ? raw : '';
    } catch {
      return;
    }
    if (!current || current === this.lastClipboardText || current.length > 100_000) return;
    if (this.suppressedClipboardText && current === this.suppressedClipboardText) {
      this.suppressedClipboardText = null;
      this.lastClipboardText = current;
      return;
    }
    this.lastClipboardText = current;
    try {
      await this.serverClient.authFetch('/api/clipboard/sync', {
        method: 'POST',
        body: JSON.stringify({ text: current, pushToPc: false }),
      });
    } catch {
      // ignore transient offline error
    }
  }

  private sampleCpuPct(): number {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      for (const v of Object.values(c.times)) total += v;
      idle += c.times.idle;
    }
    if (!this.prevCpu) {
      this.prevCpu = { idle, total };
      return 0;
    }
    const dIdle = idle - this.prevCpu.idle;
    const dTotal = total - this.prevCpu.total;
    this.prevCpu = { idle, total };
    if (dTotal <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
  }

  private canEmit(key: string, cooldownMs: number): boolean {
    const last = this.lastAlertAt.get(key) ?? 0;
    if (Date.now() - last < cooldownMs) return false;
    this.lastAlertAt.set(key, Date.now());
    return true;
  }

  private async emitAlert(payload: {
    kind: 'cpu_high' | 'ram_high' | 'battery_low' | 'download_done';
    severity: 'info' | 'warning' | 'critical';
    title: string;
    body: string;
    suggestedAction?: {
      label: string;
      kind: 'process_kill' | 'run_scene' | 'disarm_guard' | 'open_file';
      payload: Record<string, unknown>;
    } | null;
  }) {
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;
    try {
      await this.serverClient.authFetch('/api/alerts/emit', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    } catch {
      // ignore
    }
  }

  private seedKnownDownloads() {
    this.knownDownloads.clear();
    for (const dir of this.getWatchDirs()) {
      if (!dir || !fs.existsSync(dir)) continue;
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const full = path.join(dir, ent.name);
          const st = fs.statSync(full);
          this.knownDownloads.set(full, st.size);
        }
      } catch {
        // ignore
      }
    }
    this.initializedDownloads = true;
  }

  private async pollHealthAndDownloads() {
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;

    // 1. CPU & RAM sustained load alerts
    const cpuPct = this.sampleCpuPct();
    const ramPct = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);

    if (cpuPct >= 90) {
      this.highCpuStreak++;
      if (this.highCpuStreak >= 3 && this.canEmit('cpu_high', 45 * 60_000)) {
        const culprit = await this.findTopCulpritProcess('cpu');
        await this.emitAlert({
          kind: 'cpu_high',
          severity: 'warning',
          title: 'ارتفاع استهلاك المعالج',
          body: culprit
            ? `استهلاك المعالج ارتفع إلى ${cpuPct}% بسبب برنامج ${culprit.name} — تبيني أقفله؟`
            : `استهلاك المعالج على كمبيوترك مستمر عند ${cpuPct}% لأكثر من دقيقة.`,
          suggestedAction: culprit
            ? { label: `إغلاق ${culprit.name} الآن`, kind: 'process_kill', payload: { name: culprit.name } }
            : null,
        });
      }
    } else {
      this.highCpuStreak = 0;
    }

    if (ramPct >= 94) {
      this.highRamStreak++;
      if (this.highRamStreak >= 4 && this.canEmit('ram_high', 60 * 60_000)) {
        const culprit = await this.findTopCulpritProcess('ram');
        await this.emitAlert({
          kind: 'ram_high',
          severity: 'warning',
          title: 'امتلاء الذاكرة (RAM)',
          body: culprit
            ? `استهلاك الرام وصل إلى ${ramPct}% بسبب ${culprit.name} (${culprit.memGb} GB) — تبيني أقفله؟`
            : `استهلاك الذاكرة العشوائية وصل إلى ${ramPct}% على كمبيوترك.`,
          suggestedAction: culprit
            ? { label: `إغلاق ${culprit.name} الآن`, kind: 'process_kill', payload: { name: culprit.name } }
            : null,
        });
      }
    } else {
      this.highRamStreak = 0;
    }

    // 2. Newly finished large downloads (>= 5 MB, stable size)
    if (!this.initializedDownloads) {
      this.seedKnownDownloads();
      return;
    }
    const MIN_LARGE_BYTES = 5 * 1024 * 1024;
    for (const dir of this.getWatchDirs()) {
      if (!dir || !fs.existsSync(dir)) continue;
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          if (ent.name.startsWith('.') || /\.(part|crdownload|tmp|partial)$/i.test(ent.name)) continue;
          const full = path.join(dir, ent.name);
          if (this.knownDownloads.has(full)) continue;
          const st = fs.statSync(full);
          this.knownDownloads.set(full, st.size);
          if (st.size >= MIN_LARGE_BYTES && this.canEmit(`dl:${ent.name}`, 60_000)) {
            const mb = (st.size / (1024 * 1024)).toFixed(1);
            await this.emitAlert({
              kind: 'download_done',
              severity: 'info',
              title: 'اكتمل تحميل ملف كبير',
              body: `تم تحميل «${ent.name}» (${mb} ميجابايت) على كمبيوترك.`,
            });
          }
        }
      } catch {
        // ignore
      }
    }
  }

  private async pollBattery() {
    if (!this.hasPairings() || !this.serverClient.isConnected()) return;
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus; if ($b) { $b | ConvertTo-Json -Compress }',
        ],
        { timeout: 6000, windowsHide: true }
      );
      const raw = stdout.trim();
      if (!raw) return;
      const b = JSON.parse(raw) as { EstimatedChargeRemaining?: number; BatteryStatus?: number };
      const pct = Number(b.EstimatedChargeRemaining);
      const discharging = b.BatteryStatus === 1;
      if (Number.isFinite(pct) && discharging && pct <= 20 && this.canEmit('battery_low', 30 * 60_000)) {
        await this.emitAlert({
          kind: 'battery_low',
          severity: pct <= 10 ? 'critical' : 'warning',
          title: 'بطارية الكمبيوتر منخفضة',
          body: `تبقّى ${pct}% فقط من بطارية اللابتوب وهو غير موصول بالشاحن.`,
        });
      }
    } catch {
      // Desktop PC without battery or transient PS error — ignore silently
    }
  }
}

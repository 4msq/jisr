import { BrowserWindow, desktopCapturer, screen, type Display } from 'electron';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { HudAnchorPosition } from '@jisr/shared';
import type { ServerClient } from './serverClient.js';
import type { HudWindowPlacement } from './state.js';

const execFileAsync = promisify(execFile);

export function resolveDisplayByNumber(monitorNumber?: number): Display {
  const all = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  if (!monitorNumber || monitorNumber <= 1 || all.length <= 1) return primary;
  // Sort: primary first (monitor 1), then others left-to-right so "الشاشة الثانية" is always predictable
  const ordered = [
    primary,
    ...all.filter((d) => d.id !== primary.id).sort((a, b) => a.bounds.x - b.bounds.x),
  ];
  return ordered[Math.min(ordered.length - 1, Math.max(0, Math.round(monitorNumber) - 1))] ?? primary;
}

export function computeAnchoredWindowCoords(
  winWidth: number,
  winHeight: number,
  placement: HudWindowPlacement,
  opts: { topRightExtraY?: number } = {}
): { x: number; y: number; align: 'start' | 'center' | 'end' } {
  const disp = resolveDisplayByNumber(placement.monitor);
  const wa = disp.workArea;
  const marginX = 14;
  const marginY = 14;
  const pos: HudAnchorPosition = placement.position || 'top-right';

  const align: 'start' | 'center' | 'end' =
    pos === 'top-left' || pos === 'bottom-left'
      ? 'start'
      : pos === 'top-center' || pos === 'bottom-center' || pos === 'center'
        ? 'center'
        : 'end';

  // Exact pixel override when user/AI gave x & y
  if (typeof placement.x === 'number' && typeof placement.y === 'number') {
    const cx = Math.max(wa.x, Math.min(wa.x + wa.width - winWidth, Math.round(wa.x + placement.x)));
    const cy = Math.max(wa.y, Math.min(wa.y + wa.height - winHeight, Math.round(wa.y + placement.y)));
    return { x: cx, y: cy, align };
  }

  let x = wa.x + wa.width - winWidth - marginX;
  let y = wa.y + 42 + (opts.topRightExtraY || 0);

  if (pos === 'top-left') {
    x = wa.x + marginX;
    y = wa.y + marginY + (opts.topRightExtraY ? 60 : 0);
  } else if (pos === 'top-center') {
    x = wa.x + Math.round((wa.width - winWidth) / 2);
    y = wa.y + marginY + (opts.topRightExtraY ? 60 : 0);
  } else if (pos === 'bottom-right') {
    x = wa.x + wa.width - winWidth - marginX;
    y = wa.y + wa.height - winHeight - marginY - (opts.topRightExtraY ? 60 : 0);
  } else if (pos === 'bottom-left') {
    x = wa.x + marginX;
    y = wa.y + wa.height - winHeight - marginY - (opts.topRightExtraY ? 60 : 0);
  } else if (pos === 'bottom-center') {
    x = wa.x + Math.round((wa.width - winWidth) / 2);
    y = wa.y + wa.height - winHeight - marginY - (opts.topRightExtraY ? 60 : 0);
  } else if (pos === 'center') {
    x = wa.x + Math.round((wa.width - winWidth) / 2);
    y = wa.y + Math.round((wa.height - winHeight) / 2);
  }

  return { x: Math.round(x), y: Math.round(y), align };
}

/**
 * Captures a real webcam snapshot using an offscreen Electron BrowserWindow (getUserMedia),
 * falling back cleanly to a live desktop screenshot if no webcam hardware is connected.
 */
export async function captureWebcamOrScreen(): Promise<{ imageDataUrl: string; source: 'webcam' | 'screen' }> {
  // 1. Try real webcam via hidden Electron BrowserWindow
  let camWin: BrowserWindow | null = null;
  try {
    camWin = new BrowserWindow({
      width: 640,
      height: 480,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const captureHtml = `<!doctype html><html><body><script>
      window.__snap = async () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return '';
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
        try {
          const video = document.createElement('video');
          video.srcObject = stream;
          video.muted = true;
          await video.play();
          await new Promise(r => setTimeout(r, 380));
          const c = document.createElement('canvas');
          c.width = video.videoWidth || 640;
          c.height = video.videoHeight || 480;
          c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
          return c.toDataURL('image/jpeg', 0.78);
        } finally {
          stream.getTracks().forEach(t => t.stop());
        }
      };
    </script></body></html>`;
    await camWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(captureHtml)}`);
    const dataUrl = await Promise.race<string>([
      camWin.webContents.executeJavaScript('window.__snap()').catch(() => ''),
      new Promise<string>((resolve) => setTimeout(() => resolve(''), 4500)),
    ]);
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
      return { imageDataUrl: dataUrl, source: 'webcam' };
    }
  } catch {
    // fallback to screen capture
  } finally {
    if (camWin && !camWin.isDestroyed()) {
      camWin.destroy();
    }
  }

  // 2. Fallback: live primary screen snapshot
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 960, height: 540 },
  });
  const src = sources[0];
  if (!src) {
    throw new Error('لا توجد كاميرا أو شاشة متاحة للتصوير');
  }
  const jpg = src.thumbnail.toJPEG(76);
  return {
    imageDataUrl: `data:image/jpeg;base64,${jpg.toString('base64')}`,
    source: 'screen',
  };
}

interface HudBriefCache {
  tasks: Array<{ title: string; time: string }>;
  files: string[];
  guardArmed: boolean;
}

export class JarvisOverlayHud {
  private win: BrowserWindow | null = null;
  private ready = false;
  private visible = false;
  private metricsTimer: NodeJS.Timeout | null = null;
  private briefTimer: NodeJS.Timeout | null = null;
  private prevCpu: { idle: number; total: number } | null = null;
  private prevNet: { rx: number; tx: number; ts: number } | null = null;
  private briefCache: HudBriefCache = { tasks: [], files: [], guardArmed: false };
  private placement: HudWindowPlacement = {
    position: 'top-right',
    monitor: 1,
    opacity: 1,
    alwaysOnTop: true,
    title: 'لوحة جسر',
    buttons: ['work', 'gaming', 'away', 'sleep'],
  };

  constructor(
    private serverClient: ServerClient,
    private onRunSceneSlug: (slug: string) => void,
    initialPlacement?: HudWindowPlacement,
    private onUpdateHudConfig?: (patch: Partial<HudWindowPlacement>) => void
  ) {
    if (initialPlacement) this.placement = { ...this.placement, ...initialPlacement };
  }

  applyPlacement(next: HudWindowPlacement) {
    this.placement = { ...this.placement, ...next };
    if (this.win && !this.win.isDestroyed()) {
      this.reposition();
      if (typeof this.placement.opacity === 'number') {
        this.win.setOpacity(Math.max(0.25, Math.min(1, this.placement.opacity)));
      }
      if (typeof this.placement.alwaysOnTop === 'boolean') {
        this.win.setAlwaysOnTop(this.placement.alwaysOnTop, 'floating');
      }
      if (this.ready) {
        void this.pushMetrics();
      }
    }
  }

  isVisible() {
    return this.visible && Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  setGuardArmed(armed: boolean) {
    this.briefCache.guardArmed = armed;
    if (this.isVisible()) void this.pushMetrics();
  }

  toggle(force?: boolean): boolean {
    const next = force !== undefined ? force : !this.isVisible();
    if (next) {
      this.show();
    } else {
      this.hide();
    }
    return next;
  }

  show() {
    this.visible = true;
    if (!this.win || this.win.isDestroyed()) {
      this.createWindow();
    } else {
      this.reposition();
      this.win.showInactive();
      void this.pushMetrics();
    }
    this.startTimers();
  }

  hide() {
    this.visible = false;
    this.stopTimers();
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
    }
  }

  dispose() {
    this.stopTimers();
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
      this.win = null;
    }
  }

  reposition() {
    if (!this.win || this.win.isDestroyed()) return;
    const [w, h] = this.win.getSize();
    const { x, y } = computeAnchoredWindowCoords(w, h, this.placement, { topRightExtraY: 50 });
    this.win.setPosition(x, y, false);
  }

  private startTimers() {
    this.stopTimers();
    void this.refreshBriefing();
    void this.pushMetrics();
    this.metricsTimer = setInterval(() => void this.pushMetrics(), 2500);
    this.briefTimer = setInterval(() => void this.refreshBriefing(), 60_000);
  }

  private stopTimers() {
    if (this.metricsTimer) clearInterval(this.metricsTimer);
    if (this.briefTimer) clearInterval(this.briefTimer);
    this.metricsTimer = null;
    this.briefTimer = null;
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
      return 12;
    }
    const dIdle = idle - this.prevCpu.idle;
    const dTotal = total - this.prevCpu.total;
    this.prevCpu = { idle, total };
    if (dTotal <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
  }

  private async sampleNetKbps(): Promise<{ rxKb: number; txKb: number }> {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$s=Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Measure-Object -Property ReceivedBytes,SentBytes -Sum; "$($s[0].Sum),$($s[1].Sum)"',
        ],
        { timeout: 1800, windowsHide: true }
      );
      const [rxStr, txStr] = stdout.trim().split(',');
      const rx = Number(rxStr || 0);
      const tx = Number(txStr || 0);
      const now = Date.now();
      if (!this.prevNet || now <= this.prevNet.ts) {
        this.prevNet = { rx, tx, ts: now };
        return { rxKb: 0, txKb: 0 };
      }
      const dtSec = Math.max(0.5, (now - this.prevNet.ts) / 1000);
      const rxKb = Math.max(0, Math.round((rx - this.prevNet.rx) / 1024 / dtSec));
      const txKb = Math.max(0, Math.round((tx - this.prevNet.tx) / 1024 / dtSec));
      this.prevNet = { rx, tx, ts: now };
      return { rxKb, txKb };
    } catch {
      return { rxKb: 0, txKb: 0 };
    }
  }

  private async refreshBriefing() {
    if (!this.serverClient.isConnected()) return;
    try {
      const b = (await this.serverClient.authFetch('/api/briefing')) as {
        agenda?: { items?: Array<{ title: string; startTimeAr?: string | null; status: string }> };
        recentFiles?: Array<{ name: string }>;
      };
      this.briefCache.tasks = (b.agenda?.items || [])
        .filter((t) => t.status === 'todo')
        .slice(0, 3)
        .map((t) => ({ title: t.title, time: t.startTimeAr || 'مرنة' }));
      this.briefCache.files = (b.recentFiles || []).slice(0, 3).map((f) => f.name);
    } catch {
      // ignore
    }
  }

  private async pushMetrics() {
    if (!this.win || this.win.isDestroyed() || !this.ready || !this.visible) return;
    const cpuPct = this.sampleCpuPct();
    const totalGb = os.totalmem() / 1024 ** 3;
    const usedGb = (os.totalmem() - os.freemem()) / 1024 ** 3;
    const ramPct = Math.round((usedGb / totalGb) * 100);
    const net = await this.sampleNetKbps();

    const labelMap: Record<string, string> = {
      work: 'وضع الشغل',
      gaming: 'وضع اللعب',
      away: 'حماية وقفل',
      sleep: 'وضع النوم',
    };
    const rawBtns =
      Array.isArray(this.placement.buttons) && this.placement.buttons.length > 0
        ? this.placement.buttons
        : ['work', 'gaming', 'away', 'sleep'];
    const buttons = rawBtns.map((slug) => ({
      slug,
      label: labelMap[slug] || slug,
    }));

    const payload = {
      title: (this.placement.title || 'لوحة جسر').trim() || 'لوحة جسر',
      buttons,
      cpuPct,
      ramPct,
      ramText: `${usedGb.toFixed(1)} / ${totalGb.toFixed(0)} GB`,
      netText: `↓${net.rxKb} · ↑${net.txKb} KB/s`,
      tasks: this.briefCache.tasks,
      files: this.briefCache.files,
      guardArmed: this.briefCache.guardArmed,
    };

    void this.win.webContents.executeJavaScript(`window.__updateJarvis && window.__updateJarvis(${JSON.stringify(payload)});`).catch(() => {});
  }

  private createWindow() {
    this.ready = false;
    const width = 316;
    const height = 374;
    const { x, y } = computeAnchoredWindowCoords(width, height, this.placement, { topRightExtraY: 50 });

    this.win = new BrowserWindow({
      x,
      y,
      width,
      height,
      frame: false,
      transparent: true,
      alwaysOnTop: this.placement.alwaysOnTop !== false,
      skipTaskbar: true,
      focusable: true,
      resizable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win.setAlwaysOnTop(this.placement.alwaysOnTop !== false, 'floating');
    if (typeof this.placement.opacity === 'number') {
      this.win.setOpacity(Math.max(0.25, Math.min(1, this.placement.opacity)));
    }

    // Interactive scene & customization bridge via console-message (zero preload needed)
    this.win.webContents.on('console-message', (_ev, _level, message) => {
      if (message === '__JISR_HUD_HIDE__') {
        this.hide();
      } else if (message.startsWith('__JISR_HUD_SCENE__:')) {
        const slug = message.slice('__JISR_HUD_SCENE__:'.length).trim();
        if (slug) this.onRunSceneSlug(slug);
      } else if (message.startsWith('__JISR_HUD_SAVE__:')) {
        try {
          const parsed = JSON.parse(message.slice('__JISR_HUD_SAVE__:'.length)) as {
            title?: string;
            buttons?: string[];
          };
          const patch: Partial<HudWindowPlacement> = {};
          if (typeof parsed.title === 'string' && parsed.title.trim()) {
            patch.title = parsed.title.trim().slice(0, 40);
          }
          if (Array.isArray(parsed.buttons) && parsed.buttons.length > 0) {
            patch.buttons = parsed.buttons.map((b) => String(b).trim()).filter(Boolean).slice(0, 6);
          }
          this.placement = { ...this.placement, ...patch };
          this.onUpdateHudConfig?.(patch);
          void this.pushMetrics();
        } catch {
          // ignore malformed save payload
        }
      }
    });

    const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"/><style>
      *{box-sizing:border-box;margin:0;padding:0;font-family:"Segoe UI","IBM Plex Sans Arabic",sans-serif;user-select:none;}
      html,body{width:100%;height:100%;background:transparent;overflow:hidden;padding:4px;}
      .hud{
        width:100%;height:100%;border-radius:22px;padding:13px 14px;
        background:linear-gradient(155deg,rgba(11,18,34,0.88),rgba(6,11,22,0.94));
        border:1px solid rgba(100,210,255,0.34);
        box-shadow:0 16px 40px rgba(0,0,0,0.52),0 0 24px rgba(10,132,255,0.18),inset 0 1px 0 rgba(255,255,255,0.18);
        color:#eef6ff;display:flex;flex-direction:column;gap:9px;
      }
      .top{display:flex;align-items:center;justify-content:space-between;gap:6px;-webkit-app-region:drag;}
      .brand{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;letter-spacing:0.01em;min-width:0;flex:1;}
      .brand-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .title-input{-webkit-app-region:no-drag;user-select:text;width:130px;padding:2px 7px;border-radius:8px;border:1px solid rgba(100,210,255,0.55);background:rgba(255,255,255,0.10);color:#fff;font-size:12px;font-weight:700;outline:none;display:none;}
      .hud.editing .brand-title{display:none;}
      .hud.editing .title-input{display:inline-block;}
      .dot{width:8px;height:8px;border-radius:999px;flex-shrink:0;background:#38bdf8;box-shadow:0 0 10px #38bdf8;}
      .guard-pill{font-size:10px;font-weight:700;padding:2px 8px;border-radius:999px;background:rgba(52,211,153,0.16);color:#6ee7b7;border:0.5px solid rgba(52,211,153,0.4);flex-shrink:0;}
      .guard-pill.armed{background:rgba(248,113,113,0.2);color:#fca5a5;border-color:rgba(248,113,113,0.5);}
      .icon-btn{-webkit-app-region:no-drag;border:none;background:rgba(255,255,255,0.09);color:#cfe4ff;width:22px;height:22px;border-radius:999px;cursor:pointer;font-size:11.5px;display:grid;place-items:center;flex-shrink:0;}
      .icon-btn:hover{background:rgba(56,189,248,0.28);color:#fff;}
      .hud.editing .edit-btn{background:rgba(52,211,153,0.28);color:#6ee7b7;}
      .gauges{display:flex;flex-direction:column;gap:6px;background:rgba(255,255,255,0.04);padding:8px 10px;border-radius:14px;border:0.5px solid rgba(255,255,255,0.09);}
      .g-row{display:flex;align-items:center;justify-content:space-between;font-size:11px;margin-bottom:3px;}
      .bar{height:5px;border-radius:999px;background:rgba(255,255,255,0.11);overflow:hidden;}
      .fill{height:100%;border-radius:999px;background:linear-gradient(90deg,#0a84ff,#64d2ff);transition:width 350ms ease;}
      .fill.ram{background:linear-gradient(90deg,#6366f1,#a78bfa);}
      .net{font-size:10.5px;color:#93c5fd;display:flex;justify-content:space-between;direction:ltr;}
      .sec-title{font-size:10.5px;font-weight:700;color:rgba(191,219,254,0.75);margin-bottom:4px;display:flex;justify-content:space-between;}
      .list{display:flex;flex-direction:column;gap:4px;font-size:11px;}
      .item{display:flex;justify-content:space-between;gap:6px;padding:4px 8px;border-radius:9px;background:rgba(255,255,255,0.04);}
      .trunc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .scenes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-top:auto;}
      .sc-cell{display:flex;align-items:center;gap:4px;-webkit-app-region:no-drag;}
      .sc-btn{
        flex:1;min-width:0;cursor:pointer;border:0.5px solid rgba(100,210,255,0.3);
        background:rgba(56,189,248,0.12);color:#e0f2fe;border-radius:10px;
        padding:6px 5px;font-size:10.5px;font-weight:700;transition:all 140ms ease;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      }
      .sc-btn:hover{background:rgba(56,189,248,0.28);transform:translateY(-1px);}
      .mv-btn{display:none;width:18px;height:24px;border-radius:7px;border:0.5px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#e0f2fe;font-size:10px;cursor:pointer;flex-shrink:0;}
      .mv-btn:hover{background:rgba(56,189,248,0.34);}
      .hud.editing .mv-btn{display:inline-grid;place-items:center;}
      .edit-hint{display:none;font-size:10px;color:#7dd3fc;text-align:center;}
      .hud.editing .edit-hint{display:block;}
    </style></head><body>
      <div id="hud" class="hud">
        <div class="top">
          <div class="brand">
            <span class="dot"></span>
            <span id="hudTitle" class="brand-title">لوحة جسر</span>
            <input id="titleInput" class="title-input" type="text" maxlength="40" value="لوحة جسر" />
          </div>
          <div style="display:flex;align-items:center;gap:5px;">
            <span id="guard" class="guard-pill">مستقر</span>
            <button id="editBtn" class="icon-btn edit-btn" onclick="window.__toggleEdit()" title="تعديل الاسم وترتيب الأزرار">✎</button>
            <button class="icon-btn" onclick="console.log('__JISR_HUD_HIDE__')" title="إخفاء">×</button>
          </div>
        </div>

        <div class="gauges">
          <div>
            <div class="g-row"><span>المعالج CPU</span><strong id="cpuVal">0%</strong></div>
            <div class="bar"><div id="cpuBar" class="fill" style="width:0%"></div></div>
          </div>
          <div>
            <div class="g-row"><span>الذاكرة RAM</span><strong id="ramVal">0%</strong></div>
            <div class="bar"><div id="ramBar" class="fill ram" style="width:0%"></div></div>
          </div>
          <div class="net"><span id="netVal">↓0 · ↑0 KB/s</span><span id="ramGb"></span></div>
        </div>

        <div>
          <div class="sec-title"><span>المهام القادمة</span></div>
          <div id="tasks" class="list"><div class="item"><span style="opacity:.6">لا توجد مهام متبقية اليوم</span></div></div>
        </div>

        <div>
          <div class="sec-title"><span>آخر الملفات</span></div>
          <div id="files" class="list"><div class="item"><span style="opacity:.6">لا توجد ملفات حديثة</span></div></div>
        </div>

        <div class="edit-hint">عدّل الاسم أو حرّك الأزرار ثم اضغط ✓ للحفظ</div>
        <div id="scenes" class="scenes"></div>
      </div>
      <script>
        window.__editing = false;
        window.__curButtons = [];
        window.__curTitle = 'لوحة جسر';

        window.__renderButtons = function(){
          var wrap = document.getElementById('scenes');
          wrap.innerHTML = window.__curButtons.map(function(b, idx){
            var safeLbl = (b.label || b.slug).replace(/</g,'&lt;');
            return '<div class="sc-cell">'
              + '<button class="mv-btn" onclick="window.__moveBtn(' + idx + ',-1)" title="تقديم">→</button>'
              + '<button class="sc-btn" onclick="window.__onBtnClick(\\'' + b.slug.replace(/'/g,'') + '\\')">' + safeLbl + '</button>'
              + '<button class="mv-btn" onclick="window.__moveBtn(' + idx + ',1)" title="تأخير">←</button>'
              + '</div>';
          }).join('');
        };

        window.__onBtnClick = function(slug){
          if (window.__editing) return;
          console.log('__JISR_HUD_SCENE__:' + slug);
        };

        window.__moveBtn = function(idx, delta){
          var next = idx + delta;
          if (next < 0 || next >= window.__curButtons.length) return;
          var arr = window.__curButtons.slice();
          var tmp = arr[idx]; arr[idx] = arr[next]; arr[next] = tmp;
          window.__curButtons = arr;
          window.__renderButtons();
        };

        window.__toggleEdit = function(){
          var hud = document.getElementById('hud');
          var btn = document.getElementById('editBtn');
          var inp = document.getElementById('titleInput');
          if (!window.__editing) {
            window.__editing = true;
            hud.classList.add('editing');
            btn.textContent = '✓';
            inp.value = window.__curTitle;
            inp.focus();
          } else {
            window.__editing = false;
            hud.classList.remove('editing');
            btn.textContent = '✎';
            var nextTitle = (inp.value || '').trim() || 'لوحة جسر';
            window.__curTitle = nextTitle;
            document.getElementById('hudTitle').textContent = nextTitle;
            console.log('__JISR_HUD_SAVE__:' + JSON.stringify({
              title: nextTitle,
              buttons: window.__curButtons.map(function(b){ return b.slug; })
            }));
          }
        };

        window.__updateJarvis = function(d){
          if (!window.__editing) {
            window.__curTitle = d.title || 'لوحة جسر';
            document.getElementById('hudTitle').textContent = window.__curTitle;
            document.getElementById('titleInput').value = window.__curTitle;
            if (Array.isArray(d.buttons)) {
              window.__curButtons = d.buttons;
              window.__renderButtons();
            }
          }
          document.getElementById('cpuVal').textContent = d.cpuPct + '%';
          document.getElementById('cpuBar').style.width = d.cpuPct + '%';
          document.getElementById('ramVal').textContent = d.ramPct + '%';
          document.getElementById('ramBar').style.width = d.ramPct + '%';
          document.getElementById('ramGb').textContent = d.ramText || '';
          document.getElementById('netVal').textContent = d.netText || '';
          var g = document.getElementById('guard');
          g.textContent = d.guardArmed ? 'حماية مفعّلة' : 'مستقر';
          g.className = 'guard-pill' + (d.guardArmed ? ' armed' : '');
          var tEl = document.getElementById('tasks');
          if (d.tasks && d.tasks.length) {
            tEl.innerHTML = d.tasks.map(function(t){
              return '<div class="item"><span class="trunc">' + t.title.replace(/</g,'&lt;') + '</span><span style="opacity:.7;flex-shrink:0">' + (t.time||'') + '</span></div>';
            }).join('');
          } else {
            tEl.innerHTML = '<div class="item"><span style="opacity:.6">لا توجد مهام متبقية اليوم</span></div>';
          }
          var fEl = document.getElementById('files');
          if (d.files && d.files.length) {
            fEl.innerHTML = d.files.map(function(f){
              return '<div class="item"><span class="trunc">' + f.replace(/</g,'&lt;') + '</span></div>';
            }).join('');
          } else {
            fEl.innerHTML = '<div class="item"><span style="opacity:.6">لا توجد ملفات حديثة</span></div>';
          }
        };
      </script>
    </body></html>`;

    void this.win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    this.win.webContents.once('did-finish-load', () => {
      this.ready = true;
      if (this.visible && this.win && !this.win.isDestroyed()) {
        this.reposition();
        this.win.showInactive();
        void this.pushMetrics();
      }
    });
  }
}

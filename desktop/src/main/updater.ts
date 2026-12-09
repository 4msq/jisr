import { app, Notification } from 'electron';
import { autoUpdater } from 'electron-updater';

export type UpdatePhase =
  | 'idle'
  | 'dev'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateState {
  version: string;
  phase: UpdatePhase;
  message: string;
  availableVersion?: string;
  percent?: number;
  lastCheckedAt?: string;
}

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

export class AppUpdaterController {
  private state: UpdateState;
  private timer: NodeJS.Timeout | null = null;
  private readonly onChange: (st: UpdateState) => void;

  constructor(onChange: (st: UpdateState) => void) {
    this.onChange = onChange;
    this.state = {
      version: app.getVersion(),
      phase: app.isPackaged ? 'idle' : 'dev',
      message: app.isPackaged
        ? 'التحديثات التلقائية مفعّلة'
        : 'وضع التطوير — التحديث التلقائي يعمل في النسخة المثبّتة فقط',
    };
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    this.onChange(this.getState());
  }

  start(): void {
    if (!app.isPackaged) {
      this.onChange(this.getState());
      return;
    }

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      this.setState({
        phase: 'checking',
        message: 'جارٍ التحقق من وجود تحديثات…',
        lastCheckedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('update-available', (info) => {
      this.setState({
        phase: 'available',
        availableVersion: info.version,
        message: `يتوفر تحديث جديد (${info.version}) — جارٍ التحميل…`,
      });
    });

    autoUpdater.on('update-not-available', () => {
      this.setState({
        phase: 'not-available',
        message: 'أنت على أحدث إصدار من جسر',
        lastCheckedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('download-progress', (prog) => {
      const pct = Math.round(prog.percent || 0);
      this.setState({
        phase: 'downloading',
        percent: pct,
        message: `جارٍ تحميل تحديث… ${pct}%`,
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      this.setState({
        phase: 'downloaded',
        availableVersion: info.version,
        percent: 100,
        message: `التحديث (${info.version}) جاهز — أعد التشغيل للتثبيت`,
      });
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: 'جسر — التحديث جاهز',
            body: `تم تنزيل الإصدار ${info.version}. أعد تشغيل جسر لتثبيت التحديث.`,
          }).show();
        }
      } catch {
        // ignore
      }
    });

    autoUpdater.on('error', (err) => {
      this.setState({
        phase: 'error',
        message: `تعذّر التحقق من التحديثات: ${err?.message || 'خطأ غير معروف'}`,
        lastCheckedAt: new Date().toISOString(),
      });
    });

    // Check shortly after startup, then every 4 hours
    setTimeout(() => {
      void this.checkNow();
    }, 15_000);

    this.timer = setInterval(() => {
      void this.checkNow();
    }, FOUR_HOURS_MS);
  }

  async checkNow(): Promise<UpdateState> {
    if (!app.isPackaged) {
      this.setState({
        phase: 'dev',
        message: 'وضع التطوير — التحديث التلقائي يعمل في النسخة المثبّتة فقط',
        lastCheckedAt: new Date().toISOString(),
      });
      return this.getState();
    }
    try {
      await autoUpdater.checkForUpdatesAndNotify();
    } catch (err) {
      this.setState({
        phase: 'error',
        message: `تعذّر التحقق من التحديثات: ${err instanceof Error ? err.message : 'خطأ غير معروف'}`,
        lastCheckedAt: new Date().toISOString(),
      });
    }
    return this.getState();
  }

  quitAndInstall(): boolean {
    if (!app.isPackaged || this.state.phase !== 'downloaded') {
      return false;
    }
    autoUpdater.quitAndInstall(false, true);
    return true;
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

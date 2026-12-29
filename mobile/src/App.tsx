import React, { useEffect } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { HomePage } from './routes/Home';
import { ComputerPage } from './routes/Computer';
import { FilesPage } from './routes/Files';
import { TasksPage } from './routes/Tasks';
import { AssistantPage } from './routes/Assistant';
import { PairPage } from './routes/Pair';
import { SettingsPage } from './routes/Settings';
import { PhoneSetupPage } from './routes/PhoneSetup';
import { CallLogPage } from './routes/CallLog';
import { SaduDashboardPage } from './routes/SaduDashboard';
import { BudgetPage } from './routes/Budget';
import { resolveApiUrl } from './lib/api';

const APP_VERSION_KEY = 'jisr_seen_app_version_v2';

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || 'حدث خطأ غير متوقع في الواجهة' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          dir="rtl"
          style={{
            minHeight: '100dvh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '14px',
            padding: '24px',
            textAlign: 'center',
            background: '#050816',
            color: '#f8fafc',
            fontFamily: 'system-ui, -apple-system, sans-serif',
          }}
        >
          <div style={{ fontSize: '20px', fontWeight: 700 }}>حدث خلل مؤقت في واجهة جسر</div>
          <div style={{ fontSize: '13px', opacity: 0.75, maxWidth: '340px' }}>{this.state.message}</div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: '10px 22px',
              borderRadius: '14px',
              border: 'none',
              background: '#2563eb',
              color: '#fff',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            إعادة تحميل جسر
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export const App: React.FC = () => {
  // Automatically pick up new builds served on the single permanent URL without ever losing pairing
  useEffect(() => {
    let checking = false;
    let reloading = false;
    const triggerFreshReload = async () => {
      if (reloading) return;
      reloading = true;
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k).catch(() => {})));
        }
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          await Promise.all(regs.map((r) => r.update().catch(() => {})));
        }
      } catch {
        // ignore
      }
      window.location.reload();
    };

    const checkVersion = async () => {
      if (checking || reloading) return;
      checking = true;
      try {
        const res = await fetch(resolveApiUrl('/api/health'), { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { appVersion?: string };
        const serverVer = data.appVersion;
        if (!serverVer || serverVer === 'dev') return;
        const prev = localStorage.getItem(APP_VERSION_KEY);
        if (!prev) {
          localStorage.setItem(APP_VERSION_KEY, serverVer);
        } else if (prev !== serverVer) {
          localStorage.setItem(APP_VERSION_KEY, serverVer);
          await triggerFreshReload();
        }
      } catch {
        // ignore offline
      } finally {
        checking = false;
      }
    };

    const onSwMessage = (ev: MessageEvent) => {
      if (ev.data && (ev.data as { type?: string }).type === 'JISR_SW_ACTIVATED') {
        void checkVersion();
      }
    };
    // First install also fires controllerchange (uncontrolled -> controlled); only an update needs a reload.
    let hadController = 'serviceWorker' in navigator && Boolean(navigator.serviceWorker.controller);
    const onControllerChange = () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      void triggerFreshReload();
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    }

    void checkVersion();
    const onVis = () => {
      if (document.visibilityState === 'visible') void checkVersion();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      }
    };
  }, []);

  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <AppShell>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/computer" element={<ComputerPage />} />
            <Route path="/files" element={<FilesPage />} />
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/assistant" element={<AssistantPage />} />
            <Route path="/pair" element={<PairPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/phone-setup" element={<PhoneSetupPage />} />
            <Route path="/calls" element={<CallLogPage />} />
            <Route path="/sadu" element={<SaduDashboardPage />} />
            <Route path="/budget" element={<BudgetPage />} />
          </Routes>
        </AppShell>
      </BrowserRouter>
    </AppErrorBoundary>
  );
};

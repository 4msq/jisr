interface SwClient {
  url: string;
  postMessage: (msg: unknown) => void;
  navigate?: (url: string) => Promise<unknown>;
  focus?: () => Promise<unknown>;
}

interface SwScope {
  location: Location;
  skipWaiting: () => Promise<void>;
  clients: {
    claim: () => Promise<void>;
    matchAll: (opts?: { type?: string; includeUncontrolled?: boolean }) => Promise<SwClient[]>;
    openWindow: (url: string) => Promise<unknown>;
  };
  registration: {
    showNotification: (title: string, opts?: NotificationOptions) => Promise<void>;
  };
  addEventListener: (type: string, listener: (event: SwEvent) => void) => void;
}

interface SwEvent {
  request?: Request;
  data?: { json?: () => unknown; text?: () => string };
  notification?: { close: () => void; data?: { url?: string } };
  waitUntil?: (p: Promise<unknown>) => void;
  respondWith?: (r: Promise<Response> | Response) => void;
}

const sw = globalThis as unknown as SwScope;
const RUNTIME_CACHE = 'jisr-runtime-v3';

sw.addEventListener('install', () => {
  void sw.skipWaiting();
});

sw.addEventListener('activate', (event) => {
  event.waitUntil?.(
    (async () => {
      // Wipe ALL legacy Workbox precache & stale caches immediately so iOS PWA never stays stuck on old UI
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== RUNTIME_CACHE).map((k) => caches.delete(k)));
      // Only pages an older worker already controlled need reloading; a first visit is already fresh.
      const updatedClients = await sw.clients.matchAll({ type: 'window' });
      await sw.clients.claim();
      for (const client of updatedClients) {
        try {
          client.postMessage({ type: 'JISR_SW_ACTIVATED' });
          if (typeof client.navigate === 'function') {
            await client.navigate(client.url);
          }
        } catch {
          // ignore
        }
      }
    })()
  );
});

sw.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== sw.location.origin) return;

  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/ws') ||
    url.pathname.startsWith('/webhooks/') ||
    url.pathname.startsWith('/dev/') ||
    url.pathname.startsWith('/install/') ||
    url.pathname.startsWith('/sadu-proxy/')
  ) {
    return;
  }

  // Always Network-First (with no-store for HTML/navigation) so updates on the permanent IP link land IMMEDIATELY!
  const isNavOrHtml = req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html');
  event.respondWith?.(
    (async () => {
      try {
        const netRes = await fetch(isNavOrHtml ? new Request(req, { cache: 'no-store' }) : req);
        if (netRes && netRes.ok) {
          const cache = await caches.open(RUNTIME_CACHE);
          void cache.put(req, netRes.clone());
        }
        return netRes;
      } catch {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (isNavOrHtml) {
          const fallback = await caches.match('/');
          if (fallback) return fallback;
        }
        throw new Error('Offline and not cached');
      }
    })()
  );
});

sw.addEventListener('push', (event) => {
  const data = ((): { title?: string; body?: string; url?: string; tag?: string; vibrate?: number[] } => {
    try {
      const parsed = event.data?.json?.() as
        | { title?: string; body?: string; url?: string; tag?: string; vibrate?: number[] }
        | undefined;
      return parsed || { title: 'جسر', body: '' };
    } catch {
      return { title: 'جسر', body: event.data?.text?.() || '' };
    }
  })();
  event.waitUntil?.(
    sw.registration.showNotification(data.title || 'جسر', {
      body: data.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      ...(data.tag ? { tag: data.tag, renotify: true } : {}),
      requireInteraction: true,
      ...(Array.isArray(data.vibrate) ? { vibrate: data.vibrate } : {}),
      data: { url: data.url || '/' },
    } as NotificationOptions)
  );
});

sw.addEventListener('notificationclick', (event) => {
  event.notification?.close();
  const targetUrl = event.notification?.data?.url || '/';
  event.waitUntil?.(
    (async () => {
      const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = clients.find((c) => c.url.startsWith(sw.location.origin));
      if (existing) {
        try {
          const parsed = new URL(targetUrl, sw.location.origin);
          if (parsed.searchParams.get('autocall') === '1') {
            existing.postMessage({
              type: 'JISR_INCOMING_CALL',
              topic: parsed.searchParams.get('topic') || 'لديك تنبيه مهم من جسر',
              reason: parsed.searchParams.get('reason') || 'reminder',
            });
          } else if (typeof existing.navigate === 'function') {
            await existing.navigate(targetUrl);
          }
          if (typeof existing.focus === 'function') {
            await existing.focus();
          }
          return;
        } catch {
          // fallback to openWindow
        }
      }
      await sw.clients.openWindow(targetUrl);
    })()
  );
});

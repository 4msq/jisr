import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';

const PROXY_PREFIX = '/sadu-proxy';
const COOKIE_NAME = 'jisr_sadu_proxy';
const SESSION_FILE = path.join(DATA_DIR, 'sadu-session.json');
const CONFIG_FILE = path.join(DATA_DIR, 'sadu-config.json');
const SECRET_FILE = path.join(DATA_DIR, 'sadu-proxy-secret.txt');

function getOrCreateProxySecret(): string {
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch {
    // regenerate
  }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, secret, 'utf8');
  } catch {
    // in-memory fallback
  }
  return secret;
}

function mintProxyCookieValue(secret: string): string {
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', secret).update(ts).digest('hex');
  return `${ts}.${sig}`;
}

function verifyProxyCookie(cookieHeader: string | undefined, secret: string): boolean {
  if (!cookieHeader) return false;
  const parts = cookieHeader.split(';').map((p) => p.trim());
  const match = parts.find((p) => p.startsWith(`${COOKIE_NAME}=`));
  if (!match) return false;
  const raw = decodeURIComponent(match.slice(COOKIE_NAME.length + 1));
  const [ts, sig] = raw.split('.');
  if (!ts || !sig) return false;
  const expected = crypto.createHmac('sha256', secret).update(ts).digest('hex');
  if (sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function loadSavedDashboardUrl(): string | null {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as { dashboardUrl?: string };
      if (typeof parsed.dashboardUrl === 'string' && /^https?:\/\/.+/.test(parsed.dashboardUrl.trim())) {
        return parsed.dashboardUrl.trim();
      }
    }
  } catch {
    // ignore
  }
  const fromEnv = (process.env.SADU_DASHBOARD_URL || '').trim();
  return /^https?:\/\/.+/.test(fromEnv) ? fromEnv : null;
}

function saveDashboardUrl(url: string | null): void {
  try {
    if (!url) {
      if (fs.existsSync(CONFIG_FILE)) fs.unlinkSync(CONFIG_FILE);
      return;
    }
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(
      CONFIG_FILE,
      JSON.stringify({ dashboardUrl: url.trim(), updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch {
    // ignore
  }
}

function parseSavedTarget(): { origin: string; startPath: string; fullUrl: string } | null {
  const raw = loadSavedDashboardUrl();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return {
      origin: u.origin,
      startPath: `${u.pathname || '/'}${u.search || ''}`,
      fullUrl: u.toString(),
    };
  } catch {
    return null;
  }
}

function loadSavedSaduStorage(): Record<string, string> {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) as {
        entries?: Record<string, string>;
      };
      if (parsed.entries && typeof parsed.entries === 'object') {
        return parsed.entries;
      }
    }
  } catch {
    // ignore corrupt file
  }
  return {};
}

function saveSaduStorage(entries: Record<string, string>): void {
  try {
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(
      SESSION_FILE,
      JSON.stringify({ entries, updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch {
    // ignore write errors
  }
}

function buildInjectedBridgeScript(upstreamOrigin: string, savedEntries: Record<string, string>): string {
  const serialized = JSON.stringify(savedEntries).replace(/</g, '\\u003c');
  return `<script>
(function(){
  var PREFIX = ${JSON.stringify(PROXY_PREFIX)};
  var UPSTREAM = ${JSON.stringify(upstreamOrigin)};
  var SAVED = ${serialized};
  try {
    var keys = Object.keys(SAVED || {});
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof SAVED[k] === 'string' && !localStorage.getItem(k)) {
        localStorage.setItem(k, SAVED[k]);
      }
    }
  } catch (e) {}

  var syncTimer = null;
  function scheduleSync() {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(function() {
      try {
        var dump = {};
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k) continue;
          if (/sadu|token|auth|owner|sb-|supabase|session|pair/i.test(k)) {
            var v = localStorage.getItem(k);
            if (typeof v === 'string') dump[k] = v;
          }
        }
        origFetch(PREFIX + '/__jisr_session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ entries: dump })
        }).catch(function(){});
      } catch (e) {}
    }, 350);
  }

  try {
    var origSetItem = Storage.prototype.setItem;
    var origRemoveItem = Storage.prototype.removeItem;
    Storage.prototype.setItem = function(k, v) {
      var r = origSetItem.apply(this, arguments);
      if (this === window.localStorage && /sadu|token|auth|owner|sb-|supabase|session|pair/i.test(String(k))) {
        scheduleSync();
      }
      return r;
    };
    Storage.prototype.removeItem = function(k) {
      var r = origRemoveItem.apply(this, arguments);
      if (this === window.localStorage && /sadu|token|auth|owner|sb-|supabase|session|pair/i.test(String(k))) {
        scheduleSync();
      }
      return r;
    };
  } catch (e) {}

  var origFetch = window.fetch.bind(window);
  function rewriteUrl(u) {
    if (typeof u !== 'string') return u;
    if (u.startsWith(PREFIX + '/')) return u;
    if (u.startsWith('/api/') || u.startsWith('/.netlify/') || u.startsWith('/admin/')) {
      return PREFIX + u;
    }
    if (u.startsWith(UPSTREAM + '/')) {
      return PREFIX + u.slice(UPSTREAM.length);
    }
    return u;
  }
  window.fetch = function(input, init) {
    if (typeof input === 'string') {
      return origFetch(rewriteUrl(input), init);
    }
    if (input && typeof Request !== 'undefined' && input instanceof Request) {
      var nextUrl = rewriteUrl(input.url);
      if (nextUrl !== input.url) {
        return origFetch(new Request(nextUrl, input), init);
      }
    }
    return origFetch(input, init);
  };
})();
</script>`;
}

export function registerSaduProxyRoutes(app: FastifyInstance, db: Db) {
  const requireAuth = makeAuthPreHandler(db, false);
  const proxySecret = getOrCreateProxySecret();

  const attachProxyCookie = (req: { protocol: string; headers: Record<string, unknown> }, reply: { header: (k: string, v: string) => unknown }) => {
    const val = mintProxyCookieValue(proxySecret);
    const isHttps =
      req.protocol === 'https' ||
      String(req.headers['x-forwarded-proto'] || '').includes('https');
    const cookieParts = [
      `${COOKIE_NAME}=${encodeURIComponent(val)}`,
      `Path=${PROXY_PREFIX}`,
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=31536000',
      ...(isHttps ? ['Secure'] : []),
    ];
    reply.header('Set-Cookie', cookieParts.join('; '));
  };

  app.post('/api/sadu/cookie', { preHandler: requireAuth }, async (req, reply) => {
    attachProxyCookie(req, reply);
    const target = parseSavedTarget();
    const saved = loadSavedSaduStorage();
    return {
      ok: true,
      configured: Boolean(target),
      dashboardUrl: target?.fullUrl ?? null,
      url: target ? `${PROXY_PREFIX}${target.startPath}` : null,
      hasSavedSession: Object.keys(saved).length > 0,
    };
  });

  app.post('/api/sadu/config', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { url?: string };
    const raw = typeof body.url === 'string' ? body.url.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(raw);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('invalid protocol');
      }
    } catch {
      return reply.code(400).send({ error: 'أدخل رابطًا صحيحًا يبدأ بـ https://' });
    }

    saveDashboardUrl(parsed.toString());
    attachProxyCookie(req, reply);
    return {
      ok: true,
      configured: true,
      dashboardUrl: parsed.toString(),
      url: `${PROXY_PREFIX}${parsed.pathname || '/'}${parsed.search || ''}`,
    };
  });

  app.delete('/api/sadu/config', { preHandler: requireAuth }, async () => {
    saveDashboardUrl(null);
    return { ok: true, configured: false };
  });

  app.post(`${PROXY_PREFIX}/__jisr_session`, async (req, reply) => {
    if (!verifyProxyCookie(req.headers.cookie, proxySecret)) {
      return reply.code(401).send({ error: 'غير مصرح' });
    }
    const body = (req.body || {}) as { entries?: Record<string, string> };
    if (body.entries && typeof body.entries === 'object') {
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.entries)) {
        if (typeof v === 'string' && k.length <= 120 && v.length <= 16_000) {
          clean[k] = v;
        }
      }
      saveSaduStorage(clean);
    }
    return { ok: true };
  });

  app.all(`${PROXY_PREFIX}/*`, async (req, reply) => {
    if (!verifyProxyCookie(req.headers.cookie, proxySecret)) {
      return reply.code(401).type('text/html; charset=utf-8').send(
        '<!doctype html><html lang="ar" dir="rtl"><body style="background:#0b1220;color:#fff;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><p>افتح لوحة سدو من داخل تطبيق جسر.</p></body></html>'
      );
    }

    const target = parseSavedTarget();
    if (!target) {
      return reply.code(404).type('text/html; charset=utf-8').send(
        '<!doctype html><html lang="ar" dir="rtl"><body style="background:#0b1220;color:#fff;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><p>لم يتم إضافة رابط الداشبورد بعد.</p></body></html>'
      );
    }

    const rawUrl = req.raw.url || `${PROXY_PREFIX}${target.startPath}`;
    const subPath = rawUrl.startsWith(PROXY_PREFIX) ? rawUrl.slice(PROXY_PREFIX.length) || target.startPath : target.startPath;
    const upstreamUrl = `${target.origin}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;

    const forwardHeaders: Record<string, string> = {
      'user-agent': String(req.headers['user-agent'] || 'Jisr-Sadu-Bridge/1.0'),
      accept: String(req.headers.accept || '*/*'),
    };
    for (const h of ['authorization', 'x-owner-device', 'content-type', 'accept-language']) {
      const v = req.headers[h];
      if (typeof v === 'string' && v) forwardHeaders[h] = v;
    }

    const method = (req.method || 'GET').toUpperCase();
    let bodyToSend: Uint8Array | string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      if (Buffer.isBuffer(req.body)) {
        bodyToSend = new Uint8Array(req.body);
      } else if (typeof req.body === 'string') {
        bodyToSend = req.body;
      } else if (req.body !== undefined && req.body !== null) {
        bodyToSend = JSON.stringify(req.body);
        if (!forwardHeaders['content-type']) {
          forwardHeaders['content-type'] = 'application/json';
        }
      }
    }

    try {
      const upRes = await fetch(upstreamUrl, {
        method,
        headers: forwardHeaders,
        body: bodyToSend as BodyInit | undefined,
        redirect: 'follow',
      });

      const contentType = upRes.headers.get('content-type') || 'application/octet-stream';
      reply.code(upRes.status);
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'no-store');

      if (contentType.includes('text/html')) {
        let html = await upRes.text();
        html = html
          .replace(/(href|src)=["']\/(admin|assets|favicon|apple-touch-icon)/gi, `$1="${PROXY_PREFIX}/$2`)
          .replace('</head>', `${buildInjectedBridgeScript(target.origin, loadSavedSaduStorage())}\n</head>`);
        return reply.send(html);
      }

      const buf = Buffer.from(await upRes.arrayBuffer());
      return reply.send(buf);
    } catch (err) {
      return reply.code(502).send({
        error: 'تعذّر الاتصال بلوحة سدو حاليًا',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

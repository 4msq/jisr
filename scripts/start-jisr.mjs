import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const useLanOnly = args.has('--lan');
const forceTunnel = args.has('--tunnel');
const verifyOnly = args.has('--verify-only');
const serverOnly = args.has('--server-only');
const startBackground = args.has('--background') || args.has('--hidden');
const keepServerAlive = !verifyOnly && !serverOnly;
const port = Number(process.env.PORT || 3456);

const children = [];
let shuttingDown = false;

function killChildTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) killChildTree(c);
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

function isTailscaleIp(ip) {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function detectTailscaleIp() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal && isTailscaleIp(info.address)) {
        return info.address;
      }
    }
  }
  return null;
}

function detectLanIp() {
  const nets = os.networkInterfaces();
  let fallback = null;
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (
        info.family === 'IPv4' &&
        !info.internal &&
        !info.address.startsWith('169.254.') &&
        !isTailscaleIp(info.address)
      ) {
        if (info.address.startsWith('192.168.') || info.address.startsWith('10.')) {
          return info.address;
        }
        if (!fallback) fallback = info.address;
      }
    }
  }
  return fallback || '127.0.0.1';
}

function findCloudflared() {
  const localBin = path.join(REPO_ROOT, 'tools', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  if (fs.existsSync(localBin)) return localBin;
  return 'cloudflared';
}

function checkRequiredBuilds() {
  const required = [
    path.join(REPO_ROOT, 'server', 'dist', 'index.mjs'),
    path.join(REPO_ROOT, 'mobile', 'dist', 'index.html'),
    path.join(REPO_ROOT, 'desktop', 'dist', 'main', 'index.cjs'),
  ];
  const missing = required.filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    console.error('ملفات البناء غير مكتملة:');
    for (const m of missing) console.error(' -', m);
    console.error('شغّل الأمر التالي أولًا: npm.cmd run build');
    process.exit(1);
  }
}

function httpGetJson(urlStr, allowSelfSigned = false) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(
      urlStr,
      u.protocol === 'https:' && allowSelfSigned ? { rejectUnauthorized: false } : {},
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body));
            } catch {
              resolve(body);
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          }
        });
      }
    );
    req.setTimeout(3500, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
  });
}

async function detectRunningServer() {
  for (const [base, selfSigned] of [
    [`http://127.0.0.1:${port}`, false],
    [`https://127.0.0.1:${port}`, true],
  ]) {
    try {
      const h = await httpGetJson(`${base}/api/health`, selfSigned);
      if (h && h.ok) {
        return {
          localServerBase: base,
          publicUrl: h.publicUrl || base,
          lanUrl: h.lanUrl || '',
          tailscaleUrl: h.tailscaleUrl || '',
          selfSigned,
        };
      }
    } catch {
      // not running on this protocol
    }
  }
  return null;
}

async function waitForHealth(urlStr, allowSelfSigned, timeoutMs = 20_000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const data = await httpGetJson(urlStr, allowSelfSigned);
      if (data && data.ok) return data;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(`تعذّر التحقق من جاهزية الخادم عند ${urlStr}: ${lastErr?.message || 'timeout'}`);
}

function startCloudflareTunnel() {
  const bin = findCloudflared();
  return new Promise((resolve, reject) => {
    let resolved = false;
    const child = spawn(
      bin,
      ['tunnel', '--url', `http://127.0.0.1:${port}`, '--protocol', 'http2', '--no-autoupdate'],
      {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: keepServerAlive,
        windowsHide: true,
      }
    );
    if (!keepServerAlive) {
      children.push(child);
    }

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error('انتهت مهلة انتظار رابط Cloudflare Tunnel'));
      }
    }, 25_000);

    const onChunk = (buf) => {
      const txt = buf.toString();
      const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !resolved) {
        resolved = true;
        clearTimeout(timer);
        if (keepServerAlive) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
        }
        resolve({ url: m[0], child });
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('exit', (code) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        reject(new Error(`توقف cloudflared برمز ${code}`));
      }
    });
  });
}

async function main() {
  checkRequiredBuilds();
  fs.mkdirSync(path.join(REPO_ROOT, 'data'), { recursive: true });

  // Reuse an already-running server instance unless --server-only or --verify-only
  const existing = !serverOnly && !verifyOnly ? await detectRunningServer() : null;

  let publicUrl;
  let lanUrl;
  let tailscaleUrl = '';
  let localServerBase;
  let selfSigned = false;
  let serverChild = null;
  const detectedLanIp = detectLanIp();
  const detectedTailscaleIp = detectTailscaleIp();
  const lanHttpsPort = port + 1;

  if (existing) {
    localServerBase = existing.localServerBase;
    publicUrl = existing.publicUrl;
    lanUrl = existing.lanUrl || `https://${detectedLanIp}:${lanHttpsPort}`;
    tailscaleUrl = existing.tailscaleUrl || (detectedTailscaleIp ? `https://${detectedTailscaleIp}:${lanHttpsPort}` : '');
    selfSigned = existing.selfSigned;
    console.log(`تم الاتصال بالخادم النشط حاليًا: ${publicUrl}`);
  } else {
    if (useLanOnly) {
      selfSigned = true;
      publicUrl = `https://${detectedLanIp}:${port}`;
      lanUrl = publicUrl;
      tailscaleUrl = detectedTailscaleIp ? `https://${detectedTailscaleIp}:${port}` : '';
      localServerBase = `https://127.0.0.1:${port}`;
      console.log(`وضع Wi-Fi المحلي: ${publicUrl}`);
    } else {
      lanUrl = `https://${detectedLanIp}:${lanHttpsPort}`;
      tailscaleUrl = detectedTailscaleIp ? `https://${detectedTailscaleIp}:${lanHttpsPort}` : '';
      // Prefer permanent Tailscale URL over volatile trycloudflare.com quick tunnels unless --tunnel is explicitly requested
      if (tailscaleUrl && !forceTunnel) {
        selfSigned = false;
        publicUrl = tailscaleUrl;
        localServerBase = `http://127.0.0.1:${port}`;
        console.log(`رابط Tailscale الدائم (ثابت بدون انقطاع): ${tailscaleUrl}`);
        console.log(`رابط Wi-Fi المباشر الدائم: ${lanUrl}`);
      } else {
        try {
          console.log('جارٍ إنشاء نفق HTTPS آمن عبر Cloudflare Tunnel (HTTP/2)...');
          const tun = await startCloudflareTunnel();
          publicUrl = tun.url;
          localServerBase = `http://127.0.0.1:${port}`;
          console.log(`رابط الجوال (واي فاي و5G): ${publicUrl}`);
          console.log(`رابط Wi-Fi المباشر الدائم: ${lanUrl}`);
          if (tailscaleUrl) {
            console.log(`رابط Tailscale الدائم: ${tailscaleUrl}`);
          }
        } catch (err) {
          // Keep HTTP on 3456 (for desktop & plain mobileconfig download) and PERMANENT HTTPS on 3457!
          selfSigned = false;
          publicUrl = tailscaleUrl || lanUrl;
          localServerBase = `http://127.0.0.1:${port}`;
          console.warn(`تعذر النفق (${err instanceof Error ? err.message : 'err'}) — الاستمرار على الرابط الدائم: ${publicUrl}`);
        }
      }
    }

    console.log('جارٍ تشغيل خادم جسر...');
    const serverEnv = {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: publicUrl,
      LAN_URL: lanUrl,
      ...(tailscaleUrl ? { TAILSCALE_URL: tailscaleUrl } : {}),
      ...(selfSigned
        ? { DEV_SELF_SIGNED: '1', LAN_HTTPS_PORT: '0' }
        : { DEV_SELF_SIGNED: '0', LAN_HTTPS_PORT: String(lanHttpsPort) }),
    };

    serverChild = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'dist', 'index.mjs')], {
      cwd: REPO_ROOT,
      env: serverEnv,
      stdio: keepServerAlive ? 'ignore' : verifyOnly || serverOnly ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      detached: keepServerAlive,
      windowsHide: true,
    });
    if (keepServerAlive) {
      serverChild.unref();
    } else {
      children.push(serverChild);
    }

    await waitForHealth(`${localServerBase}/api/health`, selfSigned, 15_000);
  }

  if (verifyOnly) {
    const publicHealth = await waitForHealth(`${publicUrl}/api/health`, selfSigned, 20_000);
    console.log('VERIFY_OK', publicUrl, JSON.stringify(publicHealth));
    shutdown(0);
    return;
  }

  if (serverOnly) {
    console.log('LIVE_URL', publicUrl);
    try {
      const publicHealth = await waitForHealth(`${publicUrl}/api/health`, selfSigned, 35_000);
      console.log('LIVE_HEALTH_OK', publicUrl, JSON.stringify(publicHealth));
    } catch (err) {
      console.warn('تنبيه: النفق والخادم يعملان محليًا، وقد يستغرق انتشار DNS بضع ثوانٍ:', err instanceof Error ? err.message : err);
    }
    serverChild?.on('exit', (code) => {
      shutdown(code || 0);
    });
    return;
  }

  const electronExe = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electronArgs = [
    path.join(REPO_ROOT, 'desktop', 'dist', 'main', 'index.cjs'),
    ...(startBackground ? ['--background'] : []),
  ];
  const desktopEnv = {
    ...process.env,
    JISR_SERVER_URL: localServerBase,
    JISR_PUBLIC_URL: publicUrl,
    JISR_LAN_URL: lanUrl,
    ...(tailscaleUrl ? { JISR_TAILSCALE_URL: tailscaleUrl } : {}),
    ...(selfSigned ? { NODE_TLS_REJECT_UNAUTHORIZED: '0' } : {}),
  };

  let desktopCrashRestarts = 0;
  const spawnDesktop = () => {
    let child;
    if (fs.existsSync(electronExe)) {
      child = spawn(electronExe, electronArgs, {
        cwd: REPO_ROOT,
        env: desktopEnv,
        stdio: 'inherit',
        windowsHide: startBackground,
      });
    } else {
      const electronCmd = path.join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
      child = spawn(electronCmd, electronArgs, {
        cwd: REPO_ROOT,
        env: desktopEnv,
        stdio: 'inherit',
        shell: process.platform === 'win32',
        windowsHide: startBackground,
      });
    }
    children.push(child);
    child.on('exit', (code) => {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      if (shuttingDown) return;
      // Exit code 0 (clean quit) or 42 (another instance already running) must NEVER respawn in a loop!
      if (code === 0 || code === 42) {
        process.exit(0);
        return;
      }
      if (startBackground && desktopCrashRestarts < 3) {
        desktopCrashRestarts++;
        setTimeout(() => {
          if (!shuttingDown) spawnDesktop();
        }, 5000);
      } else {
        // Closing/quitting the Desktop UI NEVER kills the detached background server or phone link!
        process.exit(0);
      }
    });
    return child;
  };

  spawnDesktop();

  console.log('');
  console.log('====================================================');
  console.log('  جسر يعمل الآن!');
  console.log(`  رابط الجوال : ${publicUrl}`);
  console.log('  1) اضغط «إنشاء رمز QR للاقتران» من نافذة جسر.');
  console.log('  2) امسح الرمز بكاميرا الجوال وطابق الأرقام الستة.');
  console.log('====================================================');
  console.log('');

  if (!keepServerAlive) {
    serverChild?.on('exit', (code) => {
      if (!shuttingDown) {
        console.error(`توقف الخادم برمز ${code}`);
        shutdown(code || 1);
      }
    });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  shutdown(1);
});

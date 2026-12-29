import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { ensureLanTlsCerts } from './lanCerts.js';
import { prewarmGeminiModels } from './assistant/aiConfig.js';

function startLanHttpsProxy(targetPort: number, listenPort: number) {
  const bundle = ensureLanTlsCerts();
  const tls = { key: bundle.key, cert: bundle.fullChain };
  const proxyServer = https.createServer(tls, (req, res) => {
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          'x-forwarded-proto': 'https',
        },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end('تعذر الوصول للخادم المحلي');
      }
    });
    req.on('error', () => upstream.destroy());
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  });

  // Prevent Node's default 5s HTTP keep-alive timeout from dropping iOS Safari / Tailscale connections
  proxyServer.keepAliveTimeout = 65_000;
  proxyServer.headersTimeout = 70_000;
  proxyServer.requestTimeout = 0;

  proxyServer.on('upgrade', (req, socket, head) => {
    const netSock = socket as net.Socket;
    netSock.setKeepAlive?.(true, 15_000);
    netSock.setNoDelay?.(true);
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      upstream.setKeepAlive(true, 15_000);
      upstream.setNoDelay(true);
      const headerLines: string[] = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      headerLines.push('', '');
      upstream.write(headerLines.join('\r\n'));
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => {
      if (!socket.destroyed) socket.destroy();
    });
    socket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  proxyServer.on('error', (err) => {
    console.warn(`LAN HTTPS proxy warning on port ${listenPort}:`, err.message);
  });

  proxyServer.listen(listenPort, '0.0.0.0', () => {
    console.log(`Jisr direct LAN HTTPS bridge listening on port ${listenPort}`);
  });
  return proxyServer;
}

async function main() {
  const config = loadConfig();
  const { app } = await createApp(config, { logger: true, startScheduler: true });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`Jisr server listening on ${config.publicUrl} (port ${config.port})`);
  void prewarmGeminiModels(config);

  let lanProxy: https.Server | null = null;
  if (config.lanHttpsPort > 0 && !config.devSelfSigned) {
    lanProxy = startLanHttpsProxy(config.port, config.lanHttpsPort);
  }

  let shuttingDown = false;
  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (lanProxy) {
        await new Promise<void>((resolve) => lanProxy!.close(() => resolve()));
      }
      await app.close();
    } catch {
      // ignore shutdown errors
    } finally {
      process.exit(0);
    }
  };

  process.on('uncaughtException', (err) => {
    console.error('[Jisr Server] Uncaught exception (kept alive):', err?.message || err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[Jisr Server] Unhandled rejection (kept alive):', reason);
  });
  process.on('SIGTERM', () => void gracefulShutdown());
  process.on('SIGINT', () => void gracefulShutdown());
  process.on('message', (msg) => {
    if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'shutdown') {
      void gracefulShutdown();
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

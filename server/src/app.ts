import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from './config.js';
import { ensureLanTlsCerts } from './lanCerts.js';
import { openDatabase, runMigrations, type Db } from './db.js';
import { WsHub } from './ws/hub.js';
import { PushService } from './push.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerPairingRoutes } from './routes/pairing.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerIceRoutes } from './routes/ice.js';
import { registerPushRoutes } from './routes/push.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerCallRoutes } from './routes/calls.js';
import { registerAssistantRoutes } from './routes/assistant.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerIosProfileRoutes } from './routes/iosProfile.js';
import { registerDownloadRoutes } from './routes/downloads.js';
import { registerClipboardRoutes } from './routes/clipboard.js';
import { registerMemoryRoutes } from './routes/memories.js';
import { registerBriefingRoutes } from './routes/briefing.js';
import { registerAlertRoutes } from './routes/alerts.js';
import { registerShortcutRoutes } from './routes/shortcuts.js';
import { registerSceneRoutes } from './routes/scenes.js';
import { registerGuardRoutes } from './routes/guard.js';
import { registerMailRoutes } from './routes/mail.js';
import { ProactiveJarvisScheduler } from './proactive/scheduler.js';
import { registerTtsRoutes } from './live/ttsRoute.js';
import { registerLiveProxy } from './live/liveProxy.js';
import { registerWakeRoutes } from './live/wakeRoute.js';
import type { CallProvider } from './calls/providers/types.js';
import { MockCallProvider } from './calls/providers/mock.js';
import { TwilioCallProvider } from './calls/providers/twilio.js';
import { CallScheduler } from './calls/scheduler.js';
import { AssistantEngine } from './assistant/engine.js';

export interface AppContext {
  app: FastifyInstance;
  db: Db;
  hub: WsHub;
  config: ServerConfig;
  callProvider: CallProvider;
  scheduler: CallScheduler;
  assistant: AssistantEngine;
}

function resolveHttpsOptions(config: ServerConfig): { key: string; cert: string } | undefined {
  if (config.tlsCert && config.tlsKey && fs.existsSync(config.tlsCert) && fs.existsSync(config.tlsKey)) {
    return {
      cert: fs.readFileSync(config.tlsCert, 'utf8'),
      key: fs.readFileSync(config.tlsKey, 'utf8'),
    };
  }
  if (config.devSelfSigned) {
    const bundle = ensureLanTlsCerts();
    return { key: bundle.key, cert: bundle.fullChain };
  }
  return undefined;
}

export async function createApp(
  config: ServerConfig,
  opts: { now?: () => Date; logger?: boolean; startScheduler?: boolean } = {}
): Promise<AppContext> {
  const now = opts.now ?? (() => new Date());
  const httpsOpts = resolveHttpsOptions(config);

  const app = Fastify({
    logger: opts.logger ?? false,
    ...(httpsOpts ? { https: httpsOpts } : {}),
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });
  await app.register(websocket);

  const db = openDatabase(config.databasePath);
  runMigrations(db);
  const push = new PushService(db, config);
  const hub = new WsHub(db, now, push);

  const callProvider: CallProvider =
    config.callProvider === 'twilio' && config.twilioAccountSid && config.twilioAuthToken
      ? new TwilioCallProvider(config)
      : new MockCallProvider(now);
  const scheduler = new CallScheduler(db, config, callProvider, push, now);
  const assistant = new AssistantEngine(db, config, hub, scheduler, now);

  if (opts.startScheduler) {
    scheduler.start(5000);
  }

  const getMobileAppVersion = () => {
    try {
      const idxPath = path.join(config.mobileDistDir, 'index.html');
      if (fs.existsSync(idxPath)) {
        const st = fs.statSync(idxPath);
        return String(Math.floor(st.mtimeMs));
      }
    } catch {
      // ignore
    }
    return 'dev';
  };

  app.get('/api/health', async () => {
    return {
      ok: true,
      status: 'ready',
      appVersion: getMobileAppVersion(),
      publicUrl: config.publicUrl,
      lanUrl: config.lanUrl || null,
      tailscaleUrl: config.tailscaleUrl || null,
      time: now().toISOString(),
    };
  });

  app.register(async (wsApp) => {
    wsApp.get('/ws', { websocket: true }, (socket) => {
      hub.handleConnection(socket);
    });
  });

  registerAccountRoutes(app, db, config, now);
  registerPairingRoutes(app, db, config, hub, now);
  registerDeviceRoutes(app, db, hub, now);
  registerIceRoutes(app, db, config);
  registerPushRoutes(app, db, config, now);
  registerTaskRoutes(app, db, hub, now, (accountId, taskIds) => {
    scheduler.reconcileAccountTasks(accountId, taskIds);
  });
  registerCallRoutes(app, db, config, callProvider, scheduler, now);
  registerAssistantRoutes(app, db, assistant);
  registerAiRoutes(app, db, config);
  registerDownloadRoutes(app, db, hub, now);
  registerClipboardRoutes(app, db, hub);
  registerMemoryRoutes(app, db);
  registerBriefingRoutes(app, db, hub);
  registerAlertRoutes(app, db, hub, push);
  registerShortcutRoutes(app, db, hub, config);
  registerSceneRoutes(app, db, hub);
  registerGuardRoutes(app, db, hub, push);
  registerMailRoutes(app, db);
  registerIosProfileRoutes(app, config);

  const proactiveScheduler = new ProactiveJarvisScheduler(db, hub, push, now);
  if (opts.startScheduler !== false) {
    proactiveScheduler.start();
  }
  registerTtsRoutes(app, db, config);
  registerLiveProxy(app, db, hub, config);
  registerWakeRoutes(app, db, config);

  // Serve built mobile PWA when available (always fresh index.html & sw.js so updates land immediately on the single permanent IP link)
  if (fs.existsSync(config.mobileDistDir)) {
    await app.register(fastifyStatic, {
      root: config.mobileDistDir,
      prefix: '/',
      // Wildcard serving finds files built after startup (new hashed assets after a mobile rebuild).
      wildcard: true,
      cacheControl: false,
      etag: true,
      setHeaders: (res, filePath) => {
        const base = path.basename(filePath).toLowerCase();
        if (
          base === 'index.html' ||
          base === 'sw.js' ||
          base === 'registersw.js' ||
          base === 'manifest.webmanifest' ||
          base === 'icon.svg' ||
          base === 'apple-touch-icon.png'
        ) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
          res.setHeader('Pragma', 'no-cache');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (
        req.url.startsWith('/api/') ||
        req.url.startsWith('/ws') ||
        req.url.startsWith('/webhooks/') ||
        req.url.startsWith('/dev/') ||
        req.url.startsWith('/install/') ||
        req.url.startsWith('/assets/')
      ) {
        return reply.code(404).send({ error: 'المسار غير موجود' });
      }
      const indexHtml = path.join(config.mobileDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return reply
          .header('Cache-Control', 'no-store, no-cache, must-revalidate')
          .type('text/html; charset=utf-8')
          .send(fs.readFileSync(indexHtml));
      }
      return reply.code(404).send({ error: 'واجهة الجوال غير مبنية بعد' });
    });
  }

  app.addHook('onClose', async () => {
    proactiveScheduler.stop();
    scheduler.stop();
    hub.dispose();
    db.close();
  });

  return { app, db, hub, config, callProvider, scheduler, assistant };
}

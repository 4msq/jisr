import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { generateTurnCredentials } from '../crypto.js';

export function registerIceRoutes(app: FastifyInstance, db: Db, config: ServerConfig) {
  const requireAuth = makeAuthPreHandler(db, false);

  app.get('/api/ice', { preHandler: requireAuth }, async (req) => {
    const dev = req.device!;
    const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [];

    if (config.stunUrls.length > 0) {
      iceServers.push({ urls: config.stunUrls });
    }

    if (config.turnUrls.length > 0 && config.turnSharedSecret) {
      const creds = generateTurnCredentials(config.turnSharedSecret, dev.deviceId, config.turnTtlSeconds);
      iceServers.push({
        urls: config.turnUrls,
        username: creds.username,
        credential: creds.credential,
      });
    } else if (config.turnUrls.length > 0) {
      iceServers.push({ urls: config.turnUrls });
    }

    return { iceServers };
  });
}

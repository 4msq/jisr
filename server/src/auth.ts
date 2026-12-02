import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Db } from './db.js';
import { hashToken } from './crypto.js';
import type { DeviceKind } from '@jisr/shared';

export interface AuthenticatedDevice {
  deviceId: string;
  accountId: string | null;
  kind: DeviceKind;
  name: string;
  publicKey: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    device?: AuthenticatedDevice;
  }
}

export function authenticateToken(db: Db, rawToken: string | undefined): AuthenticatedDevice | null {
  if (!rawToken) return null;
  const hash = hashToken(rawToken);
  const row = db
    .prepare(
      `SELECT id, account_id, kind, name, public_key, revoked_at
       FROM devices
       WHERE token_hash = ?`
    )
    .get(hash) as
    | {
        id: string;
        account_id: string | null;
        kind: DeviceKind;
        name: string;
        public_key: string;
        revoked_at: string | null;
      }
    | undefined;

  if (!row || row.revoked_at) return null;
  return {
    deviceId: row.id,
    accountId: row.account_id,
    kind: row.kind,
    name: row.name,
    publicKey: row.public_key,
  };
}

export function makeAuthPreHandler(db: Db, requireAccount = false) {
  return async function authPreHandler(req: FastifyRequest, reply: FastifyReply) {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const dev = authenticateToken(db, token);
    if (!dev) {
      return reply.code(401).send({ error: 'غير مصرح — يرجى إعادة المصادقة' });
    }
    if (requireAccount && !dev.accountId) {
      return reply.code(403).send({ error: 'الجهاز غير مرتبط بحساب بعد' });
    }
    req.device = dev;
  };
}

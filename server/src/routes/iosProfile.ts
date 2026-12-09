import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from '../config.js';
import { ensureLanTlsCerts, pemToDerBase64 } from '../lanCerts.js';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function deterministicUuid(seed: string): string {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

function loadAppIconBase64(config: ServerConfig): string {
  const candidates = [
    path.join(config.mobileDistDir, 'apple-touch-icon.png'),
    path.resolve(config.mobileDistDir, '..', 'public', 'apple-touch-icon.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p).toString('base64');
    }
  }
  return '';
}

function formatPlistBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, '$&\n        ').trim();
}

function resolveProfileOrigin(
  req: { headers: Record<string, unknown>; protocol?: string },
  fallback: string
): string {
  const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const reqHost = String(req.headers.host || '').trim();
  return (reqHost ? `${reqProto}://${reqHost}` : fallback).replace(/\/+$/, '');
}

export function registerIosProfileRoutes(app: FastifyInstance, config: ServerConfig) {
  app.get('/install/jisr.mobileconfig', async (req, reply) => {
    const query = req.query as { pair?: string; link?: string; server?: string };
    const baseUrl = (query.server || resolveProfileOrigin(req, config.publicUrl)).replace(/\/+$/, '');
    const targetUrl = query.link
      ? `${baseUrl}/?link=${encodeURIComponent(query.link)}`
      : query.pair
        ? `${baseUrl}/?pair=${encodeURIComponent(query.pair)}`
        : `${baseUrl}/`;

    const iconB64 = loadAppIconBase64(config);
    const clipUuid = deterministicUuid(`com.jisr.app.webclip.v2:${baseUrl}`);
    const profileUuid = deterministicUuid(`com.jisr.app.profile.v2:${baseUrl}`);

    const iconXml = iconB64
      ? `\n        <key>Icon</key>\n        <data>\n        ${formatPlistBase64(iconB64)}\n        </data>`
      : '';

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>PayloadContent</key>
    <array>
      <dict>
        <key>FullScreen</key>
        <true/>
        <key>IgnoreManifestScope</key>
        <true/>
        <key>IsRemovable</key>
        <true/>
        <key>Label</key>
        <string>جسر</string>
        <key>PayloadDescription</key>
        <string>يثبّت تطبيق جسر بوضع ملء الشاشة الأصلي على الآيفون دون شريط متصفح</string>
        <key>PayloadDisplayName</key>
        <string>تطبيق جسر</string>
        <key>PayloadIdentifier</key>
        <string>com.jisr.app.webclip</string>
        <key>PayloadType</key>
        <string>com.apple.webclip.managed</string>
        <key>PayloadUUID</key>
        <string>${clipUuid}</string>
        <key>PayloadVersion</key>
        <integer>1</integer>
        <key>Precomposed</key>
        <true/>
        <key>URL</key>
        <string>${escapeXml(targetUrl)}</string>${iconXml}
      </dict>
    </array>
    <key>PayloadDescription</key>
    <string>تثبيت تطبيق جسر للتحكم بالكمبيوتر ونقل الملفات وتنظيم المهام على الآيفون</string>
    <key>PayloadDisplayName</key>
    <string>جسر — تطبيق الآيفون</string>
    <key>PayloadIdentifier</key>
    <string>com.jisr.app.profile</string>
    <key>PayloadOrganization</key>
    <string>Jisr</string>
    <key>PayloadRemovalDisallowed</key>
    <false/>
    <key>PayloadType</key>
    <string>Configuration</string>
    <key>PayloadUUID</key>
    <string>${profileUuid}</string>
    <key>PayloadVersion</key>
    <integer>1</integer>
  </dict>
</plist>`;

    return reply
      .header('Content-Disposition', 'attachment; filename="jisr-ios-app.mobileconfig"')
      .type('application/x-apple-aspen-config; charset=utf-8')
      .send(xml);
  });

  // One-tap iOS profile bundling BOTH the persistent Local Root CA and the permanent LAN/Tailscale IP Web Clip
  app.get('/install/jisr-lan.mobileconfig', async (req, reply) => {
    const query = req.query as { link?: string; server?: string };
    const baseUrl = (query.server || resolveProfileOrigin(req, config.lanUrl || config.publicUrl)).replace(/\/+$/, '');
    const targetUrl = query.link
      ? `${baseUrl}/?link=${encodeURIComponent(query.link)}`
      : `${baseUrl}/`;

    const bundle = ensureLanTlsCerts();
    const caDerB64 = pemToDerBase64(bundle.caCert);
    const iconB64 = loadAppIconBase64(config);

    const caUuid = deterministicUuid('com.jisr.app.lan.ca');
    const clipUuid = deterministicUuid(`com.jisr.app.lan.webclip.v2:${baseUrl}`);
    const profileUuid = deterministicUuid(`com.jisr.app.lan.profile.v2:${baseUrl}`);

    const iconXml = iconB64
      ? `\n        <key>Icon</key>\n        <data>\n        ${formatPlistBase64(iconB64)}\n        </data>`
      : '';

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>PayloadContent</key>
    <array>
      <dict>
        <key>PayloadCertificateFileName</key>
        <string>jisr-ca.crt</string>
        <key>PayloadContent</key>
        <data>${caDerB64}</data>
        <key>PayloadDescription</key>
        <string>شهادة الجذر المحلية الدائمة لجسر لتشغيل الرابط المباشر عبر IP بأمان تام بدون تحذيرات متصفح</string>
        <key>PayloadDisplayName</key>
        <string>Jisr Local Root CA</string>
        <key>PayloadIdentifier</key>
        <string>com.jisr.app.lan.ca</string>
        <key>PayloadType</key>
        <string>com.apple.security.root</string>
        <key>PayloadUUID</key>
        <string>${caUuid}</string>
        <key>PayloadVersion</key>
        <integer>1</integer>
      </dict>
      <dict>
        <key>FullScreen</key>
        <true/>
        <key>IgnoreManifestScope</key>
        <true/>
        <key>IsRemovable</key>
        <true/>
        <key>Label</key>
        <string>جسر</string>
        <key>PayloadDescription</key>
        <string>يثبّت تطبيق جسر بوضع ملء الشاشة الأصلي على رابط الشبكة المباشر الدائم</string>
        <key>PayloadDisplayName</key>
        <string>تطبيق جسر (رابط IP دائم)</string>
        <key>PayloadIdentifier</key>
        <string>com.jisr.app.lan.webclip</string>
        <key>PayloadType</key>
        <string>com.apple.webclip.managed</string>
        <key>PayloadUUID</key>
        <string>${clipUuid}</string>
        <key>PayloadVersion</key>
        <integer>1</integer>
        <key>Precomposed</key>
        <true/>
        <key>URL</key>
        <string>${escapeXml(targetUrl)}</string>${iconXml}
      </dict>
    </array>
    <key>PayloadDescription</key>
    <string>يثبّت شهادة الأمان المحلية وتطبيق جسر على الرابط المباشر الدائم عبر IP بدون الحاجة لباركود متكرر</string>
    <key>PayloadDisplayName</key>
    <string>جسر — الربط الدائم عبر IP</string>
    <key>PayloadIdentifier</key>
    <string>com.jisr.app.lan.profile</string>
    <key>PayloadOrganization</key>
    <string>Jisr</string>
    <key>PayloadRemovalDisallowed</key>
    <false/>
    <key>PayloadType</key>
    <string>Configuration</string>
    <key>PayloadUUID</key>
    <string>${profileUuid}</string>
    <key>PayloadVersion</key>
    <integer>1</integer>
  </dict>
</plist>`;

    return reply
      .header('Content-Disposition', 'attachment; filename="jisr-lan.mobileconfig"')
      .type('application/x-apple-aspen-config; charset=utf-8')
      .send(xml);
  });

  // Direct Root CA certificate download (DER .crt)
  app.get('/install/jisr-ca.crt', async (_req, reply) => {
    const bundle = ensureLanTlsCerts();
    const derBuf = Buffer.from(pemToDerBase64(bundle.caCert), 'base64');
    return reply
      .header('Content-Disposition', 'attachment; filename="jisr-ca.crt"')
      .type('application/x-x509-ca-cert')
      .send(derBuf);
  });
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { REPO_ROOT } from './config.js';

export function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function detectLanIps(): string[] {
  const ips: string[] = ['127.0.0.1'];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        ips.push(info.address);
      }
    }
  }
  return Array.from(new Set(ips));
}

export function pemToDerBase64(pem: string): string {
  return pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
}

function randomPositiveSerialHex(): string {
  // Leading '01'..'7f' ensures ASN.1 positive INTEGER without extra sign byte ambiguity
  return '01' + forge.util.bytesToHex(forge.random.getBytesSync(15));
}

function buildDnsNames(): string[] {
  const rawHost = (os.hostname() || '').trim();
  const names = ['localhost', 'jisr.local'];
  if (rawHost && /^[a-zA-Z0-9.-]+$/.test(rawHost)) {
    names.push(rawHost);
    if (!rawHost.includes('.')) {
      names.push(`${rawHost}.local`);
    }
  }
  return Array.from(new Set(names));
}

function loadOrCreateRootCa(caCertPath: string, caKeyPath: string) {
  if (fs.existsSync(caCertPath) && fs.existsSync(caKeyPath)) {
    try {
      const caCertPem = fs.readFileSync(caCertPath, 'utf8');
      const caKeyPem = fs.readFileSync(caKeyPath, 'utf8');
      const caCertObj = forge.pki.certificateFromPem(caCertPem);
      const caKeyObj = forge.pki.privateKeyFromPem(caKeyPem);
      return { caCertPem, caKeyPem, caCertObj, caKeyObj };
    } catch {
      // Regenerate corrupted CA files
    }
  }

  const caKeys = forge.pki.rsa.generateKeyPair(2048);
  const ca = forge.pki.createCertificate();
  ca.publicKey = caKeys.publicKey;
  ca.serialNumber = randomPositiveSerialHex();
  const nowMs = Date.now();
  ca.validity.notBefore = new Date(nowMs - 86_400_000);
  ca.validity.notAfter = new Date(nowMs + 3650 * 86_400_000); // 10 years

  const caAttrs = [
    { name: 'commonName', value: 'Jisr Local Root CA' },
    { name: 'organizationName', value: 'Jisr' },
  ];
  ca.setSubject(caAttrs);
  ca.setIssuer(caAttrs);
  ca.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  ca.sign(caKeys.privateKey, forge.md.sha256.create());

  const caCertPem = forge.pki.certificateToPem(ca);
  const caKeyPem = forge.pki.privateKeyToPem(caKeys.privateKey);
  fs.writeFileSync(caCertPath, caCertPem, 'utf8');
  fs.writeFileSync(caKeyPath, caKeyPem, 'utf8');

  return { caCertPem, caKeyPem, caCertObj: ca, caKeyObj: caKeys.privateKey };
}

function isLeafCertValidForIps(
  leafCertPem: string,
  caCertObj: forge.pki.Certificate,
  requiredIps: string[],
  requiredDns: string[]
): boolean {
  try {
    const leaf = forge.pki.certificateFromPem(leafCertPem);
    if (!caCertObj.verify(leaf)) return false;
    // Apple iOS 13+/18+ strictly rejects TLS leaf certificates with validity > 398 days (HT211025)
    const totalLifetimeMs = leaf.validity.notAfter.getTime() - leaf.validity.notBefore.getTime();
    if (totalLifetimeMs > 395 * 86_400_000) return false;
    // Renew if expiring within 30 days
    if (leaf.validity.notAfter.getTime() < Date.now() + 30 * 86_400_000) return false;
    const san = leaf.getExtension('subjectAltName');
    const altNames = san?.altNames ?? [];
    const certIps = new Set(altNames.filter((a) => a.type === 7 && a.ip).map((a) => a.ip!));
    const certDns = new Set(altNames.filter((a) => a.type === 2 && a.value).map((a) => a.value!.toLowerCase()));
    for (const ip of requiredIps) {
      if (!certIps.has(ip)) return false;
    }
    for (const dns of requiredDns) {
      if (!certDns.has(dns.toLowerCase())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface LanTlsBundle {
  caCert: string;
  caKey: string;
  cert: string;
  key: string;
  fullChain: string;
  caCertPath: string;
  certPath: string;
  keyPath: string;
}

export function ensureLanTlsCerts(dataDir = path.join(REPO_ROOT, 'data')): LanTlsBundle {
  fs.mkdirSync(dataDir, { recursive: true });
  const caCertPath = path.join(dataDir, 'lan-ca-cert.pem');
  const caKeyPath = path.join(dataDir, 'lan-ca-key.pem');
  const certPath = path.join(dataDir, 'lan-cert.pem');
  const keyPath = path.join(dataDir, 'lan-key.pem');

  const { caCertPem, caKeyPem, caCertObj, caKeyObj } = loadOrCreateRootCa(caCertPath, caKeyPath);
  const currentIps = detectLanIps();
  const dnsNames = buildDnsNames();

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    const existingCert = fs.readFileSync(certPath, 'utf8');
    const existingKey = fs.readFileSync(keyPath, 'utf8');
    if (isLeafCertValidForIps(existingCert, caCertObj, currentIps, dnsNames)) {
      return {
        caCert: caCertPem,
        caKey: caKeyPem,
        cert: existingCert,
        key: existingKey,
        fullChain: `${existingCert.trim()}\n${caCertPem.trim()}\n`,
        caCertPath,
        certPath,
        keyPath,
      };
    }
  }

  // Generate leaf certificate signed by the persistent Root CA (reusing CA so iPhone trust never breaks)
  const leafKeys = forge.pki.rsa.generateKeyPair(2048);
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = leafKeys.publicKey;
  leaf.serialNumber = randomPositiveSerialHex();
  const nowMs = Date.now();
  leaf.validity.notBefore = new Date(nowMs - 86_400_000);
  // Apple iOS strictly requires TLS leaf certificates to have validity <= 398 days (HT211025)
  leaf.validity.notAfter = new Date(nowMs + 365 * 86_400_000);

  const primaryIp =
    currentIps.find((ip) => ip !== '127.0.0.1' && !isTailscaleIp(ip)) ||
    currentIps.find((ip) => ip !== '127.0.0.1') ||
    'jisr.local';

  leaf.setSubject([
    { name: 'commonName', value: primaryIp },
    { name: 'organizationName', value: 'Jisr' },
  ]);
  leaf.setIssuer(caCertObj.subject.attributes);

  const caSkiBytes = caCertObj.generateSubjectKeyIdentifier().getBytes();
  leaf.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: caSkiBytes },
    {
      name: 'subjectAltName',
      altNames: [
        ...dnsNames.map((value) => ({ type: 2, value })),
        ...currentIps.map((ip) => ({ type: 7, ip })),
      ],
    },
  ]);

  leaf.sign(caKeyObj, forge.md.sha256.create());

  const certPem = forge.pki.certificateToPem(leaf);
  const keyPem = forge.pki.privateKeyToPem(leafKeys.privateKey);
  fs.writeFileSync(certPath, certPem, 'utf8');
  fs.writeFileSync(keyPath, keyPem, 'utf8');

  return {
    caCert: caCertPem,
    caKey: caKeyPem,
    cert: certPem,
    key: keyPem,
    fullChain: `${certPem.trim()}\n${caCertPem.trim()}\n`,
    caCertPath,
    certPath,
    keyPath,
  };
}

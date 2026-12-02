import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type AppContext } from '../server/src/app.js';
import { loadConfig } from '../server/src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const SCREENSHOTS_DIR = path.join(REPO_ROOT, 'docs', 'screenshots');

export interface TestRig {
  serverUrl: string;
  ctx: AppContext;
  electronApp: ElectronApplication;
  desktopPage: Page;
  tempDir: string;
  cleanup: () => Promise<void>;
}

export async function startServerAndDesktop(
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {}
): Promise<TestRig> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-e2e-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const desktopDataDir = path.join(tempDir, 'desktop-data');
  fs.mkdirSync(desktopDataDir, { recursive: true });
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  const cfg = loadConfig({
    port: 0,
    databasePath: dbPath,
    mobileDistDir: path.join(REPO_ROOT, 'mobile', 'dist'),
  });
  const ctx = await createApp(cfg, { logger: false, startScheduler: true });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address();
  if (!addr || typeof addr !== 'object') throw new Error('Failed to bind test server');
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  ctx.config.publicUrl = serverUrl;

  const electronApp = await electron.launch({
    args: [
      path.join(REPO_ROOT, 'desktop', 'dist', 'main', 'index.cjs'),
      `--jisr-data-dir=${desktopDataDir}`,
      ...extraArgs,
    ],
    env: {
      ...process.env,
      JISR_SERVER_URL: serverUrl,
      JISR_CLOSE_EXITS: '1',
      ...extraEnv,
    },
  });

  if (process.env.JISR_E2E_DEBUG === '1') {
    electronApp.on('close', () => console.log('[E2E] desktop electronApp closed!'));
    electronApp.process()?.stderr?.on('data', (d) => console.error('[DESKTOP STDERR]', d.toString()));
    electronApp.process()?.stdout?.on('data', (d) => console.log('[DESKTOP STDOUT]', d.toString()));
  }

  const desktopPage = await electronApp.firstWindow();
  await desktopPage.waitForLoadState('domcontentloaded');

  const cleanup = async () => {
    try {
      await electronApp.close();
    } catch {
      // ignore
    }
    try {
      await ctx.app.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return { serverUrl, ctx, electronApp, desktopPage, tempDir, cleanup };
}

export async function pairPhoneWithDesktop(
  rig: TestRig,
  phonePage: Page,
  opts: { screenshots?: boolean } = {}
): Promise<void> {
  // 1. Desktop creates pairing QR
  const genBtn = rig.desktopPage.getByRole('button', { name: 'إنشاء رمز QR للاقتران' });
  await genBtn.waitFor({ state: 'visible' });
  await genBtn.click();

  const qrInput = rig.desktopPage.getByTestId('qr-url');
  await qrInput.waitFor({ state: 'visible' });
  const qrUrl = await qrInput.inputValue();

  if (opts.screenshots) {
    await rig.desktopPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-qr.png') });
  }

  // 2. Mobile opens the pairing link
  await phonePage.goto(qrUrl);
  const phoneSasEl = phonePage.getByTestId('sas-code');
  await phoneSasEl.waitFor({ state: 'visible' });
  const phoneSas = (await phoneSasEl.textContent())?.trim();

  // 3. Desktop sees claimed request with matching SAS
  const deskSasEl = rig.desktopPage.getByTestId('desktop-sas');
  await deskSasEl.waitFor({ state: 'visible' });
  const deskSas = (await deskSasEl.textContent())?.trim();

  if (!phoneSas || phoneSas !== deskSas) {
    throw new Error(`SAS mismatch: phone=${phoneSas}, desktop=${deskSas}`);
  }

  if (opts.screenshots) {
    await phonePage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-pair-sas.png') });
    await rig.desktopPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-approve-sas.png') });
  }

  // 4. Desktop approves
  await rig.desktopPage.getByRole('button', { name: 'موافقة على الاقتران' }).click();

  // 5. Phone confirms approval
  await phonePage.getByText('تم الاقتران بنجاح').waitFor({ state: 'visible' });
}

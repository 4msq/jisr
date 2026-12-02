import { test, expect, chromium, devices } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pairPhoneWithDesktop, SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

async function generate2GbRandomFile(filePath: string): Promise<string> {
  const TOTAL = 2 * 1024 * 1024 * 1024; // 2 GiB
  const BLOCK = 4 * 1024 * 1024; // 4 MiB deterministic pseudo-random blocks (fast to generate)
  const seedBlock = crypto.randomBytes(BLOCK);
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'w');
  try {
    let written = 0;
    let idx = 0;
    while (written < TOTAL) {
      const len = Math.min(BLOCK, TOTAL - written);
      // Vary first 4 bytes per block so blocks aren't identical
      seedBlock.writeUInt32BE(idx++, 0);
      const slice = seedBlock.subarray(0, len);
      fs.writeSync(fd, slice);
      hash.update(slice);
      written += len;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

test('Acceptance B: 2 GB bidirectional file transfer with disconnect/resume, SHA-256 check, and responsive control ping', async () => {
  test.setTimeout(420_000);

  const rig = await startServerAndDesktop();
  const srcDir = path.join(rig.tempDir, 'src');
  const sharedDir = path.join(rig.tempDir, 'pc-shared');
  const phoneProfileDir = path.join(rig.tempDir, 'phone-profile');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(phoneProfileDir, { recursive: true });

  // Use a persistent browser profile (like an installed PWA) so Chromium does not enforce incognito's ~1 GiB OPFS cap
  const phoneContext = await chromium.launchPersistentContext(phoneProfileDir, {
    ...devices['Pixel 7'],
    locale: 'ar-SA',
    timezoneId: 'Asia/Riyadh',
  });
  const page = phoneContext.pages()[0] || (await phoneContext.newPage());

  const twoGbPath = path.join(srcDir, 'big-2gb.bin');
  const expectedSha256 = await generate2GbRandomFile(twoGbPath);
  console.log('Generated 2GB test file, SHA-256:', expectedSha256);

  try {
    // Pair and enable unattended access so reconnects are seamless
    await pairPhoneWithDesktop(rig, page);
    await rig.desktopPage.getByLabel('السماح بالدخول أثناء غيابي').check();

    // Configure PC shared folder to temp sharedDir (allowReceive + allowBrowse)
    await rig.desktopPage.evaluate(async (dir) => {
      const api = (window as unknown as {
        jisrDesktop: { updateSharedFolders: (f: unknown[]) => Promise<unknown> };
      }).jisrDesktop;
      await api.updateSharedFolders([
        { id: 'test-shared', label: 'مجلد الاختبار', path: dir, allowReceive: true, allowBrowse: true },
      ]);
    }, sharedDir);

    // Go to Files tab
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await page.getByRole('link', { name: 'الملفات' }).click();

    await page.getByRole('button', { name: 'اتصال بنظام ملفات الكمبيوتر' }).click();
    await expect(page.getByText('قناة الملفات متصلة')).toBeVisible();

    // 1. Phone -> PC (2 GB upload) + navigate to «المهام» mid-transfer and return to «الملفات»
    await page.getByTestId('upload-file-input').setInputFiles(twoGbPath);

    // Wait until progress reaches at least 2%
    await expect
      .poll(
        async () => {
          const text = await page.locator('[data-testid^="transfer-"]').first().textContent();
          const m = text?.match(/\((\d+)%\)/);
          return m ? Number(m[1]) : 0;
        },
        { timeout: 60_000 }
      )
      .toBeGreaterThanOrEqual(2);

    // Switch to «المهام» while transfer continues in background, then return to «الملفات»
    await page.getByRole('link', { name: 'المهام' }).click();
    await expect(page.getByRole('button', { name: 'مهمة جديدة' })).toBeVisible();
    await page.waitForTimeout(900);
    await page.getByRole('link', { name: 'الملفات' }).click();

    await expect
      .poll(
        async () => {
          const text = await page.locator('[data-testid^="transfer-"]').first().textContent();
          const m = text?.match(/\((\d+)%\)/);
          return m ? Number(m[1]) : 0;
        },
        { timeout: 60_000 }
      )
      .toBeGreaterThanOrEqual(5);

    // Simulate disconnect mid-transfer
    await page.getByTestId('simulate-disconnect-btn').click();
    await expect(page.getByText('غير متصلة')).toBeVisible();

    // Check .part file exists on PC with >0 bytes
    const partFiles = fs.readdirSync(sharedDir).filter((n) => n.endsWith('.part'));
    expect(partFiles.length).toBe(1);
    const partSize = fs.statSync(path.join(sharedDir, partFiles[0])).size;
    expect(partSize).toBeGreaterThan(0);
    expect(partSize).toBeLessThan(2 * 1024 * 1024 * 1024);

    // Reconnect and resume automatically
    await page.getByRole('button', { name: 'اتصال بنظام ملفات الكمبيوتر' }).click();
    await expect(page.getByText('تم التحقق من السلامة (SHA-256)').first()).toBeVisible({ timeout: 180_000 });

    const uploadedFilePath = path.join(sharedDir, 'big-2gb.bin');
    expect(fs.existsSync(uploadedFilePath)).toBe(true);
    expect(fs.statSync(uploadedFilePath).size).toBe(2 * 1024 * 1024 * 1024);
    const actualPcSha = await sha256File(uploadedFilePath);
    expect(actualPcSha).toBe(expectedSha256);

    // 2. PC -> Phone (2 GB download via folder browser + mid-transfer cut + resume)
    await page.getByRole('button', { name: 'تحديث' }).click();
    const dlBtn = page.getByTestId('pc-folder-browser').getByRole('button', { name: /تنزيل/ }).first();
    await dlBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await dlBtn.click();

    const dlCard = page.locator('[data-testid^="transfer-"]').first();
    await expect
      .poll(
        async () => {
          const text = await dlCard.textContent();
          const m = text?.match(/\((\d+)%\)/);
          return m ? Number(m[1]) : 0;
        },
        { timeout: 60_000 }
      )
      .toBeGreaterThanOrEqual(5);

    await page.getByTestId('simulate-disconnect-btn').click();
    await expect(page.getByText('غير متصلة')).toBeVisible();

    // Reconnect and resume download
    await page.getByRole('button', { name: 'اتصال بنظام ملفات الكمبيوتر' }).click();
    await expect(dlCard.getByText('مكتمل ومتحقق منه')).toBeVisible({ timeout: 180_000 });
    await expect(dlCard.getByRole('button', { name: 'حفظ الملف' })).toBeVisible();

    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-files-transfer.png') });

    // 3. Verify concurrent live desktop control ping stays responsive during an active file transfer
    await page.getByTestId('simulate-disconnect-btn').click();
    await page.getByRole('link', { name: 'الكمبيوتر' }).click();
    await page.getByRole('button', { name: 'بدء مشاهدة سطح المكتب' }).click();
    await expect(page.getByTestId('monitor-stage-1')).toBeVisible({ timeout: 20_000 });

    // Switch to Files while keeping the live desktop session running, start downloading big-2gb.bin, then switch back to Computer!
    await page.getByRole('link', { name: 'الملفات' }).click();
    await expect(page.getByText('قناة الملفات متصلة')).toBeVisible();
    await page.getByTestId('pc-folder-browser').getByRole('button', { name: /تنزيل/ }).first().click();
    await expect(page.getByText('جارٍ النقل').first()).toBeVisible({ timeout: 10_000 });

    await page.getByRole('link', { name: 'الكمبيوتر' }).click();
    await expect(page.getByTestId('monitor-stage-1')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'الإحصاءات' }).click();
    const statsPanel = page.getByTestId('stats-panel');
    await statsPanel.waitFor({ state: 'visible' });

    await expect
      .poll(
        async () => {
          const txt = (await statsPanel.textContent()) || '';
          const m = txt.match(/DataChannel Ping:\s*(\d+)\s*ms/);
          return m ? Number(m[1]) : 999;
        },
        { timeout: 10_000 }
      )
      .toBeLessThan(150);

    console.log('ACCEPTANCE_B_PING_DURING_TRANSFER:', await statsPanel.textContent());
    await page.getByRole('button', { name: 'إنهاء' }).click();
  } finally {
    await phoneContext.close().catch(() => {});
    await rig.cleanup();
  }
});

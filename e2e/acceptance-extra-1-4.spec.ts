import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pairPhoneWithDesktop, SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

function createMinimalValidPdf(titleText: string): Buffer {
  const content = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj
4 0 obj << /Length ${44 + titleText.length} >> stream
BT /F1 18 Tf 72 720 Td (${titleText}) Tj ET
endstream endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000190 00000 n 
trailer << /Size 5 /Root 1 0 R >>
startxref
290
%%EOF`;
  return Buffer.from(content, 'utf8');
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function sendVoiceCommand(page: import('@playwright/test').Page, spokenArabicText: string, inDesktopStream = false) {
  await page.evaluate((txt) => {
    (window as unknown as { __JISR_MOCK_SPEECH_TEXT__?: string }).__JISR_MOCK_SPEECH_TEXT__ = txt;
  }, spokenArabicText);

  const scope = inDesktopStream ? page.getByTestId('computer-assistant-drawer') : page;
  await scope.getByTestId('voice-mic-btn').click();
  await expect(scope.getByTestId('voice-recording-panel')).toBeVisible();
  await scope.getByTestId('voice-stop-btn').click();

  await expect(scope.getByTestId('voice-review-panel')).toBeVisible();
  await expect(scope.getByTestId('voice-play-btn')).toBeVisible();
  await expect(scope.getByTestId('voice-transcript-input')).toHaveValue(spokenArabicText);
  await scope.getByTestId('voice-send-btn').click();
}

test('Additional Acceptance 1 & 2: Live Stream Voice Assistant («افتح الحاسبة على البي سي» + view-only guard + stream continuity) & Batch File Organize Preview Cancel', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const cmdTraceFile = path.join(
    fs.mkdtempSync(path.join(process.env.TEMP || 'C:/Windows/Temp', 'jisr-pccmd-')),
    'pc-cmd-trace.jsonl'
  );
  const rig = await startServerAndDesktop([], {
    JISR_PC_CMD_TRACE_LOG: cmdTraceFile,
    JISR_SKIP_SHELL_OPEN: '1',
  });

  const sharedRecvDir = path.join(rig.tempDir, 'pc-recv-today');
  fs.mkdirSync(sharedRecvDir, { recursive: true });

  try {
    await pairPhoneWithDesktop(rig, page);
    await expect(rig.desktopPage.getByText('الجوالات المقترنة (1)')).toBeVisible();
    await rig.desktopPage.getByLabel('السماح بالدخول أثناء غيابي').check();

    // Configure shared receive folder & seed 3 today's received images for Additional Test 2
    const imgNames = ['photo-1.png', 'photo-2.jpg', 'photo-3.webp'];
    for (const name of imgNames) {
      fs.writeFileSync(path.join(sharedRecvDir, name), crypto.randomBytes(2048));
    }
    await rig.desktopPage.evaluate(async (dir) => {
      const api = (window as unknown as {
        jisrDesktop: { updateSharedFolders: (f: unknown[]) => Promise<unknown> };
      }).jisrDesktop;
      await api.updateSharedFolders([
        { id: 'recv-today', label: 'استقبال اليوم', path: dir, allowReceive: true, allowBrowse: true },
      ]);
    }, sharedRecvDir);

    // --- ADDITIONAL TEST 1: Open live PC stream from iPhone & send voice command «افتح الحاسبة على البي سي» ---
    await page.waitForTimeout(400); // allow unattended permission sync to complete
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await page.getByRole('button', { name: 'فتح سطح المكتب' }).click();

    await page.getByTestId('monitor-stage-1').waitFor({ state: 'visible', timeout: 20_000 });
    const video1 = page.getByTestId('video-mon-1');
    await expect.poll(async () => video1.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);

    // Open in-stream Computer Assistant drawer
    await page.getByTestId('computer-assistant-toggle').click();
    const drawer = page.getByTestId('computer-assistant-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText(/التحكم في/)).toBeVisible();

    // First verify «مشاهدة فقط» blocks Windows commands and offers «تفعيل وضع التحكم»
    await page.getByRole('button', { name: 'مشاهدة فقط' }).click();
    await drawer.getByTestId('computer-assistant-input').fill('افتح المفكرة على البي سي');
    await drawer.getByTestId('computer-assistant-send-btn').click();
    await expect(drawer.getByText('يلزم تفعيل وضع التحكم')).toBeVisible();
    await drawer.getByRole('button', { name: 'تفعيل وضع التحكم' }).click();

    // Now send voice command «افتح الحاسبة على البي سي»
    await sendVoiceCommand(page, 'افتح الحاسبة على البي سي', true);
    await expect(drawer.getByText('تم فتح: الحاسبة')).toBeVisible({ timeout: 15_000 });
    await expect(drawer.getByText('تنفيذ على Windows').first()).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-instream-assistant.png') });

    // Verify real Windows client executed launch_app: calc
    const traceLines = fs
      .readFileSync(cmdTraceFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { kind: string; ok: boolean; data?: { app?: string; pid?: number } });
    const calcEntry = traceLines.find((e) => e.kind === 'launch_app' && e.data?.app === 'calc');
    expect(calcEntry).toBeTruthy();
    expect(calcEntry!.ok).toBe(true);

    // Collapse the assistant drawer and verify live WebRTC stream stays connected & frames keep advancing!
    await page.getByTestId('collapse-computer-assistant').click();
    await expect(drawer).toBeHidden();
    await page.getByRole('button', { name: 'الإحصاءات' }).click();
    const firstStat = page.locator('[data-testid^="stat-stream-"]').first();
    await expect(firstStat).toBeVisible();
    const f0 = Number(await firstStat.getAttribute('data-frames-decoded'));
    await expect
      .poll(async () => Number(await firstStat.getAttribute('data-frames-decoded')), { timeout: 10_000 })
      .toBeGreaterThan(f0);

    // --- ADDITIONAL TEST 2: Batch organize preview + Cancel leaves files untouched ---
    await page.getByRole('link', { name: 'المساعد' }).click();
    await page.getByTestId('assistant-input').fill('اجمع الصور اللي استلمتها اليوم في مجلد باسم صور اليوم');
    await page.getByTestId('assistant-send-btn').click();

    await expect(page.getByText('معاينة نقل 3 ملفات إلى «صور اليوم»')).toBeVisible();
    for (const name of imgNames) {
      await expect(page.getByText(new RegExp(name))).toBeVisible();
    }
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-organize-preview.png') });

    // Click «إلغاء» and verify zero files moved & target folder was NOT created
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page.getByText('تم إلغاء التنظيم')).toBeVisible();

    expect(fs.existsSync(path.join(sharedRecvDir, 'صور اليوم'))).toBe(false);
    for (const name of imgNames) {
      expect(fs.existsSync(path.join(sharedRecvDir, name))).toBe(true);
    }

    await page.getByRole('link', { name: 'الكمبيوتر' }).click();
    await page.getByRole('button', { name: 'إنهاء' }).click();
  } finally {
    await rig.cleanup();
    try {
      fs.rmSync(path.dirname(cmdTraceFile), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('Additional Acceptance 3 & 4: Cross-Device Downloads Hub (PDF search, mobile preview, download, offline open after PC disconnect) & Voice «ورّني آخر ثلاثة ملفات» -> «نزّل الثاني على الآيفون» without duplicates', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const rig = await startServerAndDesktop([], { JISR_SKIP_SHELL_OPEN: '1' });

  const winDlDir = path.join(rig.tempDir, 'win-downloads');
  fs.mkdirSync(winDlDir, { recursive: true });

  // Create 3 distinct files in Windows Downloads with deterministic timestamps (newest -> oldest)
  const fileOldest = Buffer.from('Oldest notes file #3\n', 'utf8');
  const fileSecondPdf = createMinimalValidPdf('Jisr Project Spec Report #2');
  const fileNewestTxt = Buffer.from('Newest summary note #1\n', 'utf8');

  const path3 = path.join(winDlDir, 'notes-3.txt');
  const path2Pdf = path.join(winDlDir, 'project-report-2.pdf');
  const path1Txt = path.join(winDlDir, 'latest-summary-1.txt');

  const baseTime = Date.now() - 30_000;
  fs.writeFileSync(path3, fileOldest);
  fs.utimesSync(path3, (baseTime + 1000) / 1000, (baseTime + 1000) / 1000);

  fs.writeFileSync(path2Pdf, fileSecondPdf);
  fs.utimesSync(path2Pdf, (baseTime + 10_000) / 1000, (baseTime + 10_000) / 1000);

  fs.writeFileSync(path1Txt, fileNewestTxt);
  fs.utimesSync(path1Txt, (baseTime + 20_000) / 1000, (baseTime + 20_000) / 1000);

  const expectedPdfSha = sha256Buffer(fileSecondPdf);

  try {
    await pairPhoneWithDesktop(rig, page);

    // Enable Windows Downloads indexing pointed at isolated temp winDlDir
    await rig.desktopPage.evaluate(async (dir) => {
      const api = (window as unknown as {
        jisrDesktop: { setWinDownloadsConfig: (enabled: boolean, dir: string) => Promise<unknown> };
      }).jisrDesktop;
      await api.setWinDownloadsConfig(true, dir);
    }, winDlDir);

    // --- ADDITIONAL TEST 4 FIRST: Voice «ورّني آخر ثلاثة ملفات حمّلتها على البي سي» -> «نزّل الثاني على الآيفون» ---
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await page.getByRole('link', { name: 'المساعد' }).click();

    await sendVoiceCommand(page, 'ورّني آخر ثلاثة ملفات حمّلتها على البي سي', false);
    await expect(page.getByText('آخر 3 ملفات في التنزيلات', { exact: true })).toBeVisible({ timeout: 15_000 });
    // Verify order: 1. latest-summary-1.txt, 2. project-report-2.pdf, 3. notes-3.txt
    await expect(page.getByText(/1\.\s*latest-summary-1\.txt/)).toBeVisible();
    await expect(page.getByText(/2\.\s*project-report-2\.pdf/)).toBeVisible();
    await expect(page.getByText(/3\.\s*notes-3\.txt/)).toBeVisible();

    // Follow-up voice command: «نزّل الثاني على الآيفون»
    await sendVoiceCommand(page, 'نزّل الثاني على الآيفون', false);
    await expect(page.getByTestId('chat-catalog-transfer-card')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('اكتمل التنزيل إلى الجوال')).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-assistant-downloads.png') });

    // --- ADDITIONAL TEST 3: Without opening remote desktop, browse PC «التنزيلات», search PDF, preview, verify single entry & offline open! ---
    // Also add a second fresh PDF on PC so we can test remote preview -> download flow directly in Files tab!
    const guidePdfBuf = createMinimalValidPdf('User Guide PDF on PC');
    const guidePdfPath = path.join(winDlDir, 'guide-manual.pdf');
    fs.writeFileSync(guidePdfPath, guidePdfBuf);
    await rig.desktopPage.evaluate(async () => {
      const api = (window as unknown as {
        jisrDesktop: { syncDownloadsNow: () => Promise<unknown> };
      }).jisrDesktop;
      await api.syncDownloadsNow();
    });

    await page.getByRole('link', { name: 'الملفات' }).click();
    await expect(page.getByTestId('downloads-hub-section')).toBeVisible();

    // Verify project-report-2.pdf (downloaded via voice command #2) appears ONLY ONCE (no duplicates) with «متاح على الجهازين»!
    const reportCards = page.locator('[data-testid="downloads-catalog-card"][data-filename="project-report-2.pdf"]');
    await expect(reportCards).toHaveCount(1);
    await expect(reportCards.first()).toContainText('متاح على الجهازين');

    // Search for "guide-manual.pdf", preview on mobile (while still remote!), then download to iPhone
    await page.getByTestId('downloads-search-input').fill('guide-manual.pdf');
    const guideCard = page.locator('[data-testid="downloads-catalog-card"][data-filename="guide-manual.pdf"]');
    await expect(guideCard).toHaveCount(1);

    await guideCard.getByTestId('dl-preview-btn').click();
    await expect(page.getByTestId('file-preview-modal')).toBeVisible();
    await expect(page.getByTestId('pdf-preview-frame')).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-pdf-preview.png') });

    // Download directly from preview modal
    await page.getByTestId('preview-download-btn').click();
    await expect(guideCard).toContainText('متاح على الجهازين', { timeout: 15_000 });
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-downloads-hub.png') });

    // Clear search and verify exact SHA-256 of project-report-2.pdf in IndexedDB matches card #2
    await page.getByTestId('downloads-search-input').fill('');
    const savedReportSha = await page.evaluate(async () => {
      const dbs = await indexedDB.databases();
      if (!dbs.length) return null;
      return new Promise<string | null>((resolve) => {
        const req = indexedDB.open('jisr_mobile');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('localFiles', 'readonly');
          const store = tx.objectStore('localFiles');
          const allReq = store.getAll();
          allReq.onsuccess = () => {
            const match = (allReq.result as Array<{ name: string; sha256: string }>).find(
              (x) => x.name === 'project-report-2.pdf'
            );
            resolve(match?.sha256 || null);
          };
        };
      });
    });
    expect(savedReportSha).toBe(expectedPdfSha);

    // Disconnect PC completely (close Electron app) and verify saved PDF on iPhone STILL opens cleanly offline!
    await rig.electronApp.close();
    await page.reload();
    await expect(page.getByTestId('downloads-hub-section')).toBeVisible();

    const offlineGuideCard = page.locator('[data-testid="downloads-catalog-card"][data-filename="guide-manual.pdf"]');
    await expect(offlineGuideCard).toHaveCount(1);
    await offlineGuideCard.getByTestId('dl-open-local-btn').click();
    await expect(page.getByTestId('file-preview-modal')).toBeVisible();
    await expect(page.getByTestId('pdf-preview-frame')).toBeVisible();
    await expect(page.getByText('محفوظ على هذا الجوال')).toBeVisible();
  } finally {
    await rig.cleanup();
  }
});

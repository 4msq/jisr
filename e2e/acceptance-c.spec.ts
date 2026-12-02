import { test, expect } from '@playwright/test';
import { DateTime } from 'luxon';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config.js';
import { REPO_ROOT, SCREENSHOTS_DIR } from './helpers.js';

function getNextSundaysRiyadh(): { firstSunday: string; secondSunday: string } {
  const nowRiyadh = DateTime.now().setZone('Asia/Riyadh').startOf('day');
  // luxon weekday: 1=Mon..7=Sun
  const diffToSun = (7 - nowRiyadh.weekday) % 7;
  const first = nowRiyadh.plus({ days: diffToSun });
  const second = first.plus({ weeks: 1 });
  return { firstSunday: first.toISODate()!, secondSunday: second.toISODate()! };
}

async function navigateDailyToDate(page: import('@playwright/test').Page, targetIso: string) {
  const todayIso = DateTime.now().setZone('Asia/Riyadh').toISODate()!;
  const diffDays = Math.round(
    DateTime.fromISO(targetIso, { zone: 'UTC' }).diff(DateTime.fromISO(todayIso, { zone: 'UTC' }), 'days').days
  );
  if (diffDays > 0) {
    for (let i = 0; i < diffDays; i++) {
      await page.getByRole('button', { name: 'التالي', exact: true }).click();
    }
  } else if (diffDays < 0) {
    for (let i = 0; i < Math.abs(diffDays); i++) {
      await page.getByRole('button', { name: 'السابق', exact: true }).click();
    }
  }
}

test('Acceptance C: Assistant recurring appointment + single-occurrence postpone reflected cleanly in Daily & Weekly views', async ({
  page,
}) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-acc-c-'));
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const cfg = loadConfig({
    port: 0,
    databasePath: path.join(tempDir, 'acc-c.sqlite'),
    mobileDistDir: path.join(REPO_ROOT, 'mobile', 'dist'),
  });
  const ctx = await createApp(cfg, { logger: false, startScheduler: true });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address();
  if (!addr || typeof addr !== 'object') throw new Error('Server failed to listen');
  const serverUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Initialize phone account via Home then go to Assistant
    await page.goto(serverUrl);
    await expect(page.getByText('حالة الكمبيوتر')).toBeVisible();
    await page.getByRole('link', { name: 'المساعد' }).click();
    await expect(page.getByTestId('assistant-input')).toBeVisible();

    const input = page.getByTestId('assistant-input');
    const sendBtn = page.getByTestId('assistant-send-btn');

    // 1. Create recurring weekly Sunday meeting at 9 AM
    await input.fill('اجتماع المراجعة كل أحد الساعة 9 الصباح');
    await sendBtn.click();
    await expect(page.getByText('تم حفظ: اجتماع المراجعة')).toBeVisible();
    await expect(page.getByText('9:00 – 10:00 ص').first()).toBeVisible();

    // 2. Postpone by 1 hour -> ask scope -> choose "هذا الموعد فقط"
    await input.fill('أجّل اجتماع المراجعة ساعة');
    await sendBtn.click();
    await expect(page.getByRole('button', { name: 'هذا الموعد فقط' })).toBeVisible();
    await page.getByRole('button', { name: 'هذا الموعد فقط' }).click();
    await expect(page.getByText('تم تعديل: اجتماع المراجعة (هذا الموعد فقط)')).toBeVisible();
    await expect(page.getByText('10:00 – 11:00 ص').first()).toBeVisible();

    // 3. Also test the core prompt assistant example ("عندي اجتماع بكرة الساعة 10 الصباح لمدة ساعة، واتصل عليّ قبله بربع ساعة")
    await input.fill('عندي اجتماع بكرة الساعة 10 الصباح لمدة ساعة، واتصل عليّ قبله بربع ساعة');
    await sendBtn.click();
    await expect(page.getByTestId('chat-msg-assistant')).toHaveCount(4);
    // Handle early-morning 00:00-04:00 "بكرة" disambiguation if wall clock falls in that window
    const disambBtn = page.locator('button', { hasText: /^غدًا \(/ }).first();
    if (await disambBtn.isVisible()) {
      await disambBtn.click();
    }
    await expect(page.getByText('تم حفظ: اجتماع', { exact: true })).toBeVisible();
    await expect(page.getByText(/مكالمة تذكير.*9:45 ص/).first()).toBeVisible();

    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-assistant.png') });

    // 4. Verify Daily view for first Sunday (10:00 ص) and next Sunday (9:00 ص)
    const { firstSunday, secondSunday } = getNextSundaysRiyadh();
    await page.getByRole('link', { name: 'المهام' }).click();
    await expect(page.getByRole('button', { name: 'يومي', exact: true })).toBeVisible();

    await navigateDailyToDate(page, firstSunday);
    const firstSunItem = page.locator('[data-testid^="daily-appt-"]', { hasText: 'اجتماع المراجعة' }).first();
    await expect(firstSunItem).toBeVisible();
    await expect(firstSunItem).toContainText('10:00 ص');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-tasks-daily.png') });

    // Jump +7 days to next Sunday -> must remain 9:00 ص
    for (let i = 0; i < 7; i++) {
      await page.getByRole('button', { name: 'التالي', exact: true }).click();
    }
    const secondSunItem = page.locator('[data-testid^="daily-appt-"]', { hasText: 'اجتماع المراجعة' }).first();
    await expect(secondSunItem).toBeVisible();
    await expect(secondSunItem).toContainText('9:00 ص');

    // 5. Switch to Weekly view and check both weeks cleanly
    await page.getByRole('button', { name: 'أسبوعي', exact: true }).click();
    const secondSunCol = page.getByTestId(`week-day-${secondSunday}`);
    await expect(secondSunCol).toContainText('اجتماع المراجعة');
    await expect(secondSunCol).toContainText('9:00 ص');

    await page.getByRole('button', { name: 'الأسبوع السابق' }).click();
    const firstSunCol = page.getByTestId(`week-day-${firstSunday}`);
    await expect(firstSunCol).toContainText('اجتماع المراجعة');
    await expect(firstSunCol).toContainText('10:00 ص');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-tasks-weekly.png') });
  } finally {
    await ctx.app.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

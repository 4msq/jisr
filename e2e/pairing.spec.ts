import { test, expect } from '@playwright/test';
import path from 'node:path';
import { pairPhoneWithDesktop, SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

test('M1: pairing flow, presence, screenshots, and revoke', async ({ page }) => {
  const rig = await startServerAndDesktop();
  try {
    await pairPhoneWithDesktop(rig, page, { screenshots: true });

    // Navigate Home
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await expect(page.getByText('متصل').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'فتح سطح المكتب' })).toBeEnabled();
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-home.png') });

    // Navigate Settings
    await page.getByRole('button', { name: 'الإعدادات' }).click();
    await expect(page.getByText('متاح للاتصال الآن')).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-settings.png') });
    await rig.desktopPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-paired.png') });

    // Revoke from phone Settings
    await page.getByRole('button', { name: 'إلغاء الاقتران وإنهاء الجلسة' }).click();

    // Disappears on both sides
    await expect(page.getByText('لا توجد أجهزة كمبيوتر مقترنة بعد')).toBeVisible();
    await expect(rig.desktopPage.getByText('الجوالات المقترنة (0)')).toBeVisible();
  } finally {
    await rig.cleanup();
  }
});

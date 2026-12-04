import { test, expect } from '@playwright/test';
import path from 'node:path';
import { pairPhoneWithDesktop, SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

test('Core Acceptance 5: Original icons, small screen (375x667) 5-tab RTL navigation & state preservation, Dark/Light themes, 125% text scale, open keyboard & >=44px touch targets', async ({
  page,
}) => {
  const rig = await startServerAndDesktop();

  try {
    // 1. Small mobile screen (iPhone SE 375x667)
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(rig.serverUrl);

    // Verify installed icon assets & dimensions
    for (const [iconUrl, expectedSize] of [
      ['/apple-touch-icon.png', 180],
      ['/icon-192.png', 192],
      ['/icon-512.png', 512],
      ['/icon-maskable-512.png', 512],
    ] as const) {
      const dims = await page.evaluate(async (u) => {
        const img = new Image();
        img.src = u;
        await img.decode();
        return { w: img.naturalWidth, h: img.naturalHeight };
      }, `${rig.serverUrl}${iconUrl}`);
      expect(dims).toEqual({ w: expectedSize, h: expectedSize });
    }

    const svgRes = await fetch(`${rig.serverUrl}/icon.svg`);
    expect(svgRes.status).toBe(200);
    const manifestRes = await fetch(`${rig.serverUrl}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);

    // 2. Verify Home pre-pairing CTA ("ربط الكمبيوتر") & 5 bottom tabs ordered right-to-left
    await expect(page.getByTestId('home-primary-cta')).toContainText('ربط الكمبيوتر');
    const tabNames = ['الرئيسية', 'الكمبيوتر', 'الملفات', 'المهام', 'المساعد'];
    const tabXs: number[] = [];
    for (const name of tabNames) {
      const link = page.getByRole('link', { name, exact: true });
      await expect(link).toBeVisible();
      const box = await link.boundingBox();
      expect(box).toBeTruthy();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      tabXs.push(box!.x);
    }
    // In RTL, "الرئيسية" (index 0) is rightmost (largest x) and "المساعد" (index 4) is leftmost (smallest x)
    for (let i = 0; i < tabXs.length - 1; i++) {
      expect(tabXs[i]).toBeGreaterThan(tabXs[i + 1]);
    }

    // 3. Pair with Windows PC & verify Windows 5-section sidebar + Desktop Light/Dark toggle
    await pairPhoneWithDesktop(rig, page);
    for (const winTab of ['الرئيسية', 'الكمبيوتر', 'الملفات', 'المهام', 'المساعد']) {
      const btn = rig.desktopPage.locator('.win-sidebar').getByRole('button', { name: winTab, exact: true });
      await expect(btn).toBeVisible();
    }
    await rig.desktopPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-5tabs-dark.png') });
    await rig.desktopPage.getByRole('button', { name: 'الوضع الفاتح' }).click();
    await expect(rig.desktopPage.locator('html')).toHaveAttribute('data-theme', 'light');
    await rig.desktopPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-5tabs-light.png') });
    await rig.desktopPage.getByRole('button', { name: 'الوضع الداكن' }).click();

    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await expect(page.getByTestId('home-primary-cta')).toContainText('فتح سطح المكتب');

    // 4. Verify per-tab context preservation across navigation (Files search, Tasks weekly view, Assistant draft)
    await page.getByRole('link', { name: 'الملفات' }).click();
    await page.getByTestId('downloads-search-input').fill('ملف تجريبي');

    await page.getByRole('link', { name: 'المهام' }).click();
    await page.getByRole('button', { name: 'أسبوعي', exact: true }).click();

    await page.getByRole('link', { name: 'المساعد' }).click();
    await page.getByTestId('assistant-input').fill('مسودة رسالة محفوظة');

    // Navigate back through tabs and assert every state stayed intact
    await page.getByRole('link', { name: 'الملفات' }).click();
    await expect(page.getByTestId('downloads-search-input')).toHaveValue('ملف تجريبي');

    await page.getByRole('link', { name: 'المهام' }).click();
    await expect(page.getByText('الأسبوع السابق')).toBeVisible();

    await page.getByRole('link', { name: 'المساعد' }).click();
    await expect(page.getByTestId('assistant-input')).toHaveValue('مسودة رسالة محفوظة');

    // 5. Back button behavior & Dark / Light mode toggle
    await page.getByRole('button', { name: 'الإعدادات' }).click();
    await expect(page.getByText('المظهر والوضع البصري')).toBeVisible();
    await page.getByTestId('theme-btn-light').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-settings-light.png') });

    await page.getByTestId('theme-btn-dark').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.getByRole('button', { name: 'تذكيرات الاتصال وتوثيق الرقم' }).click();
    await expect(page.getByText('توثيق رقم الهاتف للمكالمات')).toBeVisible();
    await page.getByRole('button', { name: 'رجوع' }).click();
    await expect(page.getByText('المظهر والوضع البصري')).toBeVisible();

    // 6. Enlarged Arabic text (125%) + Open Virtual Keyboard during Chat & Task Editing + >= 44px touch targets
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '125%';
      document.documentElement.style.setProperty('--kb-offset', '220px');
      document.documentElement.classList.add('kb-open');
    });

    await page.goto(`${rig.serverUrl}/assistant`);
    const sendBtn = page.getByTestId('assistant-send-btn');
    await expect(sendBtn).toBeVisible();
    // Measure after the route-entry scale animation settles (infinite pulses excluded).
    await page.waitForFunction(() =>
      document.getAnimations().every((an) => an.playState !== 'running' || an.effect?.getTiming().iterations === Infinity)
    );
    const sendBox = await sendBtn.boundingBox();
    expect(sendBox).toBeTruthy();
    expect(sendBox!.height).toBeGreaterThanOrEqual(44);
    expect(sendBox!.width).toBeGreaterThanOrEqual(44);
    expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(667);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-a11y-125-kb-chat.png') });

    await page.evaluate(() => {
      document.documentElement.classList.remove('kb-open');
      document.documentElement.style.setProperty('--kb-offset', '0px');
    });
    await page.getByRole('link', { name: 'المهام' }).click();
    await page.getByRole('button', { name: 'مهمة جديدة' }).click();
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--kb-offset', '220px');
      document.documentElement.classList.add('kb-open');
    });
    const saveTaskBtn = page.getByRole('button', { name: 'حفظ', exact: true });
    await saveTaskBtn.scrollIntoViewIfNeeded();
    await expect(saveTaskBtn).toBeVisible();
    const saveBox = await saveTaskBtn.boundingBox();
    expect(saveBox!.height).toBeGreaterThanOrEqual(44);
  } finally {
    await rig.cleanup();
  }
});

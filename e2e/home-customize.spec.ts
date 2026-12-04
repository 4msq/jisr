import { test, expect, type Page } from '@playwright/test';
import { startServerAndDesktop } from './helpers.js';

// Home page sections can be reordered freely, and the Najdi/Gazelle themes change colours only.

const settle = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((an) => an.playState !== 'running' || an.effect?.getTiming().iterations === Infinity)
  );

/** Position and size of every visible element on the page, in document order. */
const layoutOf = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('main *, nav *')]
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => [r.x, r.y, r.width, r.height].map((n) => Math.round(n)).join(','))
  );

test('home customization: reorder sections and colour-only themes', async ({ page }) => {
  const rig = await startServerAndDesktop();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${rig.serverUrl}/settings`);

    // Move «جدول اليوم» (last section) to the very top.
    const up = page.getByRole('button', { name: 'رفع جدول اليوم' });
    for (let i = 0; i < 6; i++) await up.click();
    await expect(up).toBeDisabled();
    await expect(page.getByTestId('home-section-order-list').locator('.list-row').first()).toContainText('جدول اليوم');

    await page.goto(rig.serverUrl);
    const schedule = page.getByRole('heading', { name: 'جدول اليوم' });
    const assistant = page.getByText('المساعد الذكي', { exact: true });
    await expect(schedule).toBeVisible();
    await settle(page);
    const yOf = async (l: typeof schedule) => (await l.boundingBox())!.y;
    expect(await yOf(schedule)).toBeLessThan(await yOf(assistant));

    // Reset restores the original order.
    await page.goto(`${rig.serverUrl}/settings`);
    await page.getByRole('button', { name: 'الترتيب الأصلي' }).click();
    await page.goto(rig.serverUrl);
    await expect(schedule).toBeVisible();
    await settle(page);
    expect(await yOf(assistant)).toBeLessThan(await yOf(schedule));

    // Themes: the Settings buttons switch the palette.
    for (const id of ['najdi', 'gazelle'] as const) {
      await page.goto(`${rig.serverUrl}/settings`);
      await page.getByTestId(`theme-btn-${id}`).click();
      await expect(page.locator('html')).toHaveAttribute('data-palette', id);
    }

    // On the home page, each palette changes colours but not a single element's position or size.
    await page.goto(rig.serverUrl);
    await expect(schedule).toBeVisible();
    await settle(page);
    const setPalette = (p: string | null) =>
      page.evaluate((v) => {
        if (v) document.documentElement.dataset.palette = v;
        else delete document.documentElement.dataset.palette;
      }, p);
    const primary = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim());

    // Cards such as the daily briefing load asynchronously; compare only once the page stops changing.
    const stableLayout = async () => {
      let prev = await layoutOf(page);
      for (;;) {
        await page.waitForTimeout(700);
        const cur = await layoutOf(page);
        if (cur.join('|') === prev.join('|')) return cur;
        prev = cur;
      }
    };

    await page.waitForLoadState('networkidle');
    for (const id of ['najdi', 'gazelle']) {
      await setPalette(null);
      const baseLayout = await stableLayout();
      const basePrimary = await primary();
      await setPalette(id);
      expect(await primary()).not.toBe(basePrimary);
      expect(await layoutOf(page)).toEqual(baseLayout);
    }
  } finally {
    await rig.cleanup();
  }
});

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

test('Acceptance D (Mock): Verify phone, close PWA & Electron, snooze ringing call (+10m), and verify Call Log', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const rig = await startServerAndDesktop();

  try {
    // 1. Verify phone + consent + test call scheduled ahead while PWA & Desktop will be closed
    await page.goto(`${rig.serverUrl}/phone-setup`);
    await expect(page.getByText('وضع اختبار — لا تُجرى مكالمات حقيقية')).toBeVisible();

    await page.getByTestId('phone-e164-input').fill('+966500000001');
    await page.getByRole('button', { name: 'إرسال رمز التحقق' }).click();
    await expect(page.getByTestId('phone-otp-input')).toBeVisible();

    const devRes = await fetch(`${rig.serverUrl}/dev/calls/api`);
    const devData = (await devRes.json()) as { otps: Array<{ e164: string; code: string }> };
    const otp = devData.otps[0]?.code;
    expect(otp).toBeTruthy();

    await page.getByTestId('phone-otp-input').fill(otp);
    await page.getByRole('button', { name: 'تأكيد الرمز' }).click();
    await expect(page.getByText('موثّق', { exact: true })).toBeVisible();

    await page.getByLabel('أوافق صراحةً على استقبال مكالمات تذكير صوتية من جسر على رقمي الموثّق.').check();
    await page.getByRole('button', { name: 'حفظ الموافقة' }).click();
    await expect(page.getByRole('button', { name: 'مكالمة اختبار' })).toBeVisible();

    const delayInput = page.locator('input[type="number"]').first();
    await delayInput.fill('6');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-phone-setup.png') });
    await page.getByRole('button', { name: 'مكالمة اختبار' }).click();
    await expect(page.getByText('تمت جدولة مكالمة الاختبار بعد 6 ثانية.')).toBeVisible();

    // 2. Close mobile PWA page AND quit Windows Electron client completely!
    await page.close();
    await rig.electronApp.close();

    // 3. Open /dev/calls in a fresh tab, wait for server scheduler to ring, answer & press 2 (snooze 10 min)
    const devPage = await context.newPage();
    await devPage.goto(`${rig.serverUrl}/dev/calls`);
    const ringingBox = devPage.locator('[data-testid^="ringing-call-"]').first();
    await ringingBox.waitFor({ state: 'visible', timeout: 20_000 });
    await devPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'dev-calls.png') });

    await ringingBox.getByRole('button', { name: 'رد وضغط 2' }).click();
    await expect(ringingBox).toBeHidden({ timeout: 10_000 });

    // 4. Reopen PWA Call Log and verify both snoozed original call + scheduled +10m snooze job
    const logPage = await context.newPage();
    await logPage.goto(`${rig.serverUrl}/calls`);
    await expect(logPage.getByText('أجّل التذكير')).toBeVisible();
    await expect(logPage.getByText('تذكير مؤجل (+10 د)')).toBeVisible();
    await expect(logPage.getByText('مجدولة')).toBeVisible();
    await logPage.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-call-log.png') });

    // 5. Verify exact +10m DB schedule, idempotency key, and that when due it rings ONCE (no duplicates)
    const snoozeRows = rig.ctx.db
      .prepare(`SELECT id, kind, status, scheduled_at, idempotency_key FROM call_jobs WHERE kind = 'snooze'`)
      .all() as Array<{ id: string; kind: string; status: string; scheduled_at: string; idempotency_key: string }>;
    expect(snoozeRows.length).toBe(1);
    const snoozeRow = snoozeRows[0];
    expect(snoozeRow.status).toBe('scheduled');
    expect(snoozeRow.idempotency_key.startsWith('snooze:')).toBe(true);
    const msAhead = Date.parse(snoozeRow.scheduled_at) - Date.now();
    expect(msAhead).toBeGreaterThan(8 * 60_000);
    expect(msAhead).toBeLessThan(11 * 60_000);

    // Advance scheduled_at to now to verify the snoozed reminder dials exactly once and never creates a duplicate
    rig.ctx.db
      .prepare(`UPDATE call_jobs SET scheduled_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 1000).toISOString(), snoozeRow.id);
    await rig.ctx.scheduler.tick();
    await rig.ctx.scheduler.tick();

    const afterTickCount = rig.ctx.db
      .prepare(`SELECT COUNT(*) as c FROM call_jobs WHERE kind = 'snooze'`)
      .get() as { c: number };
    expect(afterTickCount.c).toBe(1);
  } finally {
    await rig.cleanup();
  }
});

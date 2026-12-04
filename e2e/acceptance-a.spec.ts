import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { pairPhoneWithDesktop, SCREENSHOTS_DIR, startServerAndDesktop } from './helpers.js';

interface TraceLine {
  ts: number;
  t: 'move' | 'button' | 'wheel' | 'key' | 'text';
  monitorId?: string;
  u?: number;
  v?: number;
  x?: number;
  y?: number;
  btn?: 'left' | 'right' | 'middle';
  action?: 'down' | 'up';
  vk?: number;
  s?: string;
  helperOk?: boolean;
  helperError?: string;
}

function readTrace(traceFile: string): TraceLine[] {
  if (!fs.existsSync(traceFile)) return [];
  return fs
    .readFileSync(traceFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceLine);
}

async function computeVideoClickCoords(
  videoLocator: ReturnType<import('@playwright/test').Page['locator']>,
  u: number,
  v: number
) {
  const info = await videoLocator.evaluate((el) => {
    const vid = el as HTMLVideoElement;
    const rect = vid.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      vw: vid.videoWidth || 1920,
      vh: vid.videoHeight || 1080,
    };
  });
  const elemAspect = info.width / info.height;
  const videoAspect = info.vw / info.vh;
  let cw: number, ch: number, cl: number, ct: number;
  if (videoAspect > elemAspect) {
    cw = info.width;
    ch = info.width / videoAspect;
    cl = info.left;
    ct = info.top + (info.height - ch) / 2;
  } else {
    ch = info.height;
    cw = info.height * videoAspect;
    ct = info.top;
    cl = info.left + (info.width - cw) / 2;
  }
  return { x: cl + u * cw, y: ct + v * ch };
}

test('Acceptance A: dual monitors, control Monitor 2 (x<0), gestures, keyboard, view-only, dual frame decode & stats', async ({
  page,
}) => {
  const traceFile = path.join(
    fs.mkdtempSync(path.join(process.env.TEMP || 'C:/Windows/Temp', 'jisr-trace-')),
    'input-trace.jsonl'
  );
  const rig = await startServerAndDesktop([], { JISR_INPUT_TRACE_LOG: traceFile });

  try {
    // 1. Pair & open live desktop from Home
    await pairPhoneWithDesktop(rig, page);
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await page.getByRole('button', { name: 'فتح سطح المكتب' }).click();
    await rig.desktopPage.getByRole('button', { name: 'سماح' }).click();

    // 2. Both monitors stream live in dual mode
    const stage1 = page.getByTestId('monitor-stage-1');
    const stage2 = page.getByTestId('monitor-stage-2');
    await stage1.waitFor({ state: 'visible' });
    await stage2.waitFor({ state: 'visible' });

    const video1 = page.getByTestId('video-mon-1');
    const video2 = page.getByTestId('video-mon-2');
    await expect.poll(async () => video1.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
    await expect.poll(async () => video2.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-dual.png') });

    // 3. Focus Monitor 2 (left, x < 0)
    await stage2.click();
    await expect(stage1).toBeHidden();
    await expect(stage2).toBeVisible();

    // Wait a tick for gesture listener attachment
    await page.waitForTimeout(250);

    // 4. Tap corresponding to physical (-1700, 250) on DISPLAY2 (u = 220/1920, v = 250/1080)
    const tapPos = await computeVideoClickCoords(video2, 220 / 1920, 250 / 1080);
    await page.mouse.click(tapPos.x, tapPos.y);

    await expect
      .poll(
        () => {
          const btns = readTrace(traceFile).filter(
            (e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2'
          );
          return btns.length;
        },
        { timeout: 10_000 }
      )
      .toBeGreaterThanOrEqual(2);

    const btnTrace = readTrace(traceFile).filter(
      (e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2'
    );
    expect(btnTrace[0].action).toBe('down');
    expect(btnTrace[1].action).toBe('up');
    expect(Math.abs((btnTrace[0].x ?? 0) - -1700)).toBeLessThanOrEqual(3);
    expect(Math.abs((btnTrace[0].y ?? 0) - 250)).toBeLessThanOrEqual(3);

    // 5. Long-press drag (hold 420ms, move, release) using touch PointerEvents
    const dragStart = await computeVideoClickCoords(video2, 0.25, 0.35);
    const dragEnd = await computeVideoClickCoords(video2, 0.55, 0.65);

    const countBeforeDrag = readTrace(traceFile).length;
    await video2.evaluate(
      (el, { sx, sy }) => {
        el.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerId: 42,
            pointerType: 'touch',
            clientX: sx,
            clientY: sy,
            bubbles: true,
          })
        );
      },
      { sx: dragStart.x, sy: dragStart.y }
    );
    await page.waitForTimeout(430);
    await video2.evaluate(
      (el, { ex, ey }) => {
        el.dispatchEvent(
          new PointerEvent('pointermove', {
            pointerId: 42,
            pointerType: 'touch',
            clientX: ex,
            clientY: ey,
            bubbles: true,
          })
        );
        el.dispatchEvent(
          new PointerEvent('pointerup', {
            pointerId: 42,
            pointerType: 'touch',
            clientX: ex,
            clientY: ey,
            bubbles: true,
          })
        );
      },
      { ex: dragEnd.x, ey: dragEnd.y }
    );

    await expect
      .poll(
        () => {
          const slice = readTrace(traceFile).slice(countBeforeDrag);
          return slice.some((e) => e.t === 'button' && e.btn === 'left' && e.action === 'up');
        },
        { timeout: 10_000 }
      )
      .toBe(true);

    const dragSlice = readTrace(traceFile).slice(countBeforeDrag);
    const downEv = dragSlice.find((e) => e.t === 'button' && e.btn === 'left' && e.action === 'down');
    const upEv = dragSlice.find((e) => e.t === 'button' && e.btn === 'left' && e.action === 'up');
    expect(downEv).toBeTruthy();
    expect(upEv).toBeTruthy();
    expect(upEv!.x).not.toBe(downEv!.x);

    // 6. Mouse wheel scroll on video
    const countBeforeWheel = readTrace(traceFile).length;
    await page.mouse.move(dragEnd.x, dragEnd.y);
    await page.mouse.wheel(0, 120);
    await expect
      .poll(() => readTrace(traceFile).slice(countBeforeWheel).some((e) => e.t === 'wheel'), {
        timeout: 10_000,
      })
      .toBe(true);

    // 7. Type Arabic + English text via hidden keyboard input
    const countBeforeText = readTrace(traceFile).length;
    await page.getByRole('button', { name: 'لوحة المفاتيح' }).click();
    const kbInput = page.getByTestId('remote-keyboard-input');
    await kbInput.focus();
    await kbInput.pressSequentially('مرحبا Jisr 123', { delay: 20 });

    await expect
      .poll(
        () =>
          readTrace(traceFile)
            .slice(countBeforeText)
            .filter((e) => e.t === 'text')
            .map((e) => e.s || '')
            .join(''),
        { timeout: 10_000 }
      )
      .toBe('مرحبا Jisr 123');

    // 8. Press Ctrl (sticky) then Esc on key bar => 0x11 down, 0x1B down, 0x1B up, 0x11 up
    const countBeforeKeybar = readTrace(traceFile).length;
    await page.getByRole('button', { name: 'CTRL', exact: true }).click();
    await page.getByRole('button', { name: 'Esc', exact: true }).click();

    await expect
      .poll(
        () => readTrace(traceFile).slice(countBeforeKeybar).filter((e) => e.t === 'key').length,
        { timeout: 10_000 }
      )
      .toBeGreaterThanOrEqual(4);

    const keySeq = readTrace(traceFile)
      .slice(countBeforeKeybar)
      .filter((e) => e.t === 'key')
      .map((e) => `${e.vk}:${e.action}`);
    expect(keySeq.slice(0, 4)).toEqual(['17:down', '27:down', '27:up', '17:up']);

    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-focus-mon2.png') });

    // 9. Toggle "مشاهدة فقط" and verify no new trace lines appear after tapping
    await page.getByRole('button', { name: 'مشاهدة فقط' }).click();
    const countViewOnly = readTrace(traceFile).length;
    await page.mouse.click(tapPos.x, tapPos.y);
    await page.waitForTimeout(300);
    expect(readTrace(traceFile).length).toBe(countViewOnly);

    // 10. Return to dual mode & open stats
    await page.getByRole('button', { name: 'العودة للشاشات المشتركة' }).click();
    await expect(stage1).toBeVisible();
    await expect(stage2).toBeVisible();

    await page.getByRole('button', { name: 'الإحصاءات' }).click();
    const statsPanel = page.getByTestId('stats-panel');
    await statsPanel.waitFor({ state: 'visible' });

    const readFrames = async () => {
      const els = await page.locator('[data-testid^="stat-stream-"]').all();
      const map: Record<string, number> = {};
      for (const el of els) {
        const id = await el.getAttribute('data-testid');
        const frames = Number(await el.getAttribute('data-frames-decoded'));
        if (id) map[id] = frames;
      }
      return map;
    };

    await expect.poll(async () => Object.keys(await readFrames()).length, { timeout: 10_000 }).toBe(2);
    const t0 = await readFrames();
    await expect
      .poll(
        async () => {
          const t1 = await readFrames();
          return Object.keys(t0).every((k) => (t1[k] ?? 0) > (t0[k] ?? 0));
        },
        { timeout: 10_000 }
      )
      .toBe(true);

    const statsText = await statsPanel.textContent();
    console.log('ACCEPTANCE_A_STATS:', statsText);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-dual-stats.png') });

    // 11. Navigate to Home via "العودة للتطبيق" while keeping session active, then resume via "العودة إلى الجلسة"
    await page.getByTestId('return-to-app-btn').click();
    await expect(page.getByTestId('home-pc-presence')).toContainText('جلسة نشطة');
    await expect(page.getByTestId('home-primary-cta')).toContainText('العودة إلى الجلسة');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-home-active-session.png') });

    await page.getByTestId('home-primary-cta').click();
    await expect(stage1).toBeVisible();
    await expect(stage2).toBeVisible();

    // 12. Switch to Landscape orientation, test Fullscreen collapsible floating toolbar (no click leak), and verify Monitor 2 click accuracy
    const viewOnlyBtn = page.getByRole('button', { name: 'مشاهدة فقط' });
    if ((await viewOnlyBtn.getAttribute('aria-pressed')) === 'true') {
      await viewOnlyBtn.click(); // re-enable control
    }
    await stage2.click();
    await expect(stage2).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(300);

    const countBeforeFsToolbar = readTrace(traceFile).length;
    await page.getByTestId('fullscreen-toggle-btn').click();
    await expect(page.getByTestId('fs-floating-toolbar')).toBeVisible();
    await page.getByTestId('fs-collapse-toggle').click();
    await page.getByTestId('fs-collapse-toggle').click();
    await page.getByTestId('fs-exit-btn').click();
    expect(readTrace(traceFile).length).toBe(countBeforeFsToolbar);

    // Click physical (-1500, 360) on DISPLAY2 in landscape (u = 420/1920, v = 360/1080)
    const countBeforeLandscapeClick = readTrace(traceFile).length;
    // In a 390px-tall landscape view Monitor 2 sits below the fold; scroll it clear of the tab bar first.
    await video2.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const landPos = await computeVideoClickCoords(video2, 420 / 1920, 360 / 1080);
    await page.mouse.click(landPos.x, landPos.y);

    await expect
      .poll(
        () =>
          readTrace(traceFile)
            .slice(countBeforeLandscapeClick)
            .filter((e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2').length,
        { timeout: 10_000 }
      )
      .toBeGreaterThanOrEqual(2);

    const landBtn = readTrace(traceFile)
      .slice(countBeforeLandscapeClick)
      .find((e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2' && e.action === 'down');
    expect(landBtn).toBeTruthy();
    expect(Math.abs((landBtn!.x ?? 0) - -1500)).toBeLessThanOrEqual(3);
    expect(Math.abs((landBtn!.y ?? 0) - 360)).toBeLessThanOrEqual(3);

    // 13. End session & assert desktop active banner disappears
    await expect(rig.desktopPage.getByText('جلسة نشطة الآن')).toBeVisible();
    await page.getByRole('button', { name: 'إنهاء' }).click();
    await expect(rig.desktopPage.getByText('جلسة نشطة الآن')).toBeHidden();
  } finally {
    await rig.cleanup();
    try {
      fs.rmSync(path.dirname(traceFile), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

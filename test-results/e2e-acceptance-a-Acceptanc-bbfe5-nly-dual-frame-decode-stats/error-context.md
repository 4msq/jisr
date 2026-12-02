# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: e2e\acceptance-a.spec.ts >> Acceptance A: dual monitors, control Monitor 2 (x<0), gestures, keyboard, view-only, dual frame decode & stats
- Location: e2e\acceptance-a.spec.ts:65:1

# Error details

```
Error: expect(received).toBeGreaterThanOrEqual(expected)

Expected: >= 2
Received:    0

Call Log:
- Timeout 10000ms exceeded while waiting on the predicate
```

# Page snapshot

```yaml
- generic [ref=e3]:
  - banner [ref=e4]:
    - generic [ref=e5]:
      - generic [ref=e6]: جسر
      - generic [aria-hidden]: المهام
      - generic [ref=e10]:
        - generic [ref=e11]: غير متصل بالخادم
        - button "الإعدادات" [ref=e14] [cursor=pointer]
  - main [ref=e18]:
    - generic [ref=e19]:
      - heading "المهام" [level=1] [ref=e21]
      - generic [ref=e22]:
        - generic [ref=e24]:
          - generic [ref=e25]:
            - button "يومي" [ref=e26] [cursor=pointer]
            - button "أسبوعي" [ref=e27] [cursor=pointer]
          - generic [ref=e28]:
            - button "مزامنة" [ref=e29] [cursor=pointer]
            - button "مهمة جديدة" [ref=e35] [cursor=pointer]
        - generic [ref=e38]:
          - generic [ref=e39]:
            - button "السابق" [ref=e40] [cursor=pointer]
            - strong [ref=e42]: الأربعاء، 2 ديسمبر 2026
            - button "التالي" [ref=e43] [cursor=pointer]
          - generic [ref=e44]:
            - heading "المواعيد حسب الساعة (0)" [level=2] [ref=e49]
            - generic [ref=e50]: لا توجد مواعيد ثابتة في هذا اليوم.
          - generic [ref=e51]:
            - heading "المهام المرنة (0)" [level=2] [ref=e55]
            - generic [ref=e56]: لا توجد مهام مرنة لهذا اليوم.
  - navigation "التنقل الرئيسي":
    - generic [ref=e57]:
      - link "الرئيسية" [ref=e58] [cursor=pointer]:
        - /url: /
      - link "الكمبيوتر" [ref=e64] [cursor=pointer]:
        - /url: /computer
      - link "الملفات" [ref=e69] [cursor=pointer]:
        - /url: /files
      - link "المهام" [active] [ref=e74] [cursor=pointer]:
        - /url: /tasks
      - link "المساعد" [ref=e80] [cursor=pointer]:
        - /url: /assistant
```

# Test source

```ts
  219 | 
  220 |     await expect
  221 |       .poll(
  222 |         () => readTrace(traceFile).slice(countBeforeKeybar).filter((e) => e.t === 'key').length,
  223 |         { timeout: 10_000 }
  224 |       )
  225 |       .toBeGreaterThanOrEqual(4);
  226 | 
  227 |     const keySeq = readTrace(traceFile)
  228 |       .slice(countBeforeKeybar)
  229 |       .filter((e) => e.t === 'key')
  230 |       .map((e) => `${e.vk}:${e.action}`);
  231 |     expect(keySeq.slice(0, 4)).toEqual(['17:down', '27:down', '27:up', '17:up']);
  232 | 
  233 |     await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-focus-mon2.png') });
  234 | 
  235 |     // 9. Toggle "مشاهدة فقط" and verify no new trace lines appear after tapping
  236 |     await page.getByRole('button', { name: 'مشاهدة فقط' }).click();
  237 |     const countViewOnly = readTrace(traceFile).length;
  238 |     await page.mouse.click(tapPos.x, tapPos.y);
  239 |     await page.waitForTimeout(300);
  240 |     expect(readTrace(traceFile).length).toBe(countViewOnly);
  241 | 
  242 |     // 10. Return to dual mode & open stats
  243 |     await page.getByRole('button', { name: 'العودة للشاشات المشتركة' }).click();
  244 |     await expect(stage1).toBeVisible();
  245 |     await expect(stage2).toBeVisible();
  246 | 
  247 |     await page.getByRole('button', { name: 'الإحصاءات' }).click();
  248 |     const statsPanel = page.getByTestId('stats-panel');
  249 |     await statsPanel.waitFor({ state: 'visible' });
  250 | 
  251 |     const readFrames = async () => {
  252 |       const els = await page.locator('[data-testid^="stat-stream-"]').all();
  253 |       const map: Record<string, number> = {};
  254 |       for (const el of els) {
  255 |         const id = await el.getAttribute('data-testid');
  256 |         const frames = Number(await el.getAttribute('data-frames-decoded'));
  257 |         if (id) map[id] = frames;
  258 |       }
  259 |       return map;
  260 |     };
  261 | 
  262 |     await expect.poll(async () => Object.keys(await readFrames()).length, { timeout: 10_000 }).toBe(2);
  263 |     const t0 = await readFrames();
  264 |     await expect
  265 |       .poll(
  266 |         async () => {
  267 |           const t1 = await readFrames();
  268 |           return Object.keys(t0).every((k) => (t1[k] ?? 0) > (t0[k] ?? 0));
  269 |         },
  270 |         { timeout: 10_000 }
  271 |       )
  272 |       .toBe(true);
  273 | 
  274 |     const statsText = await statsPanel.textContent();
  275 |     console.log('ACCEPTANCE_A_STATS:', statsText);
  276 |     await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-dual-stats.png') });
  277 | 
  278 |     // 11. Navigate to Home via "العودة للتطبيق" while keeping session active, then resume via "العودة إلى الجلسة"
  279 |     await page.getByTestId('return-to-app-btn').click();
  280 |     await expect(page.getByTestId('home-pc-presence')).toContainText('جلسة نشطة');
  281 |     await expect(page.getByTestId('home-primary-cta')).toContainText('العودة إلى الجلسة');
  282 |     await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-home-active-session.png') });
  283 | 
  284 |     await page.getByTestId('home-primary-cta').click();
  285 |     await expect(stage1).toBeVisible();
  286 |     await expect(stage2).toBeVisible();
  287 | 
  288 |     // 12. Switch to Landscape orientation, test Fullscreen collapsible floating toolbar (no click leak), and verify Monitor 2 click accuracy
  289 |     const viewOnlyBtn = page.getByRole('button', { name: 'مشاهدة فقط' });
  290 |     if ((await viewOnlyBtn.getAttribute('aria-pressed')) === 'true') {
  291 |       await viewOnlyBtn.click(); // re-enable control
  292 |     }
  293 |     await stage2.click();
  294 |     await expect(stage2).toBeVisible();
  295 |     await page.setViewportSize({ width: 844, height: 390 });
  296 |     await page.waitForTimeout(300);
  297 | 
  298 |     const countBeforeFsToolbar = readTrace(traceFile).length;
  299 |     await page.getByTestId('fullscreen-toggle-btn').click();
  300 |     await expect(page.getByTestId('fs-floating-toolbar')).toBeVisible();
  301 |     await page.getByTestId('fs-collapse-toggle').click();
  302 |     await page.getByTestId('fs-collapse-toggle').click();
  303 |     await page.getByTestId('fs-exit-btn').click();
  304 |     expect(readTrace(traceFile).length).toBe(countBeforeFsToolbar);
  305 | 
  306 |     // Click physical (-1500, 360) on DISPLAY2 in landscape (u = 420/1920, v = 360/1080)
  307 |     const countBeforeLandscapeClick = readTrace(traceFile).length;
  308 |     const landPos = await computeVideoClickCoords(video2, 420 / 1920, 360 / 1080);
  309 |     await page.mouse.click(landPos.x, landPos.y);
  310 | 
  311 |     await expect
  312 |       .poll(
  313 |         () =>
  314 |           readTrace(traceFile)
  315 |             .slice(countBeforeLandscapeClick)
  316 |             .filter((e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2').length,
  317 |         { timeout: 10_000 }
  318 |       )
> 319 |       .toBeGreaterThanOrEqual(2);
      |        ^ Error: expect(received).toBeGreaterThanOrEqual(expected)
  320 | 
  321 |     const landBtn = readTrace(traceFile)
  322 |       .slice(countBeforeLandscapeClick)
  323 |       .find((e) => e.t === 'button' && e.monitorId === '\\\\.\\DISPLAY2' && e.action === 'down');
  324 |     expect(landBtn).toBeTruthy();
  325 |     expect(Math.abs((landBtn!.x ?? 0) - -1500)).toBeLessThanOrEqual(3);
  326 |     expect(Math.abs((landBtn!.y ?? 0) - 360)).toBeLessThanOrEqual(3);
  327 | 
  328 |     // 13. End session & assert desktop active banner disappears
  329 |     await expect(rig.desktopPage.getByText('جلسة نشطة الآن')).toBeVisible();
  330 |     await page.getByRole('button', { name: 'إنهاء' }).click();
  331 |     await expect(rig.desktopPage.getByText('جلسة نشطة الآن')).toBeHidden();
  332 |   } finally {
  333 |     await rig.cleanup();
  334 |     try {
  335 |       fs.rmSync(path.dirname(traceFile), { recursive: true, force: true });
  336 |     } catch {
  337 |       // ignore
  338 |     }
  339 |   }
  340 | });
  341 | 
```
import { test, expect } from '@playwright/test';
import { pairPhoneWithDesktop, startServerAndDesktop } from './helpers.js';

// PC system sound reaches the phone during a live desktop session, and the mute button silences it.
test('PC audio: phone hears PC sound and can mute it', async ({ page }) => {
  // Record every media element that gets a stream with an audio track (the manager's hidden <audio>).
  await page.addInitScript(() => {
    const w = window as unknown as { __pcAudioEls: HTMLMediaElement[] };
    w.__pcAudioEls = [];
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      configurable: true,
      get() {
        return desc.get!.call(this);
      },
      set(v: MediaStream | null) {
        if (v && v.getAudioTracks().length > 0) w.__pcAudioEls.push(this);
        desc.set!.call(this, v);
      },
    });
  });

  const rig = await startServerAndDesktop();
  try {
    await pairPhoneWithDesktop(rig, page);
    await page.getByRole('button', { name: 'العودة إلى الرئيسية' }).click();
    await page.getByRole('button', { name: 'فتح سطح المكتب' }).click();
    await rig.desktopPage.getByRole('button', { name: 'سماح' }).click();

    const audioBtn = page.getByTestId('pc-audio-btn');
    await audioBtn.waitFor({ state: 'visible', timeout: 30_000 });

    // Play a tone on the PC and measure it on the phone's received audio track.
    await rig.desktopPage.evaluate(() => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      // Loopback level follows the PC's volume; a louder tone keeps the check well above silence (0).
    g.gain.value = 0.3;
      osc.frequency.value = 523;
      osc.connect(g).connect(ctx.destination);
      osc.start();
      setTimeout(() => {
        osc.stop();
        void ctx.close();
      }, 6000);
    });

    const peak = await page.evaluate(async () => {
      const w = window as unknown as { __pcAudioEls: HTMLMediaElement[] };
      const el = w.__pcAudioEls[w.__pcAudioEls.length - 1];
      const stream = el.srcObject as MediaStream;
      const ctx = new AudioContext();
      await ctx.resume();
      const an = ctx.createAnalyser();
      an.fftSize = 2048;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(2048);
      let max = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 4000) {
        an.getFloatTimeDomainData(buf);
        for (const v of buf) max = Math.max(max, Math.abs(v));
        await new Promise((r) => setTimeout(r, 50));
      }
      return max;
    });
    expect(peak).toBeGreaterThan(0.005);

    const isMuted = () =>
      page.evaluate(() => {
        const w = window as unknown as { __pcAudioEls: HTMLMediaElement[] };
        return w.__pcAudioEls[w.__pcAudioEls.length - 1].muted;
      });

    // Start state follows autoplay policy; force a known state through the button.
    if (await isMuted()) await audioBtn.click();
    await expect(audioBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await isMuted()).toBe(false);

    await audioBtn.click();
    await expect(audioBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(audioBtn).toContainText('الصوت مكتوم');
    expect(await isMuted()).toBe(true);

    await audioBtn.click();
    await expect(audioBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await isMuted()).toBe(false);
  } finally {
    await rig.cleanup();
  }
});

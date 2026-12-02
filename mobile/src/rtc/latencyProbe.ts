import type { PhoneRtcSession } from './session';

export type LatencyProbeResult =
  | {
      ok: true;
      samplesMs: number[];
      medianMs: number;
      p95Ms: number;
      minMs: number;
      maxMs: number;
    }
  | {
      ok: false;
      reason: string;
      timeouts: number;
    };

function sampleCornerLuminance(video: HTMLVideoElement, canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || video.videoWidth === 0 || video.videoHeight === 0) return 0;
  // Sample top-left patch (around x:24..44, y:24..44 in the video stream)
  const sx = Math.min(28, Math.max(0, video.videoWidth - 20));
  const sy = Math.min(28, Math.max(0, video.videoHeight - 20));
  ctx.drawImage(video, sx, sy, 16, 16, 0, 0, 16, 16);
  const data = ctx.getImageData(0, 0, 16, 16).data;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
  }
  return sum / (data.length / 4);
}

export async function runLatencyProbe(
  video: HTMLVideoElement,
  session: PhoneRtcSession,
  monitorId?: string,
  totalSamples = 30
): Promise<LatencyProbeResult> {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;

  const samplesMs: number[] = [];
  let timeouts = 0;

  try {
    // Initialize probe window to black and wait 250ms
    session.sendControl({ t: 'probe', seq: 0, color: 'black', ts: Date.now(), monitorId });
    await new Promise((r) => setTimeout(r, 250));

    for (let i = 1; i <= totalSamples; i++) {
      const targetColor: 'black' | 'white' = i % 2 === 1 ? 'white' : 'black';
      const expectBright = targetColor === 'white';
      const baselineLum = sampleCornerLuminance(video, canvas);

      const start = performance.now();
      session.sendControl({ t: 'probe', seq: i, color: targetColor, ts: Date.now(), monitorId });

      const result = await new Promise<{ ms: number; timedOut: boolean }>((resolve) => {
        let done = false;
        const timeout = window.setTimeout(() => {
          if (!done) {
            done = true;
            resolve({ ms: performance.now() - start, timedOut: true });
          }
        }, 1200);

        const checkFrame = () => {
          if (done) return;
          const lum = sampleCornerLuminance(video, canvas);
          const flipped = expectBright
            ? lum > Math.max(170, baselineLum + 60)
            : lum < Math.min(90, baselineLum - 60);

          if (flipped) {
            done = true;
            clearTimeout(timeout);
            resolve({ ms: performance.now() - start, timedOut: false });
            return;
          }
          if ('requestVideoFrameCallback' in video) {
            video.requestVideoFrameCallback(checkFrame);
          } else {
            requestAnimationFrame(checkFrame);
          }
        };

        if ('requestVideoFrameCallback' in video) {
          video.requestVideoFrameCallback(checkFrame);
        } else {
          requestAnimationFrame(checkFrame);
        }
      });

      if (result.timedOut) {
        timeouts++;
      } else {
        samplesMs.push(Number(result.ms.toFixed(1)));
      }
      await new Promise((r) => setTimeout(r, 35));
    }
  } finally {
    session.sendControl({ t: 'probe_stop' });
  }

  if (timeouts > totalSamples / 2 || samplesMs.length === 0) {
    return {
      ok: false,
      timeouts,
      reason:
        'تعذّر رصد مؤشر القياس في البث — شغّل عميل الكمبيوتر على سطح المكتب التفاعلي (ليس داخل جلسة معزولة) ثم أعد القياس',
    };
  }

  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));

  return {
    ok: true,
    samplesMs,
    medianMs: Number(medianMs.toFixed(1)),
    p95Ms: Number(sorted[p95Idx].toFixed(1)),
    minMs: sorted[0] ?? 0,
    maxMs: sorted[sorted.length - 1] ?? 0,
  };
}

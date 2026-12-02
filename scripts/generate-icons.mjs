import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'mobile', 'public');
const DESKTOP_ASSETS = path.join(REPO_ROOT, 'desktop', 'assets');
const ICON_SVG_PATH = path.join(PUBLIC_DIR, 'icon.svg');
const MASKABLE_SVG_PATH = path.join(PUBLIC_DIR, 'icon-maskable.svg');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(DESKTOP_ASSETS, { recursive: true });

function buildIcoFromPngBuffers(entries) {
  const count = entries.length;
  const headerSize = 6 + count * 16;
  let offset = headerSize;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  entries.forEach((item, i) => {
    const pos = 6 + i * 16;
    header.writeUInt8(item.size >= 256 ? 0 : item.size, pos); // width
    header.writeUInt8(item.size >= 256 ? 0 : item.size, pos + 1); // height
    header.writeUInt8(0, pos + 2); // palette
    header.writeUInt8(0, pos + 3); // reserved
    header.writeUInt16LE(1, pos + 4); // color planes
    header.writeUInt16LE(32, pos + 6); // bpp
    header.writeUInt32LE(item.buf.length, pos + 8); // size
    header.writeUInt32LE(offset, pos + 12); // offset
    offset += item.buf.length;
  });

  return Buffer.concat([header, ...entries.map((e) => e.buf)]);
}

async function renderSvgIcon(page, svgMarkup, size, opts = {}) {
  const { transparent = true, activeBadge = false } = opts;
  await page.setViewportSize({ width: size, height: size });
  const badgeSize = Math.max(7, Math.round(size * 0.3));
  const badgeBorder = Math.max(1.5, Math.round(size * 0.06));
  const badgeOffset = Math.max(1, Math.round(size * 0.03));

  await page.setContent(
    `<!doctype html><html><head><style>
      *{box-sizing:border-box;}
      html,body{
        margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;
        background:${transparent ? 'transparent' : '#181C28'};
        display:flex;align-items:center;justify-content:center;
      }
      .wrap{
        position:relative;
        width:${size}px;
        height:${size}px;
        display:flex;
        align-items:center;
        justify-content:center;
      }
      .wrap svg{
        width:100%;
        height:100%;
        display:block;
      }
      .badge{
        position:absolute;
        top:${badgeOffset}px;
        left:${badgeOffset}px;
        width:${badgeSize}px;
        height:${badgeSize}px;
        border-radius:999px;
        background:#30D158;
        border:${badgeBorder}px solid #151924;
      }
    </style></head><body>
      <div class="wrap">
        ${svgMarkup}
        ${activeBadge ? '<div class="badge"></div>' : ''}
      </div>
    </body></html>`
  );
  return await page.screenshot({ type: 'png', omitBackground: transparent });
}

const main = async () => {
  if (!fs.existsSync(ICON_SVG_PATH) || !fs.existsSync(MASKABLE_SVG_PATH)) {
    throw new Error('SVG icon sources missing in mobile/public');
  }
  const circleSvg = fs.readFileSync(ICON_SVG_PATH, 'utf8');
  const maskableSvg = fs.readFileSync(MASKABLE_SVG_PATH, 'utf8');

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ deviceScaleFactor: 1 });
    const page = await context.newPage();

    // Mobile PWA & iOS Home Screen icons
    const png512 = await renderSvgIcon(page, circleSvg, 512, { transparent: true });
    const png192 = await renderSvgIcon(page, circleSvg, 192, { transparent: true });
    // Full-bleed for iOS apple-touch-icon & Android maskable (OS applies native squircle mask)
    const pngMaskable512 = await renderSvgIcon(page, maskableSvg, 512, { transparent: false });
    const appleTouch180 = await renderSvgIcon(page, maskableSvg, 180, { transparent: false });

    fs.writeFileSync(path.join(PUBLIC_DIR, 'icon-512.png'), png512);
    fs.writeFileSync(path.join(PUBLIC_DIR, 'icon-192.png'), png192);
    fs.writeFileSync(path.join(PUBLIC_DIR, 'icon-maskable-512.png'), pngMaskable512);
    fs.writeFileSync(path.join(PUBLIC_DIR, 'apple-touch-icon.png'), appleTouch180);

    // Windows ICO (16, 32, 48, 64, 128, 256) + PNGs for taskbar & tray
    const png256 = await renderSvgIcon(page, circleSvg, 256, { transparent: true });
    const png128 = await renderSvgIcon(page, circleSvg, 128, { transparent: true });
    const png64 = await renderSvgIcon(page, circleSvg, 64, { transparent: true });
    const png48 = await renderSvgIcon(page, circleSvg, 48, { transparent: true });
    const png32 = await renderSvgIcon(page, circleSvg, 32, { transparent: true });
    const png16 = await renderSvgIcon(page, circleSvg, 16, { transparent: true });
    const trayActive32 = await renderSvgIcon(page, circleSvg, 32, { transparent: true, activeBadge: true });

    const icoBuf = buildIcoFromPngBuffers([
      { size: 16, buf: png16 },
      { size: 32, buf: png32 },
      { size: 48, buf: png48 },
      { size: 64, buf: png64 },
      { size: 128, buf: png128 },
      { size: 256, buf: png256 },
    ]);

    // Write fresh cache-busting filename + legacy filenames so all references match
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'jisr-atom.ico'), icoBuf);
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'jisr-pro.ico'), icoBuf);
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'jisr.ico'), icoBuf);
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'icon-256.png'), png256);
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'tray-idle.png'), png32);
    fs.writeFileSync(path.join(DESKTOP_ASSETS, 'tray-active.png'), trayActive32);

    console.log('Generated all crisp dark glowing atom icons (iOS, PWA, Windows ICO/Taskbar/Tray).');
  } finally {
    await browser.close();
  }
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Renders the installable web app's icons (src/pwa/icons/*.png, 2026-12-04) from the owl of the festival's website
// (owl.png: iyakusai.com's img/icon.png, green on white), with Playwright's Chromium.
//
//   node scripts/pwa-icons/render.mjs
//
// The owl is lifted off its white ground (its opacity from the red channel, the colour with the most contrast) and
// redrawn in the site's green on white, with room around it. The PNGs are committed, so the build never runs this.
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';

const HERE = import.meta.dirname;
const OUT = path.resolve(HERE, '..', '..', 'src', 'pwa', 'icons');
const SOURCE = `data:image/png;base64,${readFileSync(path.join(HERE, 'owl.png')).toString('base64')}`;
const ICONS = [
  // [file, side, owl width as a share of the side, corner radius as a share of the side, ground (null: transparent), owl]
  ['app-192.png', 192, 0.74, 0.22, '#fff', '#238945'],
  ['app-512.png', 512, 0.74, 0.22, '#fff', '#238945'],
  // Maskable: full bleed; the owl fits in the safe circle (80% of the side).
  ['app-maskable-512.png', 512, 0.6, 0, '#fff', '#238945'],
  // iOS rounds the corners itself and shows transparency as black: full bleed.
  ['apple-touch-icon.png', 180, 0.72, 0, '#fff', '#238945'],
  // The notifications' small icon on Android's status bar (2026-12-04): only its shape counts, white on nothing.
  ['badge-96.png', 96, 0.92, 0, null, '#fff'],
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const [file, side, share, radius, ground, ink] of ICONS) {
  const dataUrl = await page.evaluate(
    async ({ source, side, share, radius, ground, ink }) => {
      const img = new Image();
      img.src = source;
      await img.decode();
      // The owl's drawn rows and columns, and its opacity per pixel.
      const src = new OffscreenCanvas(img.width, img.height);
      const sctx = src.getContext('2d');
      sctx.drawImage(img, 0, 0);
      const data = sctx.getImageData(0, 0, img.width, img.height);
      let top = img.height, bottom = 0, left = img.width, right = 0;
      for (let y = 0; y < img.height; y += 1) {
        for (let x = 0; x < img.width; x += 1) {
          const i = (y * img.width + x) * 4;
          const alpha = Math.max(0, Math.min(255, Math.round(((255 - data.data[i]) / (255 - 35)) * 255)));
          data.data[i] = parseInt(ink.slice(1, 3), 16); data.data[i + 1] = parseInt(ink.slice(3, 5), 16); data.data[i + 2] = parseInt(ink.slice(5, 7), 16); data.data[i + 3] = alpha;
          if (alpha > 8) { top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x); }
        }
      }
      sctx.putImageData(data, 0, 0);
      const out = new OffscreenCanvas(side, side);
      const ctx = out.getContext('2d');
      if (ground) {
        ctx.fillStyle = ground;
        ctx.beginPath();
        ctx.roundRect(0, 0, side, side, side * radius);
        ctx.fill();
      }
      const w = right - left + 1, h = bottom - top + 1;
      const dw = side * share, dh = (dw * h) / w;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, left, top, w, h, (side - dw) / 2, (side - dh) / 2, dw, dh);
      const blob = await out.convertToBlob({ type: 'image/png' });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (const b of bytes) binary += String.fromCharCode(b);
      return btoa(binary);
    },
    { source: SOURCE, side, share, radius, ground, ink: ink.length === 4 ? `#${[...ink.slice(1)].map((c) => c + c).join('')}` : ink },
  );
  await writeFile(path.join(OUT, file), Buffer.from(dataUrl, 'base64'));
}
await browser.close();

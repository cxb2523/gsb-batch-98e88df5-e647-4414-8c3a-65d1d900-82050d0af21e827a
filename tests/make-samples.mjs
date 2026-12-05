/*!
 * tests/make-samples.mjs — generate deterministic local sample images
 * (no network, no native dependencies). Writes:
 *   tests/samples/sample-a.png  240x160  gradient + red rect + green circle
 *   tests/samples/sample-b.png  320x200  checkerboard + yellow blob + magenta square
 * These are the "自造的本地样例图片" used by verify-browser.mjs via the
 * real file-input path (DOM.setFileInputFiles).
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { encodePNG, makeImage } from './lib/png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'samples');
fs.mkdirSync(outDir, { recursive: true });

function fillRect(img, x0, y0, w, h, [r, g, b, a = 255]) {
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) img.set(x, y, r, g, b, a);
}

function fillCircle(img, cx, cy, radius, [r, g, b, a = 255]) {
  const r2 = radius * radius;
  for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y++) {
    for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) img.set(x, y, r, g, b, a);
    }
  }
}

/* ---------- sample A: gradient background + two objects ---------- */
const A_W = 240, A_H = 160;
const sampleA = makeImage(A_W, A_H, ({ width, height, set }) => {
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    const r = Math.round(191 + (127 - 191) * t);
    const g = Math.round(227 + (184 - 227) * t);
    const b = Math.round(255 + (232 - 255) * t);
    for (let x = 0; x < width; x++) set(x, y, r, g, b);
  }
  // Red rectangle "photobomber" (the main erase target).
  fillRect({ set }, 56, 44, 96, 72, [220, 40, 40]);
  fillRect({ set }, 56, 44, 96, 12, [165, 31, 23]);
  fillRect({ set }, 80, 78, 48, 26, [241, 243, 244]);
  // Green circle.
  fillCircle({ set }, 180, 120, 26, [40, 170, 90]);
  fillCircle({ set }, 180, 120, 10, [180, 240, 200]);
});
fs.writeFileSync(path.join(outDir, 'sample-a.png'), encodePNG(A_W, A_H, sampleA));

/* ---------- sample B: checkerboard + yellow blob + magenta square ---------- */
const B_W = 320, B_H = 200, CELL = 20;
const sampleB = makeImage(B_W, B_H, ({ width, height, set }) => {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dark = ((Math.floor(x / CELL) + Math.floor(y / CELL)) & 1) === 0;
      const c = dark ? [238, 238, 242] : [196, 198, 208];
      set(x, y, c[0], c[1], c[2]);
    }
  }
  // Magenta square (separate object, top-left).
  fillRect({ set }, 36, 28, 46, 46, [214, 64, 190]);
  fillRect({ set }, 44, 36, 30, 30, [255, 150, 230]);
  // Yellow blob (centre) — erased in the export check.
  fillCircle({ set }, 160, 100, 38, [245, 200, 40]);
  fillCircle({ set }, 160, 100, 22, [255, 226, 120]);
});
fs.writeFileSync(path.join(outDir, 'sample-b.png'), encodePNG(B_W, B_H, sampleB));

const meta = {
  generatedAt: 'deterministic',
  samples: {
    'sample-a.png': { width: A_W, height: A_H, redRect: { x: 56, y: 44, w: 96, h: 72, color: [220, 40, 40] }, greenCircle: { cx: 180, cy: 120, r: 26, color: [40, 170, 90] } },
    'sample-b.png': { width: B_W, height: B_H, checkerCell: CELL, yellowBlob: { cx: 160, cy: 100, r: 38, color: [245, 200, 40] }, magentaSquare: { x: 36, y: 28, w: 46, h: 46, color: [214, 64, 190] } }
  }
};
fs.writeFileSync(path.join(outDir, 'samples.json'), JSON.stringify(meta, null, 2));
console.log('samples written to', outDir);

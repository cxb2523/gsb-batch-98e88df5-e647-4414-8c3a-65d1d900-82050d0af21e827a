/*!
 * tests/verify-core.mjs — independent Node verification of the three
 * DOM-free modules (PWMask / PWView / PWExport) plus a load smoke
 * test for pw-app. Run: node tests/verify-core.mjs
 *
 * Covers the four headline scenarios at the module level:
 *   - multi-region overlay union
 *   - zoom / resize coordinate mapping
 *   - mask buffer lifecycle basics
 *   - export stays at original size and fills context
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const jsDir = path.join(here, '..', 'js');

const PWMask = require(path.join(jsDir, 'pw-mask.js'));
const PWView = require(path.join(jsDir, 'pw-view.js'));
const PWExport = require(path.join(jsDir, 'pw-export.js'));
const PhotoWeaverApp = require(path.join(jsDir, 'pw-app.js'));

let passed = 0, failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log('  ✗ ' + name + '\n    ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error('assertion failed: ' + (msg || ''));
}
function approx(a, b, eps, msg) {
  if (Math.abs(a - b) > eps) throw new Error((msg || 'approx') + `: ${a} !≈ ${b} (eps ${eps})`);
}

/* ------------------------------------------------------------------ */
console.log('\n[1] PWMask — region model + raster mask');

test('createMask allocates width*height coverage bytes', () => {
  const m = PWMask.createMask(240, 160);
  assert(m.width === 240 && m.height === 160, 'dims');
  assert(m.data.length === 240 * 160, 'length');
  assert(m.data.every(v => v === 0), 'zeroed');
});

test('a dot brush stamp paints the centre and not far pixels', () => {
  const m = PWMask.createMask(100, 100);
  PWMask.paintSegment(m, 100, 100, 50, 50, 50, 50, 10);
  assert(m.data[50 * 100 + 50] === 255, 'centre fully covered');
  assert(m.data[0] === 0, 'corner untouched');
  const st = PWMask.maskStats(m);
  assert(st.masked > 0 && st.bbox, 'stats + bbox');
  assert(st.bbox.x0 >= 39 && st.bbox.x1 <= 61, 'bbox x around stamp: ' + JSON.stringify(st.bbox));
});

test('a segment capsule connects two points with round caps', () => {
  const m = PWMask.createMask(200, 40);
  PWMask.paintSegment(m, 200, 40, 20, 20, 180, 20, 6);
  assert(m.data[20 * 200 + 100] > 127, 'mid segment covered');
  assert(m.data[20 * 200 + 20] > 127, 'left cap covered');
  assert(m.data[20 * 200 + 180] > 127, 'right cap covered');
  assert(m.data[2 * 200 + 100] === 0 || m.data[2 * 200 + 100] < 128, 'outside radius untouched');
});

test('points accept object / array / flat formats', () => {
  const a = PWMask.normalizePoints([{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  const b = PWMask.normalizePoints([[1, 2], [3, 4]]);
  const c = PWMask.normalizePoints([1, 2, 3, 4]);
  assert(JSON.stringify(a) === JSON.stringify(b), 'obj vs arr');
  assert(JSON.stringify(a) === JSON.stringify(c), 'flat');
});

test('multiple overlapping regions UNION (max coverage), counts do not double', () => {
  const W = 240, H = 160;
  const r1 = PWMask.createRegion([[50, 70], [190, 70]], 14, { id: 'a' });   // horizontal
  const r2 = PWMask.createRegion([[120, 30], [120, 130]], 14, { id: 'b' }); // vertical cross
  const r3 = PWMask.createRegion([[200, 120]], 20, { id: 'c' });            // separate blob

  const m1 = PWMask.rasterizeRegion(r1, W, H);
  const m2 = PWMask.rasterizeRegion(r2, W, H);
  const m3 = PWMask.rasterizeRegion(r3, W, H);
  const union = PWMask.rasterizeRegions([r1, r2, r3], W, H);

  const c1 = PWMask.maskStats(m1).masked;
  const c2 = PWMask.maskStats(m2).masked;
  const c3 = PWMask.maskStats(m3).masked;
  const cu = PWMask.maskStats(union).masked;
  assert(c1 > 100 && c2 > 100 && c3 > 50, `individual counts ${c1},${c2},${c3}`);

  // Intersection of the crossing strokes exists.
  let inter = 0;
  for (let i = 0; i < m1.data.length; i++) {
    if (m1.data[i] > 127 && m2.data[i] > 127) inter++;
  }
  assert(inter > 20, 'cross overlap pixels: ' + inter);
  // Union is strictly smaller than the naive sum (overlap merged).
  assert(cu < c1 + c2 + c3, `union ${cu} < sum ${c1 + c2 + c3}`);
  // But union contains every pixel of every region.
  for (let i = 0; i < union.data.length; i++) {
    if ((m1.data[i] > 127 || m2.data[i] > 127 || m3.data[i] > 127) && union.data[i] <= 127) {
      throw new Error('union missing a constituent mask pixel at ' + i);
    }
  }
});

test('polygon region fills its interior', () => {
  const r = PWMask.createPolygonRegion([[10, 10], [50, 10], [50, 50], [10, 50]], { id: 'poly' });
  const m = PWMask.rasterizeRegion(r, 80, 80);
  assert(m.data[30 * 80 + 30] > 127, 'interior filled');
  assert(m.data[5 * 80 + 5] === 0, 'outside empty');
  assert(PWMask.maskStats(m).masked >= 1600, '~40x40 interior');
});

test('strokes outside the image are clipped, not throwing', () => {
  const m = PWMask.createMask(40, 40);
  PWMask.paintStroke(m, 40, 40, [[-50, -50], [100, 100]], 10);
  assert(m.data.length === 1600, 'buffer intact');
  assert(PWMask.maskStats(m).masked > 0, 'clipped stroke still paints border');
});

test('cloneRegion is a deep copy (mutating clone does not touch original)', () => {
  const r = PWMask.createRegion([[1, 2], [3, 4]], 5);
  const c = PWMask.cloneRegion(r);
  c.strokes[0].points[0].x = 999;
  c.strokes[0].radius = 999;
  assert(r.strokes[0].points[0].x === 1, 'point isolated');
  assert(r.strokes[0].radius === 5, 'radius isolated');
});

/* ------------------------------------------------------------------ */
console.log('\n[2] PWView — zoom / pan / coordinate mapping');

test('fit scale centres the image with padding', () => {
  const v = new PWView.ViewTransform(800, 600, 240, 160, { padding: 28 });
  approx(v.fitScale, 744 / 240, 1e-9, 'fitScale');
  approx(v.scale, 744 / 240, 1e-9, 'scale at zoom 1');
  approx(v.offsetX, 28, 1e-9, 'offsetX');
  approx(v.offsetY, 52, 1e-9, 'offsetY');
});

test('image<->screen round trip at default and at zoom/pan', () => {
  const v = new PWView.ViewTransform(1000, 700, 320, 200);
  const pts = [[0, 0], [320, 200], [160, 100], [37.5, 88.25]];
  for (const [x, y] of pts) {
    const s = v.imageToScreen(x, y);
    const b = v.screenToImage(s.x, s.y);
    approx(b.x, x, 1e-9, 'roundtrip x');
    approx(b.y, y, 1e-9, 'roundtrip y');
  }
  v.setScale(v.scale * 2.5);
  v.panBy(37, -19);
  for (const [x, y] of pts) {
    const s = v.imageToScreen(x, y);
    const b = v.screenToImage(s.x, s.y);
    approx(b.x, x, 1e-6, 'zoomed roundtrip x');
    approx(b.y, y, 1e-6, 'zoomed roundtrip y');
  }
});

test('setScale anchors the chosen view point to the same image point', () => {
  const v = new PWView.ViewTransform(1280, 800, 240, 160);
  const anchor = { x: 317.4, y: 203.9 };
  const before = v.screenToImage(anchor.x, anchor.y);
  v.setScale(v.scale * 3, anchor);
  const after = v.screenToImage(anchor.x, anchor.y);
  approx(after.x, before.x, 1e-9, 'anchor x pinned');
  approx(after.y, before.y, 1e-9, 'anchor y pinned');
});

test('canvas resize recomputes mapping; stored image coordinates stay valid', () => {
  const v = new PWView.ViewTransform(900, 600, 240, 160);
  const regionPoint = { x: 104, y: 80 }; // stored in image space
  const s1 = v.imageToScreen(regionPoint.x, regionPoint.y);
  v.setViewSize(1200, 700); // user resizes the window / panel
  const s2 = v.imageToScreen(regionPoint.x, regionPoint.y);
  assert(Math.abs(s2.x - s1.x) > 0.01 || Math.abs(s2.y - s1.y) > 0.01, 'screen position recomputed');
  const back = v.screenToImage(s2.x, s2.y);
  approx(back.x, regionPoint.x, 1e-9, 'image coord preserved after resize');
  // Scale changed because fit changed: mapping is still consistent.
  assert(v.scale > 0, 'scale positive');
});

test('loading a new image resets the view to fit the new dimensions', () => {
  const v = new PWView.ViewTransform(900, 600, 240, 160);
  v.setScale(8); v.panBy(100, 100);
  v.setImageSize(320, 200);
  assert(v.zoom === 1 && v.panX === 0 && v.panY === 0, 'reset');
  approx(v.fitScale, Math.min((900 - 56) / 320, (600 - 56) / 200), 1e-9, 'new fit');
});

test('scale is clamped to safe bounds', () => {
  const v = new PWView.ViewTransform(400, 300, 100, 100);
  v.setScale(1e9);
  assert(v.scale <= 40, 'max clamp');
  v.setScale(1e-9);
  assert(v.scale >= 0.02, 'min clamp');
});

/* ------------------------------------------------------------------ */
console.log('\n[3] PWExport — full-resolution context composite');

function solidImage(W, H, bg, paintObject) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = bg[0]; data[i * 4 + 1] = bg[1]; data[i * 4 + 2] = bg[2]; data[i * 4 + 3] = 255;
  }
  if (paintObject) paintObject(data, W, H);
  return { width: W, height: H, data };
}

test('export keeps original dimensions and leaves non-mask pixels byte-identical', () => {
  const W = 24, H = 20;
  const src = solidImage(W, H, [12, 24, 48], (d) => {
    for (let y = 8; y < 12; y++) for (let x = 8; x < 12; x++) {
      const i = (y * W + x) * 4; d[i] = 220; d[i + 1] = 40; d[i + 2] = 40;
    }
  });
  const mask = PWMask.createMask(W, H);
  PWMask.paintPolygon(mask, W, H, [[8, 8], [12, 8], [12, 12], [8, 12]]);
  const out = PWExport.contextFillRGBA(src.data, mask.data, W, H);
  assert(out.length === W * H * 4, 'same pixel count (no downsample)');
  let untouched = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const hole = mask.data[y * W + x] > 127;
    if (!hole) {
      untouched++;
      assert(out[i] === src.data[i] && out[i + 1] === src.data[i + 1] &&
             out[i + 2] === src.data[i + 2] && out[i + 3] === src.data[i + 3],
        `untouched pixel (${x},${y}) changed`);
    }
  }
  assert(untouched === W * H - 16, '16 hole pixels, rest untouched: ' + untouched);
  // Flat surrounding context -> hole centre filled with the background.
  const c = (10 * W + 10) * 4;
  assert(out[c] === 12 && out[c + 1] === 24 && out[c + 2] === 48,
    'hole filled with surrounding flat colour, got [' + out[c] + ',' + out[c + 1] + ',' + out[c + 2] + ']');
});

test('gradient background fill approximates local context and drops object colour', () => {
  const W = 48, H = 48;
  const src = solidImage(W, H, [0, 0, 0]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    src.data[i] = Math.round(200 * x / (W - 1));
    src.data[i + 1] = Math.round(120 * y / (H - 1));
    src.data[i + 2] = 90;
  }
  // Object block in the middle.
  for (let y = 20; y < 28; y++) for (let x = 20; x < 28; x++) {
    const i = (y * W + x) * 4;
    src.data[i] = 255; src.data[i + 1] = 0; src.data[i + 2] = 255;
  }
  const mask = PWMask.createMask(W, H);
  PWMask.paintPolygon(mask, W, H, [[20, 20], [28, 20], [28, 28], [20, 28]]);
  const out = PWExport.contextFillRGBA(src.data, mask.data, W, H);
  const ci = (24 * W + 24) * 4;
  const [r, g, b] = [out[ci], out[ci + 1], out[ci + 2]];
  assert(!(r > 240 && g < 20 && b > 240), 'magenta object colour removed: [' + r + ',' + g + ',' + b + ']');
  // Local gradient expectation at (24,24): R≈100, G≈60, B=90.
  approx(r, 100, 45, 'filled R follows gradient');
  approx(g, 60, 45, 'filled G follows gradient');
  approx(b, 90, 40, 'filled B follows context');
});

test('empty mask returns an exact copy and nearest-only mode works', () => {
  const src = solidImage(8, 8, [7, 9, 11]);
  const mask = PWMask.createMask(8, 8);
  const out = PWExport.contextFillRGBA(src.data, mask.data, 8, 8);
  assert(Buffer.from(out).equals(Buffer.from(src.data)), 'exact copy with empty mask');

  const mask2 = PWMask.createMask(8, 8);
  PWMask.paintSegment(mask2, 8, 8, 4, 4, 4, 4, 3);
  const nearest = PWExport.contextFillRGBA(src.data, mask2.data, 8, 8, { method: 'nearest' });
  assert(nearest.length === 256, 'nearest output size');
  assert(nearest[(4 * 8 + 4) * 4] === 7, 'nearest fill uses context colour');
});

test('hash helper is stable and avalanches', () => {
  const a = new Uint8Array([1, 2, 3, 4]);
  const b = new Uint8Array([1, 2, 3, 5]);
  assert(PWExport.hashRGBA(a) === PWExport.hashRGBA(Buffer.from(a)), 'stable');
  assert(PWExport.hashRGBA(a) !== PWExport.hashRGBA(b), 'sensitive');
});

/* ------------------------------------------------------------------ */
console.log('\n[4] pw-app module loads in Node without a DOM and exposes the class');
test('require(pw-app) returns a constructor', () => {
  assert(typeof PhotoWeaverApp === 'function', 'constructor exported');
  assert(PhotoWeaverApp._createSampleCanvas === undefined || typeof PhotoWeaverApp._createSampleCanvas === 'function', 'static sample factory present');
});

/* ------------------------------------------------------------------ */
console.log('\n========================================');
console.log(`core verification: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('\nFailures:');
  for (const f of failures) console.log(' - ' + f.name + ': ' + (f.err && f.err.message));
  process.exit(1);
}
console.log('ALL CORE CHECKS PASSED');

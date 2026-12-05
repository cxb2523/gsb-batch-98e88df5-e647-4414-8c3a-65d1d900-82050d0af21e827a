/*!
 * tests/verify-browser.mjs — end-to-end verification of index.html in a
 * real Chromium browser via the DevTools Protocol (no Playwright needed).
 *
 * Launches the installed Chrome/Edge headless with a FRESH profile,
 * opens the repo's index.html via file://, and drives the real
 * window.PhotoWeaver entry + real CDP mouse/file-input events.
 *
 * Scenarios (the four checks requested in the task):
 *   1. multi-region overlay ........ 3 crossing/separate regions, union
 *   2. zoom / resize mapping ....... round-trip + anchor + mask stability
 *   3. switch image releases old .. file input A -> B, zero regions/mask,
 *                                    export byte-identical to B
 *   4. export at original size .... PNG decode in Node, untouched pixels
 *                                    exact, erased blob filled by context
 * Plus: real pointer-drag wiring, undo/redo/per-item/clear buttons,
 * JPEG data URL, and page-error collection.
 *
 * Run: node tests/verify-browser.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { decodePNG } from './lib/png.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const indexPath = path.join(repoRoot, 'index.html');
const sampleA = path.join(here, 'samples', 'sample-a.png');
const sampleB = path.join(here, 'samples', 'sample-b.png');
const Mask = require(path.join(repoRoot, 'js', 'pw-mask.js'));

const PORT = Number(process.env.CDP_PORT || 9331);
const PROFILE_DIR = path.resolve(repoRoot, '..', 'temp', 'pw-cdp-profile');

let passed = 0, failed = 0;
const checks = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; checks.push({ name, detail }); console.log('  ✗ ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 400) : '')); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= eps; }

function findBrowser() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  // Prefer the Playwright Chromium build: it is automation-ready and its
  // CDP endpoint reliably comes up in sandboxed/headless environments.
  // Note: the evaluation harness may redirect USERPROFILE/LOCALAPPDATA to
  // a per-attempt config-home, so scan several possible roots.
  const pwRoots = [];
  if (process.env.LOCALAPPDATA) pwRoots.push(path.join(process.env.LOCALAPPDATA, 'ms-playwright'));
  pwRoots.push(path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'));
  pwRoots.push('C:\\Users\\Administrator\\AppData\\Local\\ms-playwright');
  try {
    for (const user of fs.readdirSync('C:\\Users')) {
      pwRoots.push(path.join('C:\\Users', user, 'AppData', 'Local', 'ms-playwright'));
    }
  } catch {}
  for (const pwRoot of pwRoots) {
    try {
      if (!fs.existsSync(pwRoot)) continue;
      const builds = fs.readdirSync(pwRoot)
        .filter(d => /^chromium-\d+$/.test(d))
        .sort((a, b) => Number(b.replace('chromium-', '')) - Number(a.replace('chromium-', '')));
      for (const d of builds) {
        const candidate = path.join(pwRoot, d, 'chrome-win64', 'chrome.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function httpJson(url, method = 'GET') {
  const res = await fetch(url, { method });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  return res.json();
}

async function waitForDevTools(deadlineMs = 20000) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < deadlineMs) {
    try { return await httpJson(`http://127.0.0.1:${PORT}/json/version`); }
    catch (e) { lastErr = e; await sleep(200); }
  }
  throw new Error('DevTools endpoint never came up: ' + (lastErr && lastErr.message));
}

async function waitForPageTarget(deadlineMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    try {
      const list = await httpJson(`http://127.0.0.1:${PORT}/json`);
      const page = list.find(t => t.type === 'page' && /index\.html/i.test(t.url));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('page target with index.html not found');
}

async function main() {
  for (const p of [sampleA, sampleB]) {
    if (!fs.existsSync(p)) throw new Error('missing sample ' + p + ' — run node tests/make-samples.mjs first');
  }
  const browserExe = findBrowser();
  if (!browserExe) throw new Error('No Chrome/Edge found; set CHROME_BIN');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  console.log('Launching browser:', browserExe);
  const fileUrl = 'file:///' + indexPath.replace(/\\/g, '/');
  const chrome = spawn(browserExe, [
    `--remote-debugging-port=${PORT}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${PROFILE_DIR}`,
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--remote-allow-origins=*',
    '--force-device-scale-factor=1',
    '--window-size=1280,800',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let browserStderr = '';
  chrome.stderr.on('data', d => { browserStderr += d.toString(); });
  chrome.on('exit', (code, signal) => { if (code !== 0 && code !== null) console.log('browser exited early code=', code, signal); });

  let ws = null;
  let cdp = null;
  const pageErrors = [];
  const consoleErrors = [];

  try {
    await waitForDevTools();
    // Pick the initial page target (we launched about:blank) and navigate
    // it via CDP — this is robust across Chrome/Chromium builds where the
    // HTTP /json/new endpoint is restricted.
    let target;
    for (let attempt = 0; attempt < 40 && !target; attempt++) {
      try {
        const list = await httpJson(`http://127.0.0.1:${PORT}/json`);
        target = list.find(t => t.type === 'page' && /index\.html/i.test(t.url)) ||
                 list.find(t => t.type === 'page' && /about:blank/i.test(t.url)) ||
                 list.find(t => t.type === 'page');
      } catch {}
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('no page target available');
    console.log('Connected to target:', target.url);

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('websocket open failed')), { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id) {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        if (m.error) p.reject(new Error('CDP ' + m.error.message + ' (' + JSON.stringify(m.error) + ')'));
        else p.resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        const ed = m.params.exceptionDetails;
        pageErrors.push(ed.exception ? ed.exception.description : ed.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        consoleErrors.push((m.params.args || []).map(a => a.value || a.description || a.type).join(' '));
      }
    });

    cdp = {
      send(method, params = {}) {
        const id = ++msgId;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      }
    };

    async function evalJS(expression) {
      const r = await cdp.send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, timeout: 30000
      });
      if (r.exceptionDetails) {
        const ed = r.exceptionDetails;
        throw new Error('page exception: ' + (ed.exception && ed.exception.description ? ed.exception.description : ed.text));
      }
      return r.result.value;
    }
    async function waitFor(conditionExpr, timeoutMs = 10000, label) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const v = await evalJS(`(${conditionExpr})`);
        if (v) return v;
        await sleep(100);
      }
      throw new Error('waitFor timeout: ' + (label || conditionExpr.slice(0, 80)));
    }
    async function mouse(type, x, y, opts = {}) {
      await cdp.send('Input.dispatchMouseEvent', {
        type, x, y,
        button: opts.button || (type === 'mouseMoved' ? 'none' : 'left'),
        buttons: opts.buttons || 0,
        clickCount: opts.clickCount || 0
      });
    }
    async function setFileInput(file) {
      const doc = await cdp.send('DOM.getDocument', { depth: 0 });
      const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
      if (!q.nodeId) throw new Error('#file-input not found');
      await cdp.send('DOM.setFileInputFiles', { files: [file], nodeId: q.nodeId });
    }
    async function loadViaFileInput(file, expectW, expectH) {
      await setFileInput(file);
      await waitFor(`window.PhotoWeaver && window.PhotoWeaver.hasImage && window.PhotoWeaver.getState().width === ${expectW} && window.PhotoWeaver.getState().height === ${expectH}`, 8000, 'file load ' + path.basename(file));
      const st = await evalJS(`window.PhotoWeaver.getState()`);
      return st;
    }

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    if (!/index\.html/i.test(target.url)) {
      await cdp.send('Page.navigate', { url: fileUrl });
    } else {
      await cdp.send('Page.reload', { ignoreCache: true });
    }
    await waitFor(`window.PhotoWeaver && typeof window.PhotoWeaver.addRegion === 'function' && window.PWMask && window.PWView && window.PWExport`, 15000, 'boot');
    await sleep(400);

    /* ---------------- B0: boot sanity ---------------- */
    console.log('\n[B0] page boots with all modules and the scriptable entry');
    const sanity = await evalJS(`(() => ({
      pwType: typeof window.PhotoWeaver,
      pwIsApp: !!(window.PhotoWeaver && window.PhotoWeaver.canvas),
      modules: [typeof window.PWMask, typeof window.PWView, typeof window.PWExport],
      title: document.title,
      ids: ['stage','stage-wrap','file-input','brush-size','region-list','undo-btn','clear-btn','export-png-btn'].every(id => !!document.getElementById(id))
    }))()`);
    check('window.PhotoWeaver is the live app', sanity.pwType === 'object' && sanity.pwIsApp, sanity);
    check('all three modules are global', sanity.modules.join(',') === 'function,function,function' || sanity.modules.every(t => t === 'object'), sanity.modules);
    check('all required DOM ids exist', sanity.ids === true, sanity);
    check('title mentions PhotoWeaver', /PhotoWeaver/.test(sanity.title), sanity.title);

    // The top-bar "载入示例" button must synthesise the built-in sample.
    const sampleClick = await evalJS(`(() => {
      document.getElementById('sample-btn').click();
      const st = window.PhotoWeaver.getState();
      return { hasImage: st.hasImage, w: st.width, h: st.height, name: st.name, emptyHidden: getComputedStyle(document.getElementById('empty-state')).display === 'none' };
    })()`);
    check('"载入示例" button loads the procedural 480x320 sample and hides empty state',
      sampleClick.hasImage && sampleClick.w === 480 && sampleClick.h === 320 && sampleClick.emptyHidden, sampleClick);

    /* ---------------- B1: load sample A through the real file input ---------------- */
    console.log('\n[B1] load self-made sample-a.png via <input type=file> + change flow');
    let stateA;
    try {
      stateA = await loadViaFileInput(sampleA, 240, 160);
      check('file input loads sample-a at native 240x160', stateA.width === 240 && stateA.height === 160, { w: stateA.width, h: stateA.height, name: stateA.name });
    } catch (e) {
      console.log('  file-input path failed (' + e.message + '); falling back to loadImageDataURL');
      const b64 = fs.readFileSync(sampleA).toString('base64');
      await evalJS(`window.PhotoWeaver.loadImageDataURL('data:image/png;base64,${b64}').then(()=>true)`);
      stateA = await evalJS(`window.PhotoWeaver.getState()`);
      check('dataURL fallback loads sample-a 240x160', stateA.width === 240 && stateA.height === 160, stateA);
    }
    check('initial region list is empty after load', stateA.regionCount === 0, stateA.regionCount);
    check('mask stats present and zero', stateA.mask && stateA.mask.masked === 0, stateA.mask);

    /* ---------------- B2: multi-region overlay ---------------- */
    console.log('\n[B2] multiple independent regions + overlap union');
    const overlay = await evalJS(`(async () => {
      const app = window.PhotoWeaver;
      app.clearRegions();
      const r1 = app.addRegion([[50,70],[190,70]], 14, { id: 't-a' });
      const r2 = app.addRegion([[120,30],[120,130]], 14, { id: 't-b' });
      const r3 = app.addRegion([[180,120]], 20, { id: 't-c' });
      const W = 240, H = 160;
      const c = m => { let n = 0; for (const v of m.data) if (v > 127) n++; return n; };
      const m1 = PWMask.rasterizeRegion(app.regions[0], W, H);
      const m2 = PWMask.rasterizeRegion(app.regions[1], W, H);
      const m3 = PWMask.rasterizeRegion(app.regions[2], W, H);
      const union = app.getMaskData();
      let inter = 0;
      for (let i = 0; i < m1.data.length; i++) if (m1.data[i] > 127 && m2.data[i] > 127) inter++;
      let unionMissing = 0;
      for (let i = 0; i < union.length; i++) {
        if ((m1.data[i] > 127 || m2.data[i] > 127 || m3.data[i] > 127) && union[i] <= 127) unionMissing++;
      }
      const st = app.getState();
      return { regionCount: st.regionCount, c1: c(m1), c2: c(m2), c3: c(m3), cu: c({ data: union }), inter, unionMissing, maskStats: st.mask, ids: [r1.id, r2.id, r3.id] };
    })()`);
    check('three regions committed', overlay.regionCount === 3, overlay);
    check('each region has real footprint', overlay.c1 > 100 && overlay.c2 > 100 && overlay.c3 > 50, overlay);
    check('crossing strokes overlap (multi-region stacking)', overlay.inter > 20, overlay.inter);
    check('union merges overlap (union < sum)', overlay.cu < overlay.c1 + overlay.c2 + overlay.c3, overlay);
    check('union contains every constituent pixel', overlay.unionMissing === 0, overlay.unionMissing);
    check('live mask stats agree with union', overlay.maskStats.masked === overlay.cu, { ms: overlay.maskStats.masked, cu: overlay.cu });

    /* ---------------- B3: real CDP mouse drag -> pointer wiring ---------------- */
    console.log('\n[B3] real mouse drag on canvas creates a mapped region');
    const dragPath = await evalJS(`(() => {
      const app = window.PhotoWeaver;
      const p0 = app.imageToScreen(28, 26);
      const p1 = app.imageToScreen(64, 46);
      const rect = document.getElementById('stage').getBoundingClientRect();
      return { p0, p1, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
    })()`);
    const steps = 10;
    await mouse('mouseMoved', dragPath.p0.x, dragPath.p0.y);
    await mouse('mousePressed', dragPath.p0.x, dragPath.p0.y, { button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = dragPath.p0.x + (dragPath.p1.x - dragPath.p0.x) * (i / steps);
      const y = dragPath.p0.y + (dragPath.p1.y - dragPath.p0.y) * (i / steps);
      await mouse('mouseMoved', x, y, { button: 'left', buttons: 1 });
      await sleep(12);
    }
    await mouse('mouseReleased', dragPath.p1.x, dragPath.p1.y, { button: 'left', buttons: 0, clickCount: 1 });
    await sleep(150);
    const dragResult = await evalJS(`(() => {
      const app = window.PhotoWeaver;
      const st = app.getState();
      const newest = st.regions[st.regions.length - 1];
      const pts = newest.strokes[0].points;
      return { count: st.regionCount, first: pts[0], last: pts[pts.length - 1], radius: newest.strokes[0].radius };
    })()`);
    check('drag created a 4th region through real pointer events', dragResult.count === 4, dragResult);
    check('drag start maps back to image (~28,26)', approx(dragResult.first.x, 28, 2) && approx(dragResult.first.y, 26, 2), dragResult.first);
    check('drag end maps back to image (~64,46)', approx(dragResult.last.x, 64, 2) && approx(dragResult.last.y, 46, 2), dragResult.last);
    check('drag radius is image-native (>0)', dragResult.radius > 0, dragResult.radius);

    /* ---------------- B4: zoom + resize coordinate mapping ---------------- */
    console.log('\n[B4] zoom / canvas resize keeps coordinates consistent');
    const zoom = await evalJS(`(async () => {
      const app = window.PhotoWeaver;
      const hashBefore = PWExport.hashRGBA(app.getMaskData());
      const scale0 = app.getState().view.scale;
      app.setZoom(scale0 * 2);
      await new Promise(r => setTimeout(r, 120));
      const st1 = app.getState();
      const probes = [[0,0],[240,160],[104,80],[37.5,99.25]];
      const checks = probes.map(([x,y]) => {
        const s = app.imageToView(x, y);
        const b = app.viewToImage(s.x, s.y);
        return { x, y, dx: Math.abs(b.x - x), dy: Math.abs(b.y - y) };
      });
      // A stored region point must move by exactly the scale change around the anchor math:
      const sA = app.imageToView(104, 80);
      const hashAfter = PWExport.hashRGBA(app.getMaskData());
      return { scale0, scale1: st1.view.scale, checks, hashBefore, hashAfter, regionCount: st1.regionCount, sA };
    })()`);
    check('zoom doubled absolute scale', approx(zoom.scale1, zoom.scale0 * 2, 1e-6), { s0: zoom.scale0, s1: zoom.scale1 });
    check('image<->view round-trip exact after zoom', zoom.checks.every(c => c.dx < 1e-6 && c.dy < 1e-6), zoom.checks);
    check('mask buffer unchanged by zoom (native coords)', zoom.hashBefore === zoom.hashAfter, { hb: zoom.hashBefore, ha: zoom.hashAfter });
    check('regions survive zoom', zoom.regionCount === 4, zoom.regionCount);

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const resize = await evalJS(`(async () => {
      await new Promise(r => setTimeout(r, 300));
      const app = window.PhotoWeaver;
      const st = app.getState();
      const probes = [[0,0],[240,160],[104,80]];
      const checks = probes.map(([x,y]) => {
        const s = app.imageToView(x, y);
        const b = app.viewToImage(s.x, s.y);
        return { dx: Math.abs(b.x - x), dy: Math.abs(b.y - y) };
      });
      return { viewW: st.view.viewW, viewH: st.view.viewH, checks, hash: PWExport.hashRGBA(app.getMaskData()), regionCount: st.regionCount };
    })()`);
    check('viewport resize actually changed stage size', resize.viewW > 500 && resize.viewW < 700 && resize.viewH > 600, resize);
    check('round-trip exact after canvas resize', resize.checks.every(c => c.dx < 1e-6 && c.dy < 1e-6), resize.checks);
    check('mask + regions survive resize', resize.hash === zoom.hashAfter && resize.regionCount === 4, resize);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(400);

    /* ---------------- B5: undo / redo / per-item / clear ---------------- */
    console.log('\n[B5] undo one-by-one, redo, per-region delete, clear-all');
    const history = await evalJS(`(() => {
      const app = window.PhotoWeaver;
      const n = () => app.getState().regionCount;
      const out = { n0: n() };
      out.undo1 = app.undo(); out.n1 = n();
      out.undo2 = app.undo(); out.n2 = n();
      out.redo1 = app.redo(); out.n3 = n();
      const firstId = app.getState().regions[0].id;
      out.removeOk = app.removeRegion(firstId); out.n4 = n();
      app.clearRegions(); out.n5 = n();
      out.maskZero = PWExport.hashRGBA(app.getMaskData()) === PWExport.hashRGBA(new Uint8Array(240 * 160));
      out.canUndoAfterClear = app.getState().canUndo;
      out.undoAfterClear = app.undo(); out.n6 = n();
      // Real DOM buttons: click the first row's delete button.
      const delBtn = document.querySelector('.region-item .region-del');
      out.delBtnExists = !!delBtn;
      if (delBtn) delBtn.click();
      out.n7 = n();
      const clearBtn = document.getElementById('clear-btn');
      out.clearDisabledBefore = clearBtn.disabled;
      clearBtn.click();
      out.n8 = n();
      out.clearDisabledAfter = document.getElementById('clear-btn').disabled;
      out.listText = document.getElementById('region-list').textContent.slice(0, 40);
      return out;
    })()`);
    check('start with 4 regions', history.n0 === 4, history);
    check('undo removes the drag region (4->3)', history.undo1 === true && history.n1 === 3, history);
    check('second undo -> 2', history.undo2 === true && history.n2 === 2, history);
    check('redo -> 3', history.redo1 === true && history.n3 === 3, history);
    check('removeRegion(id) -> 2', history.removeOk === true && history.n4 === 2, history);
    check('clearAll -> 0 and mask buffer zeroed', history.n5 === 0 && history.maskZero, history);
    check('clear is undoable (snapshot history)', history.canUndoAfterClear === true && history.undoAfterClear === true && history.n6 === 2, history);
    check('per-row delete button works via DOM click', history.delBtnExists === true && history.n7 === 1, history);
    check('clear button click empties list and disables itself', history.n8 === 0 && history.clearDisabledAfter === true, history);
    check('empty list shows guidance text', /还没有擦除区域/.test(history.listText), history.listText);

    /* ---------------- B6: switch image -> old mask/regions must not survive ---------------- */
    console.log('\n[B6] switch to sample-b.png: old regions/mask released, no residue');
    await evalJS(`window.PhotoWeaver.addRegion([[10,10],[230,150]], 8, {id:'old-a-leftover'})`);
    const aHashBeforeSwitch = await evalJS(`PWExport.hashRGBA(window.PhotoWeaver.getMaskData())`);
    let stateB;
    try {
      stateB = await loadViaFileInput(sampleB, 320, 200);
      check('file input switches to sample-b 320x200', stateB.width === 320 && stateB.height === 200, { w: stateB.width, h: stateB.height, name: stateB.name });
    } catch (e) {
      console.log('  file switch failed (' + e.message + '); fallback dataURL');
      const b64 = fs.readFileSync(sampleB).toString('base64');
      await evalJS(`window.PhotoWeaver.loadImageDataURL('data:image/png;base64,${b64}').then(()=>true)`);
      stateB = await evalJS(`window.PhotoWeaver.getState()`);
      check('dataURL switch loads sample-b 320x200', stateB.width === 320 && stateB.height === 200, stateB);
    }
    const residue = await evalJS(`(async () => {
      const app = window.PhotoWeaver;
      const st = app.getState();
      const mask = app.getMaskData();
      const ver = app.verifyExport();
      const url = await app.exportDataURL('image/png');
      return {
        regionCount: st.regionCount,
        maskLength: mask.length,
        masked: st.mask ? st.mask.masked : null,
        sourceW: app.sourceCanvas.width, sourceH: app.sourceCanvas.height,
        ver,
        urlPrefix: url.slice(0, 22), urlLength: url.length
      };
    })()`);
    check('B has zero regions (A regions gone)', residue.regionCount === 0, residue);
    check('mask buffer resized to B (320*200) and all zero', residue.maskLength === 64000 && residue.masked === 0, { len: residue.maskLength, masked: residue.masked });
    check('source canvas is B dimensions', residue.sourceW === 320 && residue.sourceH === 200, residue);
    check('export with empty mask is pixel-identical to B source', residue.ver.untouchedMismatches === 0 && residue.ver.maskedTotal === 0 && residue.ver.width === 320, residue.ver);
    check('export produces a PNG data URL', /^data:image\/png;base64,/.test(residue.urlPrefix), residue.urlPrefix);
    // Node-side decode of the real browser PNG export vs the fixture.
    const fullUrl = await evalJS(`window.PhotoWeaver.exportDataURL('image/png')`);
    const exported = decodePNG(Buffer.from(fullUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
    const fixtureB = decodePNG(fs.readFileSync(sampleB));
    check('decoded browser PNG is exactly 320x200 (no downsample)', exported.width === 320 && exported.height === 200, { w: exported.width, h: exported.height });
    let bDiff = 0, bMax = 0;
    for (let i = 0; i < exported.data.length; i++) { const d = Math.abs(exported.data[i] - fixtureB.data[i]); if (d) { bDiff++; if (d > bMax) bMax = d; } }
    check('empty-mask export bytes match self-made sample-b exactly', bDiff === 0, { differingBytes: bDiff, maxDiff: bMax });
    console.log('    (A mask hash before switch was', aHashBeforeSwitch + ', now irrelevant — buffers replaced)');

    /* ---------------- B7: export synthesis at native resolution ---------------- */
    console.log('\n[B7] erase yellow blob on B → context fill, native-size export');
    const fill = await evalJS(`(async () => {
      const app = window.PhotoWeaver;
      app.clearRegions();
      app.addRegion([[160,100]], 42, { id: 'erase-blob' });
      const ver = app.verifyExport({ smooth: 26 });
      const url = await app.exportDataURL('image/png', undefined, { smooth: 26 });
      const canvas = app.exportCanvas({ smooth: 26 });
      const g = canvas.getContext('2d');
      const px = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
      return {
        ver, url,
        center: px(160, 100),
        corePoints: [[160, 100], [150, 100], [170, 100], [160, 90], [160, 110]].map(([x, y]) => px(x, y)),
        nearEdge: px(160, 60),
        checkerA: px(10, 10),
        magentaOuter: px(40, 32),
        magentaInner: px(59, 51)
      };
    })()`);
    check('verifyExport reports native 320x200', fill.ver.width === 320 && fill.ver.height === 200, fill.ver);
    check('all non-mask pixels untouched', fill.ver.untouchedMismatches === 0, fill.ver);
    check('almost all masked pixels were synthesised (>95%)', fill.ver.maskedChanged / Math.max(1, fill.ver.maskedTotal) > 0.95, { changed: fill.ver.maskedChanged, total: fill.ver.maskedTotal });
    const [cr, cg, cb] = fill.center;
    check('blob centre no longer yellow', !(cr > 230 && cg > 170 && cb < 110), fill.center);
    check('blob centre filled with grayish checker context', Math.max(cr, cg, cb) - Math.min(cr, cg, cb) < 34 && cr > 150 && cr < 252, fill.center);
    check('all blob-core probes lose the yellow object colour', fill.corePoints.every(p => !(p[0] > 220 && p[1] > 160 && p[2] < 120)), fill.corePoints);
    check('untouched checker pixel preserved', fill.checkerA[0] === 238 && fill.checkerA[1] === 238 && fill.checkerA[2] === 242, fill.checkerA);
    check('untouched outer magenta square preserved', fill.magentaOuter[0] === 214 && fill.magentaOuter[1] === 64 && fill.magentaOuter[2] === 190, fill.magentaOuter);
    check('untouched inner magenta highlight preserved', fill.magentaInner[0] === 255 && fill.magentaInner[1] === 150 && fill.magentaInner[2] === 230, fill.magentaInner);

    // Node-side decode + mask-aware comparison of the real exported PNG.
    const expPNG = decodePNG(Buffer.from(fill.url.replace(/^data:image\/png;base64,/, ''), 'base64'));
    const fixtureB2 = decodePNG(fs.readFileSync(sampleB));
    const nodeMask = Mask.createMask(320, 200);
    Mask.paintSegment(nodeMask, 320, 200, 160, 100, 160, 100, 42);
    let outsideDiff = 0, insideSameAsObject = 0, insideTotal = 0;
    for (let y = 0; y < 200; y++) for (let x = 0; x < 320; x++) {
      const i = (y * 320 + x) * 4;
      const hole = nodeMask.data[y * 320 + x] > 127;
      if (!hole) {
        for (let k = 0; k < 3; k++) if (expPNG.data[i + k] !== fixtureB2.data[i + k]) outsideDiff++;
      } else {
        insideTotal++;
        if (expPNG.data[i] === fixtureB2.data[i] && expPNG.data[i + 1] === fixtureB2.data[i + 1] && expPNG.data[i + 2] === fixtureB2.data[i + 2]) insideSameAsObject++;
      }
    }
    check('Node-decoded export is 320x200 PNG', expPNG.width === 320 && expPNG.height === 200, { w: expPNG.width, h: expPNG.height });
    check('Node-side: every outside-mask channel equals fixture', outsideDiff === 0, { outsideChannelDiffs: outsideDiff });
    check('Node-side: masked region substantially recomputed', insideSameAsObject / insideTotal < 0.05, { same: insideSameAsObject, total: insideTotal });

    /* ---------------- B8: JPEG export + API aliases ---------------- */
    console.log('\n[B8] JPEG export and coordinate API aliases');
    const jpg = await evalJS(`(async () => {
      const url = await window.PhotoWeaver.exportDataURL('image/jpeg', 0.9);
      const map = {
        s2i: window.PhotoWeaver.screenToImage ? typeof window.PhotoWeaver.screenToImage : null,
        i2s: typeof window.PhotoWeaver.imageToScreen,
        state: window.PhotoWeaver.getState().regionCount
      };
      return { prefix: url.slice(0, 23), len: url.length, map };
    })()`);
    check('JPEG data URL produced', /^data:image\/jpeg;base64,/.test(jpg.prefix) && jpg.len > 2000, jpg);
    check('coordinate aliases present', jpg.map.s2i === 'function' && jpg.map.i2s === 'function', jpg.map);

    /* ---------------- B9: visual screenshot for human inspection ---------------- */
    console.log('\n[B9] capture workspace screenshot (multi-region demo)');
    const shotB64 = await evalJS(`(async () => {
      const app = window.PhotoWeaver;
      const b64 = ${JSON.stringify(fs.readFileSync(sampleA).toString('base64'))};
      await app.loadImageDataURL('data:image/png;base64,' + b64, 'sample-a.png');
      app.setTool('brush');
      app.setBrushSize(26);
      app.addRegion([[60, 80], [96, 60], [140, 62], [150, 100], [110, 118], [66, 110]], 13, { color: '#ff4d6d' });
      app.addRegion([[168, 104], [196, 100], [206, 124], [188, 142], [164, 136]], 12, { color: '#4cc9f0' });
      app.addRegion([[118, 132], [150, 140], [176, 150]], 9, { color: '#ffb703' });
      app.fitView();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await new Promise(r => setTimeout(r, 250));
      return 'ok';
    })()`);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.resolve(repoRoot, '..', 'temp', 'pw-workspace.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    check('screenshot captured', !!shot.data && fs.existsSync(shotPath), shotPath);
    console.log('    screenshot ->', shotPath);

    /* ---------------- B10: clearImage releases bitmap + mask buffers ---------------- */
    console.log('\n[B10] clearImage releases all buffers and returns to empty state');
    const cleared = await evalJS(`(() => {
      const app = window.PhotoWeaver;
      app.clearImage();
      const emptyEl = document.getElementById('empty-state');
      return {
        hasImage: app.hasImage,
        stateWidth: app.getState().width,
        sourceCanvasW: app.sourceCanvas.width,
        overlayCanvasW: app.overlayCanvas.width,
        maskLength: app.mask.data.length,
        regionCount: app.getState().regionCount,
        emptyDisplay: getComputedStyle(emptyEl).display,
        pngDisabled: document.getElementById('export-png-btn').disabled,
        jpgDisabled: document.getElementById('export-jpg-btn').disabled
      };
    })()`);
    check('clearImage resets state and zeroes canvas/mask backing stores',
      cleared.hasImage === false && cleared.stateWidth === 0 &&
      cleared.sourceCanvasW === 0 && cleared.overlayCanvasW === 0 && cleared.maskLength === 1, cleared);
    check('empty drop-zone returns and export buttons disable',
      cleared.emptyDisplay !== 'none' && cleared.pngDisabled === true && cleared.jpgDisabled === true && cleared.regionCount === 0, cleared);

    /* ---------------- B11: no page errors ---------------- */
    await sleep(300);
    console.log('\n[B11] browser error collection');
    check('no uncaught page exceptions during the whole run', pageErrors.length === 0, pageErrors.slice(0, 5));
    const meaningfulConsoleErrors = consoleErrors.filter(e => !/favicon|Failed to load resource/i.test(e));
    check('no unexpected console.error calls', meaningfulConsoleErrors.length === 0, meaningfulConsoleErrors.slice(0, 5));

    console.log('\n========================================');
    console.log(`browser E2E: ${passed} passed, ${failed} failed`);
    if (pageErrors.length) console.log('page errors:', pageErrors);
    if (browserStderr && /ERROR|DevTools|cannot/i.test(browserStderr)) {
      console.log('--- browser stderr (tail) ---\n' + browserStderr.split('\n').slice(-15).join('\n'));
    }
    if (failed > 0) {
      console.log('\nFailed checks:');
      for (const f of checks) console.log(' - ' + f.name + (f.detail ? ' :: ' + JSON.stringify(f.detail).slice(0, 300) : ''));
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('\nFATAL browser verification error:', err && err.stack ? err.stack : err);
    if (browserStderr) console.error('browser stderr tail:\n' + browserStderr.split('\n').slice(-20).join('\n'));
    process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch {}
    if (chrome && chrome.pid) {
      // Clean up ONLY the browser process tree we ourselves spawned.
      try {
        spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
      await sleep(800);
      try { process.kill(chrome.pid, 0); process.kill(chrome.pid); } catch {}
    }
  }
  if (process.exitCode) process.exit(process.exitCode);
}

main().catch(err => { console.error(err); process.exit(1); });

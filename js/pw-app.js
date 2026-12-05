/*!
 * PhotoWeaver - pw-app.js
 * ------------------------------------------------------------------
 * Single-page eraser workspace controller.
 *
 * Owns:
 *   - the source bitmap / source canvas (original native pixels)
 *   - the union coverage mask (PWMask buffers, native resolution)
 *   - the display canvas + DPR viewport (PWView)
 *   - region history (undo / redo / per-region remove / clear all)
 *   - pointer, wheel, keyboard and drag-and-drop interaction
 *   - export via PWExport at full original resolution
 *
 * Scriptable entry (after the page loads):
 *   window.PhotoWeaver  -> the live PhotoWeaverApp instance
 *   window.pw           -> alias
 *   window.PWMask / PWView / PWExport -> independently usable modules
 *
 * UMD: the class is also requireable in Node (it simply will not
 * auto-boot without a DOM).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./pw-mask.js'), require('./pw-view.js'), require('./pw-export.js'));
  } else {
    root.PhotoWeaverApp = factory(root.PWMask, root.PWView, root.PWExport);
    if (typeof document !== 'undefined') {
      var boot = function () {
        if (root.__PhotoWeaverBooted) return;
        root.__PhotoWeaverBooted = true;
        var app = new root.PhotoWeaverApp();
        root.PhotoWeaver = app;
        root.pw = app;
        if (root.console && console.info) {
          console.info('[PhotoWeaver] workspace ready. Scriptable entry: window.PhotoWeaver');
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
      } else {
        boot();
      }
    }
  }
})(typeof self !== 'undefined' ? self : this, function (PWMask, PWView, PWExport) {
  'use strict';

  var TOAST_TIMEOUT = 2600;

  function PhotoWeaverApp(options) {
    options = options || {};
    this.$ = function (id) { return document.getElementById(id); };

    this.canvas = this.$('stage');
    this.wrap = this.$('stage-wrap');
    if (!this.canvas || !this.wrap) {
      throw new Error('PhotoWeaverApp: #stage / #stage-wrap not found in DOM');
    }

    this.Mask = PWMask;
    this.View = PWView;
    this.Export = PWExport;

    // ---- Offscreen buffers (native image resolution) ----
    this.sourceCanvas = document.createElement('canvas');
    this.sourceCtx = this.sourceCanvas.getContext('2d', { willReadFrequently: true });
    this.overlayCanvas = document.createElement('canvas');
    this.overlayCtx = this.overlayCanvas.getContext('2d');
    this.overlayImage = null;

    this.viewport = new PWView.CanvasViewport(this.canvas);
    var self = this;
    this.viewport.onResize = function () { self.scheduleRender(); };

    // ---- Image / region state ----
    this.hasImage = false;
    this.sourceName = '';
    this.sourceRelease = null;   // closes ImageBitmap / revokes URL
    this.regions = [];
    this.selectedId = null;

    // History of region snapshots; index points at current snapshot.
    this._history = [[]];
    this._histIndex = 0;

    // Mask buffer at native resolution (rebuilt from regions).
    this.mask = PWMask.createMask(1, 1);

    // ---- Interaction state ----
    this.tool = 'brush';           // 'brush' | 'pan'
    this.brushDisplayDiameter = 24; // CSS px diameter at current zoom (WYSIWYG cursor)
    this.activeStroke = null;      // stroke currently being painted
    this.panState = null;
    this.pinchState = null;
    this.pointers = new Map();
    this.spaceDown = false;
    this.cursorVisible = false;

    this._raf = 0;
    this._maskDirty = true;
    this._toastTimer = 0;
    this._changeListeners = [];
    this._bound = {};

    this._buildCheckerPattern();
    this._bindUI();
    this._bindCanvasEvents();
    this._bindGlobalEvents();

    this.viewport.observe(this.wrap);
    this.viewport.resize(this.wrap.clientWidth || 900, this.wrap.clientHeight || 600);
    this._syncBrushUI();
    this._syncToolUI();
    this._syncHistoryButtons();
    this._updateDocInfo();
    this._updateStats();
    this.scheduleRender();

    // Expose a ready promise for scripted callers.
    this.ready = Promise.resolve(this);
  }

  /* ================================================================
   * Events / tiny pub-sub
   * ================================================================ */

  PhotoWeaverApp.prototype.onChange = function (fn) {
    if (typeof fn === 'function') this._changeListeners.push(fn);
    return this;
  };

  PhotoWeaverApp.prototype._emit = function (kind, payload) {
    var list = this._changeListeners.slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i](kind, payload, this); } catch (e) { /* listener errors must not break app */ }
    }
    if (typeof this._externalOnChange === 'function') {
      try { this._externalOnChange(kind, payload, this); } catch (e) {}
    }
  };

  PhotoWeaverApp.prototype.toast = function (message, kind) {
    var el = this.$('toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast show' + (kind ? ' toast-' + kind : '');
    if (this._toastTimer) clearTimeout(this._toastTimer);
    var self = this;
    this._toastTimer = setTimeout(function () {
      el.className = 'toast' + (kind ? ' toast-' + kind : '');
    }, TOAST_TIMEOUT);
  };

  /* ================================================================
   * UI wiring
   * ================================================================ */

  PhotoWeaverApp.prototype._bindUI = function () {
    var self = this;
    var on = function (id, ev, fn) {
      var el = self.$(id);
      if (el) el.addEventListener(ev, fn);
      return el;
    };

    this.fileInput = this.$('file-input');
    on('open-btn', 'click', function () { self.fileInput && self.fileInput.click(); });
    on('empty-open-btn', 'click', function () { self.fileInput && self.fileInput.click(); });
    on('sample-btn', 'click', function () { self.loadSample(); });
    on('empty-sample-btn', 'click', function () { self.loadSample(); });

    if (this.fileInput) {
      this.fileInput.addEventListener('change', function () {
        var file = this.files && this.files[0];
        if (file) self.loadImageFile(file).catch(function (err) {
          console.error('[PhotoWeaver] load failed', err);
          self.toast('图片载入失败：' + (err && err.message ? err.message : err), 'error');
        });
        this.value = ''; // allow re-selecting the same file
      });
    }

    on('export-png-btn', 'click', function () { self.downloadExport('png'); });
    on('export-jpg-btn', 'click', function () { self.downloadExport('jpg'); });

    on('tool-brush', 'click', function () { self.setTool('brush'); });
    on('tool-pan', 'click', function () { self.setTool('pan'); });

    var brush = this.$('brush-size');
    if (brush) {
      brush.addEventListener('input', function () {
        self.brushDisplayDiameter = Number(brush.value);
        self._syncBrushUI();
        self._updateCursorRing();
      });
    }

    on('zoom-in-btn', 'click', function () { self.zoomByFactor(1.25); });
    on('zoom-out-btn', 'click', function () { self.zoomByFactor(1 / 1.25); });
    on('zoom-fit-btn', 'click', function () { self.fitView(); });

    on('undo-btn', 'click', function () { self.undo(); });
    on('redo-btn', 'click', function () { self.redo(); });
    on('clear-btn', 'click', function () { self.clearRegions(); });

    // Drag & drop anywhere on the window.
    this._bound.dragOver = function (e) {
      e.preventDefault();
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        self.wrap.classList.add('drag-over');
      }
    };
    this._bound.dragLeave = function (e) {
      if (e.relatedTarget == null) self.wrap.classList.remove('drag-over');
    };
    this._bound.drop = function (e) {
      e.preventDefault();
      self.wrap.classList.remove('drag-over');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        self.loadImageFile(file).catch(function (err) {
          console.error('[PhotoWeaver] drop load failed', err);
          self.toast('图片载入失败：' + (err && err.message ? err.message : err), 'error');
        });
      }
    };
    window.addEventListener('dragover', this._bound.dragOver);
    window.addEventListener('dragleave', this._bound.dragLeave);
    window.addEventListener('drop', this._bound.drop);
  };

  PhotoWeaverApp.prototype._bindCanvasEvents = function () {
    var self = this;
    var c = this.canvas;

    this._bound.pointerDown = function (e) { self._onPointerDown(e); };
    this._bound.pointerMove = function (e) { self._onPointerMove(e); };
    this._bound.pointerUp = function (e) { self._onPointerUp(e); };
    this._bound.pointerCancel = function (e) { self._onPointerCancel(e); };
    this._bound.pointerEnter = function () { self.cursorVisible = true; self._updateCursorRing(); };
    this._bound.pointerLeave = function () { self.cursorVisible = false; var ring = self.$('brush-cursor'); if (ring) ring.style.opacity = '0'; };
    this._bound.wheel = function (e) {
      if (!self.hasImage) return;
      e.preventDefault();
      var rect = c.getBoundingClientRect();
      var anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      var factor = Math.exp(-e.deltaY * 0.0015);
      self.zoomByFactor(factor, anchor);
    };

    c.addEventListener('pointerdown', this._bound.pointerDown);
    c.addEventListener('pointermove', this._bound.pointerMove);
    c.addEventListener('pointerup', this._bound.pointerUp);
    c.addEventListener('pointercancel', this._bound.pointerCancel);
    c.addEventListener('pointerenter', this._bound.pointerEnter);
    c.addEventListener('pointerleave', this._bound.pointerLeave);
    c.addEventListener('wheel', this._bound.wheel, { passive: false });
    c.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  };

  PhotoWeaverApp.prototype._bindGlobalEvents = function () {
    var self = this;
    this._bound.keyDown = function (e) {
      var t = e.target;
      var tag = t && t.tagName ? t.tagName.toUpperCase() : '';
      var typing = tag === 'TEXTAREA' || tag === 'SELECT' ||
        (tag === 'INPUT' && t.type && !/^(range|checkbox|radio|button)$/.test(t.type));
      var mod = e.ctrlKey || e.metaKey;

      if (mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) self.redo(); else self.undo();
        return;
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); self.redo(); return; }
      if (mod && (e.key === 's' || e.key === 'S')) { e.preventDefault(); if (self.hasImage) self.downloadExport('png'); return; }
      if (typing) return;

      if (e.code === 'Space') { e.preventDefault(); self.spaceDown = true; self._updateCursorRing(); return; }
      if (e.key === 'b' || e.key === 'B') { self.setTool('brush'); }
      else if (e.key === 'h' || e.key === 'H' || e.key === 'v' || e.key === 'V') { self.setTool('pan'); }
      else if (e.key === '+' || e.key === '=') { self.zoomByFactor(1.25); }
      else if (e.key === '-' || e.key === '_') { self.zoomByFactor(1 / 1.25); }
      else if (e.key === '0') { self.fitView(); }
      else if (e.key === '[') { self.setBrushSize(self.brushDisplayDiameter - 4); }
      else if (e.key === ']') { self.setBrushSize(self.brushDisplayDiameter + 4); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (self.selectedId) self.removeRegion(self.selectedId);
        else self.undo();
      }
    };
    this._bound.keyUp = function (e) {
      if (e.code === 'Space') { self.spaceDown = false; }
    };
    window.addEventListener('keydown', this._bound.keyDown);
    window.addEventListener('keyup', this._bound.keyUp);
  };

  /* ================================================================
   * Tool / brush / zoom UI state
   * ================================================================ */

  PhotoWeaverApp.prototype.setTool = function (tool) {
    this.tool = tool === 'pan' ? 'pan' : 'brush';
    this._syncToolUI();
    this._updateCursorRing();
  };

  PhotoWeaverApp.prototype._syncToolUI = function () {
    var b = this.$('tool-brush'), p = this.$('tool-pan');
    if (b) b.classList.toggle('active', this.tool === 'brush');
    if (p) p.classList.toggle('active', this.tool === 'pan');
    this.canvas.classList.toggle('tool-pan', this.tool === 'pan');
    this.canvas.classList.toggle('tool-brush', this.tool === 'brush');
  };

  /** Set brush diameter in CSS display pixels at the current zoom. */
  PhotoWeaverApp.prototype.setBrushSize = function (displayDiameterPx) {
    var v = Math.max(1, Math.min(400, Number(displayDiameterPx) || 24));
    this.brushDisplayDiameter = v;
    var slider = this.$('brush-size');
    if (slider) slider.value = String(Math.round(v));
    this._syncBrushUI();
    this._updateCursorRing();
    return this;
  };

  PhotoWeaverApp.prototype._syncBrushUI = function () {
    var label = this.$('brush-size-value');
    if (label) label.textContent = Math.round(this.brushDisplayDiameter) + ' px';
    var slider = this.$('brush-size');
    if (slider) {
      var min = Number(slider.min) || 0;
      var max = Number(slider.max) || 100;
      var pct = max > min ? ((this.brushDisplayDiameter - min) / (max - min)) * 100 : 0;
      slider.style.setProperty('--fill', Math.max(0, Math.min(100, pct)) + '%');
    }
  };

  /** Current brush radius in IMAGE pixels (for new strokes). */
  PhotoWeaverApp.prototype.currentBrushRadiusImage = function () {
    if (!this.hasImage) return Math.max(1, this.brushDisplayDiameter / 2);
    return (this.brushDisplayDiameter / 2) / this.viewport.view.scale;
  };

  PhotoWeaverApp.prototype.zoomByFactor = function (factor, anchor) {
    if (!this.hasImage) return this;
    this.viewport.view.zoomByFactor(factor, anchor);
    this._afterViewChange();
    return this;
  };

  /**
   * Set absolute display scale (CSS px per image px). This is the
   * canonical scriptable zoom entry.
   */
  PhotoWeaverApp.prototype.setZoom = function (scale, anchor) {
    if (!this.hasImage) return this;
    this.viewport.view.setScale(scale, anchor);
    this._afterViewChange();
    return this;
  };

  /** Zoom multiplier relative to the fit-to-window scale. */
  PhotoWeaverApp.prototype.setZoomMultiplier = function (mult, anchor) {
    if (!this.hasImage) return this;
    this.viewport.view.setScale(this.viewport.view.fitScale * mult, anchor);
    this._afterViewChange();
    return this;
  };

  PhotoWeaverApp.prototype.fitView = function () {
    if (!this.hasImage) return this;
    this.viewport.view.resetView();
    this._afterViewChange();
    return this;
  };

  PhotoWeaverApp.prototype._afterViewChange = function () {
    this._syncZoomLabel();
    this._updateStats();
    this._updateCursorRing();
    this.scheduleRender();
    this._emit('view', this.getViewState());
  };

  PhotoWeaverApp.prototype.getViewState = function () {
    return this.viewport.view.toJSON();
  };

  PhotoWeaverApp.prototype._syncZoomLabel = function () {
    var label = this.$('zoom-label');
    if (label) label.textContent = Math.round(this.viewport.view.scale * 100) + '%';
  };

  /* ================================================================
   * Coordinate conversion (scriptable)
   * ================================================================ */

  /** Image-native point -> canvas-CSS (viewport-relative) point. */
  PhotoWeaverApp.prototype.imageToView = function (x, y) {
    return this.viewport.view.imageToScreen(Number(x), Number(y));
  };

  /** Canvas-CSS point -> image-native point. */
  PhotoWeaverApp.prototype.viewToImage = function (vx, vy) {
    return this.viewport.view.screenToImage(Number(vx), Number(vy));
  };

  /** DOM client coords (e.clientX/Y) -> image-native point. */
  PhotoWeaverApp.prototype.screenToImage = function (clientX, clientY) {
    return this.viewport.clientToImage(Number(clientX), Number(clientY));
  };

  /** Image-native point -> DOM client coords. */
  PhotoWeaverApp.prototype.imageToScreen = function (x, y) {
    return this.viewport.imageToClient(Number(x), Number(y));
  };

  /* ================================================================
   * Image loading + buffer lifecycle
   * ================================================================ */

  /**
   * Adopt a new source. Always releases the previous bitmap / object
   * URL and resets regions + mask + history so nothing from the
   * previous image can survive.
   */
  PhotoWeaverApp.prototype._installSource = function (width, height, paint, release, meta) {
    meta = meta || {};
    this._releaseSourceBuffers();

    var W = Math.max(1, Math.round(width));
    var H = Math.max(1, Math.round(height));

    // Resizing the source canvas drops its previous backing store.
    this.sourceCanvas.width = W;
    this.sourceCanvas.height = H;
    this.sourceCtx = this.sourceCanvas.getContext('2d', { willReadFrequently: true });
    this.sourceCtx.imageSmoothingEnabled = true;
    paint(this.sourceCtx, W, H);

    // Native-resolution overlay canvas for the union mask.
    this.overlayCanvas.width = W;
    this.overlayCanvas.height = H;
    this.overlayCtx = this.overlayCanvas.getContext('2d');
    this.overlayImage = this.overlayCtx.createImageData(W, H);

    this.sourceRelease = typeof release === 'function' ? release : null;
    this.sourceName = meta.name || 'local-image';
    this.hasImage = true;

    // ---- Reset all per-image state ----
    this.regions = [];
    this.selectedId = null;
    this.activeStroke = null;
    this.panState = null;
    this.pinchState = null;
    this.pointers.clear();
    this.mask = PWMask.createMask(W, H);
    this._maskDirty = true;
    this._history = [[]];
    this._histIndex = 0;

    // Make sure the viewport knows the new wrapper size, then fit.
    this.viewport.resize(this.wrap.clientWidth || 900, this.wrap.clientHeight || 600);
    this.viewport.view.setImageSize(W, H);

    // ---- UI ----
    var empty = this.$('empty-state');
    if (empty) empty.style.display = 'none';
    ['export-png-btn', 'export-jpg-btn', 'undo-btn', 'redo-btn', 'clear-btn'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.disabled = false;
    });
    this._syncRegionList();
    this._syncHistoryButtons();
    this._syncZoomLabel();
    this._updateDocInfo();
    this._updateStats();
    this._updateCursorRing();
    this.scheduleRender();
    this._emit('load', { name: this.sourceName, width: W, height: H });
    return this;
  };

  /** Release bitmap/URL and zero/drop native buffers of current image. */
  PhotoWeaverApp.prototype._releaseSourceBuffers = function () {
    if (this.sourceRelease) {
      try { this.sourceRelease(); } catch (e) { /* already closed */ }
      this.sourceRelease = null;
    }
    if (this.sourceCanvas) {
      try { this.sourceCanvas.width = 0; this.sourceCanvas.height = 0; } catch (e) {}
    }
    if (this.overlayCanvas) {
      try { this.overlayCanvas.width = 0; this.overlayCanvas.height = 0; } catch (e) {}
    }
    if (this.mask && this.mask.data) {
      try { this.mask.data.fill(0); } catch (e) {}
    }
    this.overlayImage = null;
  };

  /** Load from a File/Blob (the <input type=file"> and drag-drop path). */
  PhotoWeaverApp.prototype.loadImageFile = function (file) {
    var self = this;
    if (!file) return Promise.reject(new Error('no file'));
    var name = file.name || 'local-image';
    return this._decodeFile(file).then(function (decoded) {
      self._installSource(
        decoded.width, decoded.height,
        function (ctx) {
          ctx.drawImage(decoded.source, 0, 0, decoded.width, decoded.height);
        },
        decoded.close,
        { name: name }
      );
      self.toast('已载入 ' + name + '（' + decoded.width + '×' + decoded.height + '）');
      return self;
    });
  };

  PhotoWeaverApp.prototype._decodeFile = function (file) {
    // Preferred: createImageBitmap (also closes cleanly via .close()).
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file).then(function (bmp) {
        return {
          source: bmp, width: bmp.width, height: bmp.height,
          close: function () { try { bmp.close(); } catch (e) {} }
        };
      }).catch(function () {
        return PhotoWeaverApp._loadHTMLImage(URL.createObjectURL(file), true);
      });
    }
    return PhotoWeaverApp._loadHTMLImage(URL.createObjectURL(file), true);
  };

  /** Load from a data: URL (scriptable verification path). */
  PhotoWeaverApp.prototype.loadImageDataURL = function (dataURL, name) {
    var self = this;
    return PhotoWeaverApp._loadHTMLImage(dataURL, false).then(function (decoded) {
      self._installSource(
        decoded.width, decoded.height,
        function (ctx) { ctx.drawImage(decoded.source, 0, 0); },
        decoded.close,
        { name: name || 'data-url-image' }
      );
      return self;
    });
  };

  /** Load from an http(s) URL. Cross-origin images need CORS headers. */
  PhotoWeaverApp.prototype.loadImageURL = function (url, name) {
    var self = this;
    return PhotoWeaverApp._loadHTMLImage(url, false, true).then(function (decoded) {
      self._installSource(
        decoded.width, decoded.height,
        function (ctx) { ctx.drawImage(decoded.source, 0, 0); },
        decoded.close,
        { name: name || url }
      );
      return self;
    });
  };

  /**
   * Load raw RGBA pixels (the most deterministic scriptable entry:
   * test harnesses can synthesise pixels without any image codec).
   */
  PhotoWeaverApp.prototype.loadImageRGBA = function (width, height, rgba, name) {
    var W = Math.round(width), H = Math.round(height);
    var data = rgba instanceof Uint8ClampedArray ? rgba : new Uint8ClampedArray(rgba);
    if (data.length < W * H * 4) throw new Error('loadImageRGBA: buffer too small');
    return this._installSource(W, H, function (ctx) {
      var img = ctx.createImageData(W, H);
      img.data.set(data.subarray(0, W * H * 4));
      ctx.putImageData(img, 0, 0);
    }, null, { name: name || 'rgba-sample' });
  };

  /** Load from an existing canvas / ImageBitmap / HTMLImageElement. */
  PhotoWeaverApp.prototype.loadImageSource = function (source, name) {
    var W = source.width || source.naturalWidth;
    var H = source.height || source.naturalHeight;
    if (!W || !H) throw new Error('loadImageSource: cannot determine dimensions');
    var close = null;
    if (typeof source.close === 'function' && source !== this.sourceCanvas) {
      // Caller owns the bitmap; do not close it ourselves unless we
      // created it. Track nothing.
    }
    return this._installSource(W, H, function (ctx) { ctx.drawImage(source, 0, 0, W, H); }, close, { name: name || 'canvas-image' });
  };

  /** Procedural built-in sample so the workspace is tryable offline. */
  PhotoWeaverApp.prototype.loadSample = function () {
    var sample = PhotoWeaverApp._createSampleCanvas();
    this._installSource(
      sample.width, sample.height,
      function (ctx) { ctx.drawImage(sample, 0, 0); },
      null,
      { name: 'photoweaver-sample.png' }
    );
    this.toast('已载入示例图：在画面上拖动画出擦除区域');
    return this;
  };

  PhotoWeaverApp._loadHTMLImage = function (src, revokeOnClose, crossOrigin) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      if (crossOrigin) img.crossOrigin = 'anonymous';
      img.onload = function () {
        resolve({
          source: img,
          width: img.naturalWidth || img.width,
          height: img.naturalHeight || img.height,
          close: function () { if (revokeOnClose) { try { URL.revokeObjectURL(src); } catch (e) {} } }
        });
      };
      img.onerror = function () {
        if (revokeOnClose) { try { URL.revokeObjectURL(src); } catch (e) {} }
        reject(new Error('图片解码失败: ' + String(src).slice(0, 80)));
      };
      img.src = src;
    });
  };

  /**
   * Remove the current image entirely and release all bitmap/mask
   * buffers, returning to the empty drop-zone state.
   */
  PhotoWeaverApp.prototype.clearImage = function () {
    this._releaseSourceBuffers();
    this.hasImage = false;
    this.sourceName = '';
    this.regions = [];
    this.selectedId = null;
    this.activeStroke = null;
    this._history = [[]];
    this._histIndex = 0;
    this.mask = PWMask.createMask(1, 1);
    var empty = this.$('empty-state');
    if (empty) empty.style.display = '';
    ['export-png-btn', 'export-jpg-btn'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.disabled = true;
    });
    this._syncRegionList();
    this._syncHistoryButtons();
    this._updateDocInfo();
    this._updateStats();
    var ring = this.$('brush-cursor');
    if (ring) ring.style.opacity = '0';
    this.scheduleRender();
    this._emit('clear-image', null);
    return this;
  };

  /** Dispose listeners / observers / buffers (used by tests). */
  PhotoWeaverApp.prototype.dispose = function () {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.viewport.disconnect();
    window.removeEventListener('dragover', this._bound.dragOver);
    window.removeEventListener('dragleave', this._bound.dragLeave);
    window.removeEventListener('drop', this._bound.drop);
    window.removeEventListener('keydown', this._bound.keyDown);
    window.removeEventListener('keyup', this._bound.keyUp);
    var c = this.canvas;
    c.removeEventListener('pointerdown', this._bound.pointerDown);
    c.removeEventListener('pointermove', this._bound.pointerMove);
    c.removeEventListener('pointerup', this._bound.pointerUp);
    c.removeEventListener('pointercancel', this._bound.pointerCancel);
    c.removeEventListener('wheel', this._bound.wheel);
    this._releaseSourceBuffers();
    return this;
  };

  /* ================================================================
   * Region operations (scriptable + UI)
   * ================================================================ */

  /**
   * Add a region from image-native points.
   * @param points [{x,y}] | [[x,y]] | flat numbers
   * @param radius brush radius in IMAGE pixels (optional; defaults to
   *        the current on-screen brush converted through the view)
   * @param opts {id?, color?, polygon?:boolean}
   */
  PhotoWeaverApp.prototype.addRegion = function (points, radius, opts) {
    if (!this.hasImage) throw new Error('PhotoWeaver.addRegion: load an image first');
    opts = opts || {};
    var r = (radius == null || isNaN(Number(radius))) ? this.currentBrushRadiusImage() : Number(radius);
    var region = opts.polygon
      ? PWMask.createPolygonRegion(points, opts)
      : PWMask.createRegion(points, r, opts);
    this.regions.push(region);
    this.selectedId = region.id;
    this._commitHistory();
    this._rebuildMask();
    this._syncRegionList();
    this._updateStats();
    this.scheduleRender();
    this._emit('add-region', region);
    return region;
  };

  /** Add a solid polygon region (image-native coordinates). */
  PhotoWeaverApp.prototype.addPolygonRegion = function (points, opts) {
    return this.addRegion(points, null, Object.assign({ polygon: true }, opts || {}));
  };

  /** Remove one region by id. */
  PhotoWeaverApp.prototype.removeRegion = function (id) {
    var idx = -1;
    for (var i = 0; i < this.regions.length; i++) {
      if (String(this.regions[i].id) === String(id)) { idx = i; break; }
    }
    if (idx < 0) return false;
    var removed = this.regions.splice(idx, 1)[0];
    if (this.selectedId === removed.id) this.selectedId = null;
    this._commitHistory();
    this._rebuildMask();
    this._syncRegionList();
    this._updateStats();
    this.scheduleRender();
    this._emit('remove-region', removed);
    return true;
  };

  /** Remove the most recently added region (one-by-one undo). */
  PhotoWeaverApp.prototype.undoLastRegion = function () {
    if (!this.regions.length) return null;
    var r = this.regions.pop();
    this._commitHistory();
    this._rebuildMask();
    this._syncRegionList();
    this._updateStats();
    this.scheduleRender();
    this._emit('remove-region', r);
    return r;
  };

  /** Remove all regions (mask buffers reset; history allows undo). */
  PhotoWeaverApp.prototype.clearRegions = function () {
    if (!this.regions.length) return this;
    this.regions = [];
    this.selectedId = null;
    this.activeStroke = null;
    this._commitHistory();
    this._rebuildMask();
    this._syncRegionList();
    this._updateStats();
    this.scheduleRender();
    this._emit('clear-regions', null);
    return this;
  };

  /* ---- snapshot history (undo / redo across every mutation) ---- */

  PhotoWeaverApp.prototype._snapshot = function () {
    return PWMask.cloneRegions(this.regions);
  };

  PhotoWeaverApp.prototype._commitHistory = function () {
    this._history = this._history.slice(0, this._histIndex + 1);
    this._history.push(this._snapshot());
    this._histIndex = this._history.length - 1;
    this._syncHistoryButtons();
  };

  PhotoWeaverApp.prototype._restoreHistory = function (index) {
    this._histIndex = index;
    this.regions = PWMask.cloneRegions(this._history[index]);
    this.activeStroke = null;
    this._rebuildMask();
    this._syncRegionList();
    this._syncHistoryButtons();
    this._updateStats();
    this.scheduleRender();
    this._emit('history', { index: index });
  };

  PhotoWeaverApp.prototype.undo = function () {
    if (this._histIndex <= 0) return false;
    this._restoreHistory(this._histIndex - 1);
    return true;
  };

  PhotoWeaverApp.prototype.redo = function () {
    if (this._histIndex >= this._history.length - 1) return false;
    this._restoreHistory(this._histIndex + 1);
    return true;
  };

  PhotoWeaverApp.prototype._syncHistoryButtons = function () {
    var u = this.$('undo-btn'), r = this.$('redo-btn'), c = this.$('clear-btn');
    if (u) u.disabled = this._histIndex <= 0;
    if (r) r.disabled = this._histIndex >= this._history.length - 1;
    if (c) c.disabled = this.regions.length === 0;
  };

  /** Rebuild the union mask from the region list (source of truth). */
  PhotoWeaverApp.prototype._rebuildMask = function () {
    if (!this.hasImage) return;
    this.mask = PWMask.rasterizeRegions(this.regions, this.mask.width, this.mask.height);
    this._maskDirty = true;
  };

  /* ================================================================
   * Region list panel
   * ================================================================ */

  PhotoWeaverApp.prototype._syncRegionList = function () {
    var list = this.$('region-list');
    var count = this.$('region-count');
    if (count) count.textContent = String(this.regions.length);
    if (!list) return;
    list.innerHTML = '';
    var self = this;
    if (this.regions.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'region-list-empty';
      empty.textContent = '还没有擦除区域。在图片上拖动画笔即可圈出第一个区域。';
      list.appendChild(empty);
      return;
    }
    this.regions.forEach(function (region, i) {
      var li = document.createElement('li');
      li.className = 'region-item' + (self.selectedId === region.id ? ' selected' : '');
      li.dataset.id = region.id;

      var dot = document.createElement('span');
      dot.className = 'region-dot';
      dot.style.background = region.color;

      var meta = document.createElement('span');
      meta.className = 'region-meta';
      var stroke = region.strokes[0] || {};
      var pts = stroke.points ? stroke.points.length : 0;
      var radius = stroke.radius != null ? Math.round(stroke.radius) : '—';
      meta.innerHTML = '<strong>区域 ' + (i + 1) + '</strong>' +
        '<small>' + (region.kind === 'polygon' ? '多边形' : '画笔') +
        ' · ' + pts + ' 采样点 · r=' + radius + 'px（原图）</small>';

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'region-del';
      del.setAttribute('aria-label', '删除区域 ' + (i + 1));
      del.title = '删除该区域';
      del.textContent = '✕';
      del.addEventListener('click', function (e) {
        e.stopPropagation();
        self.removeRegion(region.id);
      });

      li.appendChild(dot);
      li.appendChild(meta);
      li.appendChild(del);
      li.addEventListener('click', function () {
        self.selectedId = region.id;
        self._syncRegionList();
      });
      list.appendChild(li);
    });
  };

  /* ================================================================
   * Pointer interaction
   * ================================================================ */

  PhotoWeaverApp.prototype._eventImagePoint = function (e) {
    return this.viewport.clientToImage(e.clientX, e.clientY);
  };

  PhotoWeaverApp.prototype._onPointerDown = function (e) {
    if (!this.hasImage) { this.toast('请先打开一张本地图片'); return; }
    var c = this.canvas;
    try { c.setPointerCapture(e.pointerId); } catch (err) {}
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch takes priority.
    if (this.pointers.size === 2) {
      this.activeStroke = null;
      this._rebuildMask();
      this._startPinch();
      this.scheduleRender();
      return;
    }

    var wantsPan = this.tool === 'pan' || e.button === 1 || e.button === 2 || this.spaceDown || e.altKey;
    if (wantsPan) {
      this.panState = {
        pointerId: e.pointerId,
        startX: e.clientX, startY: e.clientY,
        panX: this.viewport.view.panX, panY: this.viewport.view.panY
      };
      c.classList.add('is-panning');
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    var p = this._eventImagePoint(e);
    var radius = this.currentBrushRadiusImage();
    this.activeStroke = {
      pointerId: e.pointerId,
      radius: radius,
      points: [p]
    };
    // Immediate dot stamp so a click without drag leaves a mark.
    PWMask.paintSegment(this.mask, this.mask.width, this.mask.height,
      p.x, p.y, p.x, p.y, radius);
    this._maskDirty = true;
    this.cursorVisible = true;
    this._updateCursorRing(e);
    this.scheduleRender();
  };

  PhotoWeaverApp.prototype._onPointerMove = function (e) {
    this._updateCursorRing(e);
    if (this.pointers.has(e.pointerId)) {
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (this.pinchState && this.pointers.size >= 2) {
      this._updatePinch();
      return;
    }

    if (this.panState && e.pointerId === this.panState.pointerId) {
      var dx = e.clientX - this.panState.startX;
      var dy = e.clientY - this.panState.startY;
      this.viewport.view.setPan(this.panState.panX + dx, this.panState.panY + dy);
      this._syncZoomLabel();
      this._updateStats();
      this.scheduleRender();
      return;
    }

    var stroke = this.activeStroke;
    if (stroke && e.pointerId === stroke.pointerId) {
      var p = this._eventImagePoint(e);
      var last = stroke.points[stroke.points.length - 1];
      PWMask.paintSegment(this.mask, this.mask.width, this.mask.height,
        last.x, last.y, p.x, p.y, stroke.radius);
      stroke.points.push(p);
      this._maskDirty = true;
      this.scheduleRender();
    }
  };

  PhotoWeaverApp.prototype._onPointerUp = function (e) {
    this.pointers.delete(e.pointerId);
    try { this.canvas.releasePointerCapture(e.pointerId); } catch (err) {}

    if (this.pinchState && this.pointers.size < 2) {
      this.pinchState = null;
    }

    if (this.panState && e.pointerId === this.panState.pointerId) {
      this.panState = null;
      this.canvas.classList.remove('is-panning');
      return;
    }

    var stroke = this.activeStroke;
    if (stroke && e.pointerId === stroke.pointerId) {
      this.activeStroke = null;
      var color = PWMask.REGION_COLORS[this.regions.length % PWMask.REGION_COLORS.length];
      var region = PWMask.createRegion(stroke.points, stroke.radius, { color: color });
      this.regions.push(region);
      this.selectedId = region.id;
      this._commitHistory();
      // Rebuild from the canonical region list so the buffer is exactly
      // rasterize(regions), independent of incremental stamping.
      this._rebuildMask();
      this._syncRegionList();
      this._syncHistoryButtons();
      this._updateStats();
      this.scheduleRender();
      this._emit('add-region', region);
    }
  };

  PhotoWeaverApp.prototype._onPointerCancel = function (e) {
    this.pointers.delete(e.pointerId);
    if (this.panState) { this.panState = null; this.canvas.classList.remove('is-panning'); }
    if (this.activeStroke && e.pointerId === this.activeStroke.pointerId) {
      this.activeStroke = null;
      this._rebuildMask(); // drop the unfinished stroke
      this.scheduleRender();
    }
    this.pinchState = null;
  };

  /* ---- pinch zoom (two pointers) ---- */

  PhotoWeaverApp.prototype._startPinch = function () {
    var pts = Array.from(this.pointers.values());
    if (pts.length < 2) return;
    var dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
    var rect = this.canvas.getBoundingClientRect();
    var midClientX = (pts[0].x + pts[1].x) / 2;
    var midClientY = (pts[0].y + pts[1].y) / 2;
    this.pinchState = {
      distance: Math.max(1, Math.sqrt(dx * dx + dy * dy)),
      scale0: this.viewport.view.scale,
      anchor: { x: midClientX - rect.left, y: midClientY - rect.top }
    };
  };

  PhotoWeaverApp.prototype._updatePinch = function () {
    if (!this.pinchState) return;
    var pts = Array.from(this.pointers.values());
    if (pts.length < 2) return;
    var dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
    var dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
    var target = this.pinchState.scale0 * (dist / this.pinchState.distance);
    this.viewport.view.setScale(target, this.pinchState.anchor);
    this._syncZoomLabel();
    this._updateCursorRing();
    this.scheduleRender();
  };

  /* ---- brush cursor ring ---- */

  PhotoWeaverApp.prototype._updateCursorRing = function (e) {
    var ring = this.$('brush-cursor');
    if (!ring) return;
    if (!this.hasImage || this.tool !== 'brush' || this.spaceDown) {
      ring.style.opacity = '0';
      return;
    }
    var rImage = this.activeStroke ? this.activeStroke.radius : this.currentBrushRadiusImage();
    var diameterCss = rImage * 2 * this.viewport.view.scale;
    ring.style.width = diameterCss + 'px';
    ring.style.height = diameterCss + 'px';
    if (e && typeof e.clientX === 'number') {
      var rect = this.canvas.getBoundingClientRect();
      ring.style.left = (e.clientX - rect.left) + 'px';
      ring.style.top = (e.clientY - rect.top) + 'px';
      ring.style.opacity = '1';
    } else if (this.cursorVisible) {
      ring.style.opacity = '1';
    }
  };

  /* ================================================================
   * Rendering
   * ================================================================ */

  PhotoWeaverApp.prototype._buildCheckerPattern = function () {
    var c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    var g = c.getContext('2d');
    g.fillStyle = '#20242e';
    g.fillRect(0, 0, 16, 16);
    g.fillStyle = '#2a2f3c';
    g.fillRect(0, 0, 8, 8);
    g.fillRect(8, 8, 8, 8);
    this._checker = this.canvas.getContext('2d').createPattern(c, 'repeat');
  };

  PhotoWeaverApp.prototype.scheduleRender = function () {
    if (this._raf) return;
    var self = this;
    this._raf = requestAnimationFrame(function () {
      self._raf = 0;
      self.render();
    });
  };

  PhotoWeaverApp.prototype.render = function () {
    var ctx = this.viewport.applyDpr();
    var v = this.viewport.view;
    var W = this.viewport.cssW, H = this.viewport.cssH;

    ctx.clearRect(0, 0, W, H);
    if (this._checker) {
      ctx.fillStyle = this._checker;
      ctx.fillRect(0, 0, W, H);
    } else {
      ctx.fillStyle = '#14171f';
      ctx.fillRect(0, 0, W, H);
    }

    if (!this.hasImage) return;

    // 1) Original image at the current transform (full native source).
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    var dw = this.sourceCanvas.width * v.scale;
    var dh = this.sourceCanvas.height * v.scale;
    ctx.drawImage(this.sourceCanvas, v.offsetX, v.offsetY, dw, dh);

    // 2) Union mask overlay, coloured from the native coverage buffer.
    if (this._maskDirty) {
      this._rebuildOverlayImage();
      this._maskDirty = false;
    }
    if (this.overlayImage) {
      this.overlayCtx.putImageData(this.overlayImage, 0, 0);
      ctx.drawImage(this.overlayCanvas, 0, 0, this.overlayCanvas.width, this.overlayCanvas.height,
        v.offsetX, v.offsetY, dw, dh);
    }

    // 3) Image frame.
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(v.offsetX + 0.5, v.offsetY + 0.5, Math.max(0, dw - 1), Math.max(0, dh - 1));

    // 4) Per-region centre paths + number badges (identity layer).
    this._drawRegionGuides(ctx);

    // 5) In-progress stroke centre line.
    if (this.activeStroke) {
      this._strokePathOnCtx(ctx, this.activeStroke.points, '#ffffff', 1.4, 0.9);
    }
  };

  PhotoWeaverApp.prototype._rebuildOverlayImage = function () {
    if (!this.overlayImage || !this.mask) return;
    var img = this.overlayImage.data;
    var m = this.mask.data;
    for (var i = 0; i < m.length; i++) {
      var cov = m[i];
      var o = i * 4;
      if (cov > 0) {
        img[o] = 255;
        img[o + 1] = 77;
        img[o + 2] = 109;
        img[o + 3] = Math.min(205, Math.round(cov * 0.82));
      } else {
        img[o] = 0; img[o + 1] = 0; img[o + 2] = 0; img[o + 3] = 0;
      }
    }
  };

  PhotoWeaverApp.prototype._strokePathOnCtx = function (ctx, points, color, width, alpha) {
    if (!points || !points.length) return;
    var v = this.viewport.view;
    ctx.save();
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (var i = 0; i < points.length; i++) {
      var s = v.imageToScreen(points[i].x, points[i].y);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    }
    ctx.stroke();
    ctx.restore();
  };

  PhotoWeaverApp.prototype._drawRegionGuides = function (ctx) {
    var v = this.viewport.view;
    for (var i = 0; i < this.regions.length; i++) {
      var region = this.regions[i];
      var selected = this.selectedId === region.id;
      for (var sIdx = 0; sIdx < region.strokes.length; sIdx++) {
        var st = region.strokes[sIdx];
        if ((st.type || 'brush') === 'polygon') {
          // Polygon outline.
          ctx.save();
          ctx.strokeStyle = region.color;
          ctx.globalAlpha = selected ? 1 : 0.85;
          ctx.lineWidth = selected ? 2.2 : 1.4;
          ctx.lineJoin = 'round';
          ctx.beginPath();
          st.points.forEach(function (p, k) {
            var sp = v.imageToScreen(p.x, p.y);
            if (k === 0) ctx.moveTo(sp.x, sp.y); else ctx.lineTo(sp.x, sp.y);
          }, this);
          ctx.closePath();
          ctx.stroke();
          ctx.restore();
        } else {
          // Dark underlay + coloured centreline for contrast.
          this._strokePathOnCtx(ctx, st.points, 'rgba(0,0,0,0.55)', selected ? 3.4 : 2.6, 0.9);
          this._strokePathOnCtx(ctx, st.points, region.color, selected ? 1.8 : 1.2, 0.95);
        }
      }
      // Number badge at first point of first stroke.
      var first = region.strokes[0] && region.strokes[0].points[0];
      if (first) {
        var bp = v.imageToScreen(first.x, first.y);
        var label = String(i + 1);
        ctx.save();
        ctx.beginPath();
        ctx.arc(bp.x, bp.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = region.color;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.stroke();
        ctx.fillStyle = '#10131a';
        ctx.font = 'bold 11px -apple-system, Segoe UI, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, bp.x, bp.y + 0.5);
        ctx.restore();
      }
    }
  };

  /* ================================================================
   * Status readouts
   * ================================================================ */

  PhotoWeaverApp.prototype._updateDocInfo = function () {
    var el = this.$('doc-info');
    if (!el) return;
    if (this.hasImage) {
      el.textContent = this.sourceName + ' · ' + this.sourceCanvas.width + '×' + this.sourceCanvas.height;
      el.title = this.sourceName;
    } else {
      el.textContent = '未打开图片';
      el.title = '';
    }
  };

  PhotoWeaverApp.prototype._updateStats = function () {
    this._updateDocInfo();
    var dim = this.$('stat-dim');
    var zoom = this.$('stat-zoom');
    var maskEl = this.$('stat-mask');
    var buf = this.$('stat-buffer');
    if (dim) dim.textContent = this.hasImage ? this.sourceCanvas.width + ' × ' + this.sourceCanvas.height + ' px' : '—';
    if (zoom) zoom.textContent = this.hasImage ? Math.round(this.viewport.view.scale * 100) + '%（相对适配 ' + Math.round(this.viewport.view.zoom * 100) + '%）' : '—';
    if (maskEl) {
      if (this.hasImage && this.mask) {
        var st = PWMask.maskStats(this.mask);
        maskEl.textContent = st.masked.toLocaleString() + ' px（' + (st.coverage * 100).toFixed(2) + '% 覆盖）';
      } else maskEl.textContent = '—';
    }
    if (buf) {
      buf.textContent = this.hasImage
        ? 'source ' + this.sourceCanvas.width + '×' + this.sourceCanvas.height +
          ' · mask ' + this.mask.width + '×' + this.mask.height
        : '已释放';
    }
  };

  /* ================================================================
   * Export
   * ================================================================ */

  /**
   * Build the export canvas at ORIGINAL pixel dimensions with the
   * context fill applied to masked pixels. Returns a canvas.
   */
  PhotoWeaverApp.prototype.getExportCanvas = function (options) {
    if (!this.hasImage) throw new Error('PhotoWeaver.exportCanvas: no image loaded');
    options = options || {};
    var W = this.sourceCanvas.width, H = this.sourceCanvas.height;
    var srcImageData = this.sourceCtx.getImageData(0, 0, W, H);
    var canvas = PWExport.renderExportCanvas(srcImageData, this.mask.data, {
      threshold: options.threshold,
      smooth: options.smooth,
      method: options.method,
      flattenWhite: options.format === 'image/jpeg' || options.flattenWhite === true
    });
    return canvas;
  };

  PhotoWeaverApp.prototype.exportCanvas = function (options) {
    return this.getExportCanvas(options);
  };

  /** Export to a Blob (default PNG). */
  PhotoWeaverApp.prototype.exportBlob = function (type, quality, options) {
    var canvas = this.getExportCanvas(Object.assign({ format: type || 'image/png' }, options || {}));
    return PWExport.canvasToBlob(canvas, type || 'image/png', quality);
  };

  /** Export to a data URL — the convenient scriptable export entry. */
  PhotoWeaverApp.prototype.exportDataURL = function (type, quality, options) {
    var self = this;
    var mime = type || 'image/png';
    return this.exportBlob(mime, quality, options).then(function (blob) {
      return PWExport.blobToDataURL(blob);
    });
  };

  /** Trigger a browser download of the processed image. */
  PhotoWeaverApp.prototype.downloadExport = function (format) {
    var self = this;
    var mime = format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : 'image/png';
    var ext = mime === 'image/jpeg' ? 'jpg' : 'png';
    var base = (this.sourceName || 'photoweaver').replace(/\.[^.]+$/, '').replace(/[^\w\-一-龥]+/g, '-') || 'photoweaver';
    var filename = base + '-weaved.' + ext;
    return this.exportBlob(mime, 0.92).then(function (blob) {
      PWExport.downloadBlob(blob, filename);
      self.toast('已导出 ' + filename + '（原分辨率）');
      self._emit('export', { filename: filename, type: mime });
      return filename;
    }).catch(function (err) {
      console.error('[PhotoWeaver] export failed', err);
      self.toast('导出失败：' + (err && err.message ? err.message : err), 'error');
      throw err;
    });
  };

  /**
   * Diagnostic: compare export pixels against the source. Returns
   * counts that verification scripts can assert on.
   */
  PhotoWeaverApp.prototype.verifyExport = function (options) {
    if (!this.hasImage) throw new Error('verifyExport: no image');
    var W = this.sourceCanvas.width, H = this.sourceCanvas.height;
    var src = this.sourceCtx.getImageData(0, 0, W, H).data;
    var outCanvas = this.getExportCanvas(options);
    var out = outCanvas.getContext('2d').getImageData(0, 0, W, H).data;
    var threshold = (options && options.threshold) || 127;
    var untouchedMismatches = 0, maskedChanged = 0, maskedTotal = 0;
    var sampleMasked = null;
    for (var i = 0, p = 0; i < this.mask.data.length; i++, p += 4) {
      var isHole = this.mask.data[i] > threshold;
      if (isHole) {
        maskedTotal++;
        if (out[p] !== src[p] || out[p + 1] !== src[p + 1] || out[p + 2] !== src[p + 2]) maskedChanged++;
        if (!sampleMasked && maskedTotal === Math.floor(maskedTotal / 2) + 1) {
          sampleMasked = { x: i % W, y: (i / W) | 0, src: [src[p], src[p + 1], src[p + 2]], out: [out[p], out[p + 1], out[p + 2]] };
        }
      } else {
        if (out[p] !== src[p] || out[p + 1] !== src[p + 1] || out[p + 2] !== src[p + 2] || out[p + 3] !== src[p + 3]) {
          untouchedMismatches++;
        }
      }
    }
    return {
      width: W, height: H,
      maskPixels: this.maskStats().masked,
      maskedTotal: maskedTotal,
      maskedChanged: maskedChanged,
      untouchedMismatches: untouchedMismatches,
      exportHash: PWExport.hashRGBA(out),
      sourceHash: PWExport.hashRGBA(src),
      sampleMasked: sampleMasked
    };
  };

  PhotoWeaverApp.prototype.maskStats = function () {
    return PWMask.maskStats(this.mask);
  };

  /* ================================================================
   * Serialised state for scripted verification
   * ================================================================ */

  PhotoWeaverApp.prototype.getState = function () {
    return {
      version: PWMask.VERSION,
      hasImage: this.hasImage,
      name: this.sourceName,
      width: this.hasImage ? this.sourceCanvas.width : 0,
      height: this.hasImage ? this.sourceCanvas.height : 0,
      tool: this.tool,
      brush: {
        displayDiameter: this.brushDisplayDiameter,
        radiusImage: this.hasImage ? this.currentBrushRadiusImage() : null
      },
      view: this.viewport.view.toJSON(),
      regionCount: this.regions.length,
      selectedId: this.selectedId,
      regions: PWMask.cloneRegions(this.regions),
      mask: this.hasImage ? PWMask.maskStats(this.mask) : null,
      history: { index: this._histIndex, length: this._history.length },
      canUndo: this._histIndex > 0,
      canRedo: this._histIndex < this._history.length - 1
    };
  };

  /** Copy of the live union coverage mask (Uint8Array, native res). */
  PhotoWeaverApp.prototype.getMaskData = function () {
    return this.mask ? new Uint8Array(this.mask.data) : new Uint8Array(0);
  };

  /** Source pixels as ImageData (for test-side comparison). */
  PhotoWeaverApp.prototype.getSourceImageData = function () {
    if (!this.hasImage) return null;
    return this.sourceCtx.getImageData(0, 0, this.sourceCanvas.width, this.sourceCanvas.height);
  };

  /* ================================================================
   * Built-in deterministic sample artwork
   * ================================================================ */

  PhotoWeaverApp._createSampleCanvas = function () {
    var W = 480, H = 320;
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var g = c.getContext('2d');

    // Sky gradient.
    var sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#8ec9ff');
    sky.addColorStop(0.62, '#cfe9ff');
    sky.addColorStop(0.62, '#7fbf6a');
    sky.addColorStop(1, '#4e9448');
    g.fillStyle = sky;
    g.fillRect(0, 0, W, H);

    // Sun.
    g.fillStyle = '#ffd66b';
    g.beginPath(); g.arc(400, 62, 34, 0, Math.PI * 2); g.fill();

    // Distant hills.
    g.fillStyle = '#5d9e57';
    g.beginPath();
    g.moveTo(0, 210);
    g.quadraticCurveTo(120, 150, 250, 205);
    g.quadraticCurveTo(360, 250, 480, 195);
    g.lineTo(480, H); g.lineTo(0, H); g.closePath(); g.fill();

    // A red "photobomber" box (the classic erase target).
    g.fillStyle = '#d93025';
    g.fillRect(96, 118, 118, 96);
    g.fillStyle = '#a51f17';
    g.fillRect(96, 118, 118, 14);
    g.fillStyle = '#f1f3f4';
    g.fillRect(120, 150, 70, 34);

    // A blue balloon / circle.
    g.fillStyle = '#1a73e8';
    g.beginPath(); g.arc(330, 150, 34, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#0d47a1'; g.lineWidth = 3;
    g.beginPath(); g.moveTo(330, 184); g.quadraticCurveTo(322, 210, 332, 232); g.stroke();

    // A few flowers (small dots) for texture.
    var flowerColors = ['#ff6d9e', '#ffffff', '#ffca28', '#e040fb'];
    for (var i = 0; i < 26; i++) {
      var fx = 18 + (i * 67) % 450;
      var fy = 240 + ((i * 37) % 66);
      g.fillStyle = flowerColors[i % flowerColors.length];
      g.beginPath(); g.arc(fx, fy, 4 + (i % 3), 0, Math.PI * 2); g.fill();
    }
    return c;
  };

  return PhotoWeaverApp;
});

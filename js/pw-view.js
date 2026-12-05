/*!
 * PhotoWeaver - pw-view.js
 * ------------------------------------------------------------------
 * Canvas zoom / pan / coordinate mapping module.
 *
 * Two layers:
 *   - ViewTransform: pure maths, no DOM. Maps between IMAGE-native
 *     pixels and canvas-CSS pixels. Fully unit-testable in Node.
 *   - CanvasViewport: thin DOM wrapper that owns the <canvas>, its
 *     devicePixelRatio backing store and ResizeObserver sizing.
 *
 * Because regions live in image coordinates and every screen pointer
 * is converted through ViewTransform at event time, changing zoom,
 * panning or the canvas size can never misplace existing regions.
 *
 * UMD: browser global `PWView` / CommonJS module.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PWView = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  /**
   * Pure image<->view coordinate transform.
   *
   * Mapping (view/CSS pixels, origin at canvas top-left):
   *   screen = offset + image * scale
   *   offset = centering offset for `scale` + user pan
   *   scale  = fitScale * zoomMultiplier
   */
  function ViewTransform(viewW, viewH, imgW, imgH, options) {
    options = options || {};
    this.padding = options.padding == null ? 28 : options.padding;
    this.minScale = options.minScale == null ? 0.02 : options.minScale;
    this.maxScale = options.maxScale == null ? 40 : options.maxScale;

    this.viewW = Math.max(1, viewW || 1);
    this.viewH = Math.max(1, viewH || 1);
    this.imgW = Math.max(1, imgW || 1);
    this.imgH = Math.max(1, imgH || 1);

    // Absolute scale (CSS px per image px). `zoom` is the multiplier
    // relative to the fit-to-window scale.
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;

    this.fitScale = 1;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.recalc();
  }

  ViewTransform.prototype.recalc = function () {
    var availW = Math.max(1, this.viewW - this.padding * 2);
    var availH = Math.max(1, this.viewH - this.padding * 2);
    this.fitScale = Math.min(availW / this.imgW, availH / this.imgH);
    this.scale = clamp(this.fitScale * this.zoom, this.minScale, this.maxScale);
    // Note: if the clamp kicked in, `zoom` no longer equals scale/fit;
    // keep zoom consistent for UI readouts.
    this.zoom = this.scale / this.fitScale;
    this.offsetX = (this.viewW - this.imgW * this.scale) / 2 + this.panX;
    this.offsetY = (this.viewH - this.imgH * this.scale) / 2 + this.panY;
    return this;
  };

  ViewTransform.prototype.setViewSize = function (w, h) {
    this.viewW = Math.max(1, w || 1);
    this.viewH = Math.max(1, h || 1);
    this.recalc();
    return this;
  };

  /** New image loaded -> reset to fit, drop pan. */
  ViewTransform.prototype.setImageSize = function (w, h) {
    this.imgW = Math.max(1, w || 1);
    this.imgH = Math.max(1, h || 1);
    this.resetView();
    return this;
  };

  /** Fit whole image in the view (zoom=1 relative to fit, pan=0). */
  ViewTransform.prototype.resetView = function () {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.recalc();
    return this;
  };

  /**
   * Set absolute scale (CSS px per image px), keeping `anchor`
   * (view coords, defaults to view centre) pinned to the same image
   * point.
   */
  ViewTransform.prototype.setScale = function (scale, anchor) {
    var next = clamp(Number(scale) || this.scale, this.minScale, this.maxScale);
    var ax = anchor ? anchor.x : this.viewW / 2;
    var ay = anchor ? anchor.y : this.viewH / 2;
    var img = this.screenToImage(ax, ay);
    this.zoom = next / this.fitScale;
    this.recalc();
    // Solve pan so that `img` still maps to (ax, ay).
    this.panX = ax - img.x * this.scale - (this.viewW - this.imgW * this.scale) / 2;
    this.panY = ay - img.y * this.scale - (this.viewH - this.imgH * this.scale) / 2;
    this.recalc();
    return this;
  };

  /** Multiply current scale by `factor`, anchored at a view point. */
  ViewTransform.prototype.zoomByFactor = function (factor, anchor) {
    return this.setScale(this.scale * factor, anchor);
  };

  /** Pan by a delta in CSS pixels. */
  ViewTransform.prototype.panBy = function (dx, dy) {
    this.panX += dx || 0;
    this.panY += dy || 0;
    this.recalc();
    return this;
  };

  /** Set absolute pan offsets (CSS px). */
  ViewTransform.prototype.setPan = function (x, y) {
    this.panX = x || 0;
    this.panY = y || 0;
    this.recalc();
    return this;
  };

  /** Image-native point -> canvas-CSS point. */
  ViewTransform.prototype.imageToScreen = function (x, y) {
    return { x: this.offsetX + x * this.scale, y: this.offsetY + y * this.scale };
  };

  /** Canvas-CSS point -> image-native point (may be outside [0,w]). */
  ViewTransform.prototype.screenToImage = function (sx, sy) {
    return { x: (sx - this.offsetX) / this.scale, y: (sy - this.offsetY) / this.scale };
  };

  /** Serialise the geometry for state snapshots / tests. */
  ViewTransform.prototype.toJSON = function () {
    return {
      viewW: this.viewW, viewH: this.viewH,
      imgW: this.imgW, imgH: this.imgH,
      fitScale: this.fitScale, scale: this.scale,
      zoom: this.zoom, panX: this.panX, panY: this.panY,
      offsetX: this.offsetX, offsetY: this.offsetY,
      padding: this.padding
    };
  };

  /**
   * DOM wrapper around the display <canvas>. Owns DPR backing-store
   * sizing; all drawing code works in CSS pixels after applyDpr().
   */
  function CanvasViewport(canvas, options) {
    if (!canvas || !canvas.getContext) throw new Error('CanvasViewport: a <canvas> element is required');
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    var rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { width: 1, height: 1 };
    this.cssW = rect.width || (canvas.clientWidth || 1);
    this.cssH = rect.height || (canvas.clientHeight || 1);
    this.view = new ViewTransform(this.cssW, this.cssH, 1, 1, options);
    this._ro = null;
    this.onResize = null;
  }

  /** Resize backing store to CSS size * dpr and update the transform. */
  CanvasViewport.prototype.resize = function (cssW, cssH) {
    var w = Math.max(1, Math.round(cssW || this.canvas.clientWidth || 1));
    var h = Math.max(1, Math.round(cssH || this.canvas.clientHeight || 1));
    this.cssW = w;
    this.cssH = h;
    this.dpr = Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || this.dpr || 1);
    var bw = Math.round(w * this.dpr), bh = Math.round(h * this.dpr);
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    this.view.setViewSize(w, h);
    if (typeof this.onResize === 'function') this.onResize(w, h);
    return this;
  };

  /** Set the 2D context transform so draw calls use CSS pixels. */
  CanvasViewport.prototype.applyDpr = function () {
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    return this.ctx;
  };

  /** Observe an element (usually the stage wrapper) for size changes. */
  CanvasViewport.prototype.observe = function (element) {
    var self = this;
    if (typeof ResizeObserver !== 'undefined' && element) {
      this._ro = new ResizeObserver(function () {
        var r = element.getBoundingClientRect();
        self.resize(r.width, r.height);
      });
      this._ro.observe(element);
    }
    return this;
  };

  CanvasViewport.prototype.disconnect = function () {
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
  };

  /** Convert a DOM client coordinate (e.clientX) to image coordinates. */
  CanvasViewport.prototype.clientToImage = function (clientX, clientY, rect) {
    var r = rect || this.canvas.getBoundingClientRect();
    return this.view.screenToImage(clientX - r.left, clientY - r.top);
  };

  /** Convert an image point to DOM client coordinates. */
  CanvasViewport.prototype.imageToClient = function (x, y, rect) {
    var r = rect || this.canvas.getBoundingClientRect();
    var s = this.view.imageToScreen(x, y);
    return { x: r.left + s.x, y: r.top + s.y };
  };

  return {
    VERSION: '1.0.0',
    clamp: clamp,
    ViewTransform: ViewTransform,
    CanvasViewport: CanvasViewport
  };
});

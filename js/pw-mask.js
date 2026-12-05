/*!
 * PhotoWeaver - pw-mask.js
 * ------------------------------------------------------------------
 * Region model + raster mask module. DOM-free and deterministic.
 *
 * Invariant: every point stored in a Region is expressed in
 * IMAGE-NATIVE pixel coordinates (origin top-left, y down). The mask
 * buffer is always (imageWidth * imageHeight) and is rebuilt from the
 * region list whenever regions are added / removed / undone / cleared.
 * Zooming, canvas resizing and brush-size changes never touch region
 * coordinates, so regions can never drift out of alignment.
 *
 * UMD: works as a browser global `PWMask` and as a CommonJS module
 * (required by the Node verification suite).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PWMask = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Palette used for per-region identity accents in the UI. */
  var REGION_COLORS = [
    '#ff4d6d', '#ffb703', '#4cc9f0', '#80ed99',
    '#c77dff', '#ff9f1c', '#2ec4b6', '#f72585'
  ];

  var regionSeq = 1;

  function nextRegionId() {
    return 'r' + (regionSeq++);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  /**
   * Create a zeroed mask descriptor.
   * @returns {{width:number,height:number,data:Uint8Array}}
   */
  function createMask(width, height) {
    var w = Math.max(1, Math.floor(width) || 1);
    var h = Math.max(1, Math.floor(height) || 1);
    return { width: w, height: h, data: new Uint8Array(w * h) };
  }

  /** Zero an existing mask buffer in place (releases no reference). */
  function clearMask(mask) {
    if (mask && mask.data) mask.data.fill(0);
    return mask;
  }

  /**
   * Normalise a point list into [{x,y}, ...].
   * Accepts [{x,y}], [[x,y]], or a flat [x0,y0,x1,y1,...] array.
   */
  function normalizePoints(points) {
    var out = [];
    if (!points) return out;
    if (typeof points.length !== 'number') return out;
    // Flat numeric array: [x, y, x, y, ...]
    if (points.length >= 2 && typeof points[0] === 'number') {
      for (var i = 0; i + 1 < points.length; i += 2) {
        out.push({ x: Number(points[i]), y: Number(points[i + 1]) });
      }
      return out;
    }
    for (var j = 0; j < points.length; j++) {
      var p = points[j];
      if (p == null) continue;
      if (typeof p === 'number') continue;
      if (Array.isArray(p)) {
        out.push({ x: Number(p[0]), y: Number(p[1]) });
      } else {
        out.push({ x: Number(p.x), y: Number(p.y) });
      }
    }
    return out;
  }

  /**
   * Paint one round-brush capsule (segment with round caps) into a
   * coverage mask. Coverage is anti-aliased: values 0..255, where
   * >=128 is treated as fully inside by the exporter. Painting uses
   * max() compositing so overlapping strokes union correctly.
   */
  function paintSegment(mask, width, height, x0, y0, x1, y1, radius, strength) {
    if (!mask || !mask.data) return;
    var w = width | 0, h = height | 0;
    var r = Math.max(0, Number(radius) || 0);
    if (r <= 0) return;
    var s = (strength == null ? 1 : clamp(Number(strength), 0, 1));
    var data = mask.data;

    var minX = Math.max(0, Math.floor(Math.min(x0, x1) - r - 1));
    var maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + r + 1));
    var minY = Math.max(0, Math.floor(Math.min(y0, y1) - r - 1));
    var maxY = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + r + 1));
    if (minX > maxX || minY > maxY) return;

    var dx = x1 - x0, dy = y1 - y0;
    var len2 = dx * dx + dy * dy;
    var invLen2 = len2 > 1e-12 ? 1 / len2 : 0;

    for (var y = minY; y <= maxY; y++) {
      var py = y + 0.5;
      var row = y * w;
      for (var x = minX; x <= maxX; x++) {
        var px = x + 0.5;
        var t = 0;
        if (invLen2 !== 0) {
          t = ((px - x0) * dx + (py - y0) * dy) * invLen2;
          if (t < 0) t = 0; else if (t > 1) t = 1;
        }
        var cx = x0 + t * dx;
        var cy = y0 + t * dy;
        var ddx = px - cx, ddy = py - cy;
        var dist = Math.sqrt(ddx * ddx + ddy * ddy);
        // ~1px anti-aliased band around the nominal radius.
        var cov = r + 0.5 - dist;
        if (cov <= 0) continue;
        if (cov > 1) cov = 1;
        var v = (cov * 255 * s) | 0;
        var idx = row + x;
        if (v > data[idx]) data[idx] = v;
      }
    }
  }

  /** Paint a complete brush stroke (polyline of image-native points). */
  function paintStroke(mask, width, height, points, radius, strength) {
    var pts = normalizePoints(points);
    if (pts.length === 0) return;
    var r = Number(radius) || 0;
    if (pts.length === 1) {
      paintSegment(mask, width, height, pts[0].x, pts[0].y, pts[0].x, pts[0].y, r, strength);
      return;
    }
    for (var i = 1; i < pts.length; i++) {
      paintSegment(mask, width, height,
        pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, r, strength);
    }
  }

  /**
   * Scanline-fill a closed polygon into the mask (used by polygon
   * regions and by tests that want a solid selection).
   */
  function paintPolygon(mask, width, height, points, value) {
    var pts = normalizePoints(points);
    if (pts.length < 3 || !mask || !mask.data) return;
    var w = width | 0, h = height | 0;
    var v = (value == null ? 255 : clamp(value, 0, 255) | 0);
    var minY = Math.max(0, Math.floor(Math.min.apply(null, pts.map(function (p) { return p.y; }))));
    var maxY = Math.min(h - 1, Math.ceil(Math.max.apply(null, pts.map(function (p) { return p.y; }))));
    for (var y = minY; y <= maxY; y++) {
      var py = y + 0.5;
      var xs = [];
      for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        var yi = pts[i].y, yj = pts[j].y;
        if ((yi <= py && yj > py) || (yj <= py && yi > py)) {
          var xCross = pts[i].x + (py - yi) * (pts[j].x - pts[i].x) / (yj - yi);
          xs.push(xCross);
        }
      }
      xs.sort(function (a, b) { return a - b; });
      for (var k = 0; k + 1 < xs.length; k += 2) {
        var x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
        var x1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
        for (var x = x0; x <= x1; x++) {
          var idx = y * w + x;
          if (v > mask.data[idx]) mask.data[idx] = v;
        }
      }
    }
  }

  /**
   * Create an independent erase region from a brush path.
   * @param points image-native points ({x,y} / [x,y] / flat)
   * @param radius brush radius in IMAGE pixels
   * @param opts {id?, color?}
   */
  function createRegion(points, radius, opts) {
    opts = opts || {};
    var pts = normalizePoints(points);
    var id = opts.id || nextRegionId();
    var color = opts.color || REGION_COLORS[(regionSeq - 1) % REGION_COLORS.length];
    return {
      id: String(id),
      color: color,
      kind: 'brush',
      strokes: [{ type: 'brush', points: pts, radius: Math.max(0, Number(radius) || 0) }]
    };
  }

  /** Create a solid polygon region (image-native coordinates). */
  function createPolygonRegion(points, opts) {
    opts = opts || {};
    var pts = normalizePoints(points);
    var id = opts.id || nextRegionId();
    var color = opts.color || REGION_COLORS[(regionSeq - 1) % REGION_COLORS.length];
    return {
      id: String(id),
      color: color,
      kind: 'polygon',
      strokes: [{ type: 'polygon', points: pts }]
    };
  }

  /** Deep-ish clone of a region (points are plain objects). */
  function cloneRegion(region) {
    if (!region) return region;
    return {
      id: region.id,
      color: region.color,
      kind: region.kind || 'brush',
      strokes: (region.strokes || []).map(function (st) {
        return {
          type: st.type || 'brush',
          radius: st.radius,
          points: (st.points || []).map(function (p) {
            return { x: p.x, y: p.y };
          })
        };
      })
    };
  }

  function cloneRegions(regions) {
    return (regions || []).map(cloneRegion);
  }

  /** Rasterise a single region into a fresh mask buffer. */
  function rasterizeRegion(region, width, height) {
    var mask = createMask(width, height);
    if (!region) return mask;
    var strokes = region.strokes || [];
    for (var i = 0; i < strokes.length; i++) {
      var st = strokes[i];
      if ((st.type || 'brush') === 'polygon') {
        paintPolygon(mask, width, height, st.points);
      } else {
        paintStroke(mask, width, height, st.points, st.radius);
      }
    }
    return mask;
  }

  /**
   * Rasterise ALL regions into one union mask (max coverage).
   * This is the single source of truth for the displayed overlay
   * and for export; the app rebuilds it after every structural change.
   */
  function rasterizeRegions(regions, width, height) {
    var mask = createMask(width, height);
    var list = regions || [];
    for (var r = 0; r < list.length; r++) {
      var rm = rasterizeRegion(list[r], width, height);
      var a = mask.data, b = rm.data;
      for (var i = 0; i < a.length; i++) {
        if (b[i] > a[i]) a[i] = b[i];
      }
    }
    return mask;
  }

  /** Count pixels above the binary threshold plus bounding box. */
  function maskStats(mask, threshold) {
    if (!mask || !mask.data) {
      return { masked: 0, total: 0, coverage: 0, bbox: null };
    }
    var th = threshold == null ? 127 : threshold;
    var data = mask.data;
    var w = mask.width, h = mask.height;
    var masked = 0, coverageSum = 0;
    var minX = w, minY = h, maxX = -1, maxY = -1;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var v = data[y * w + x];
        coverageSum += v;
        if (v > th) {
          masked++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return {
      masked: masked,
      total: w * h,
      coverage: coverageSum / (255 * w * h),
      bbox: maxX < 0 ? null : { x0: minX, y0: minY, x1: maxX, y1: maxY }
    };
  }

  /** Binary (0/255) version of a coverage mask, for export consumers. */
  function binaryMask(mask, threshold) {
    var th = threshold == null ? 127 : threshold;
    var out = new Uint8Array(mask.data.length);
    for (var i = 0; i < mask.data.length; i++) out[i] = mask.data[i] > th ? 255 : 0;
    return out;
  }

  return {
    VERSION: '1.0.0',
    REGION_COLORS: REGION_COLORS,
    createMask: createMask,
    clearMask: clearMask,
    normalizePoints: normalizePoints,
    paintSegment: paintSegment,
    paintStroke: paintStroke,
    paintPolygon: paintPolygon,
    createRegion: createRegion,
    createPolygonRegion: createPolygonRegion,
    cloneRegion: cloneRegion,
    cloneRegions: cloneRegions,
    rasterizeRegion: rasterizeRegion,
    rasterizeRegions: rasterizeRegions,
    maskStats: maskStats,
    binaryMask: binaryMask,
    nextRegionId: nextRegionId
  };
});

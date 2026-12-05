/*!
 * PhotoWeaver - pw-export.js
 * ------------------------------------------------------------------
 * Export synthesis module.
 *
 * Contract:
 *   - Output is always exactly sourceWidth x sourceHeight. The image
 *     is NEVER downsampled; untouched pixels are copied byte-for-byte.
 *   - Masked ("erased") pixels are filled with a simple context fill:
 *     a multi-source BFS propagates the nearest surrounding original
 *     colour into the hole, followed by a small adaptive number of
 *     neighbour-averaging diffusion passes to remove hard Voronoi
 *     seams. The algorithm is deterministic (no randomness).
 *
 * The pixel core (`contextFillRGBA` / `composite`) is DOM-free and is
 * exercised directly by the Node verification suite. Canvas/Blob
 * helpers are thin browser wrappers.
 *
 * UMD: browser global `PWExport` / CommonJS module.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PWExport = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function clamp255(v) {
    return v < 0 ? 0 : (v > 255 ? 255 : v | 0);
  }

  /**
   * Fill masked pixels of an RGBA source with surrounding context.
   *
   * @param {Uint8Array|Uint8ClampedArray} srcRGBA length W*H*4
   * @param {Uint8Array} mask length W*H, values 0..255 (>=threshold = hole)
   * @param {number} width
   * @param {number} height
   * @param {object} [opts]
   *   threshold  mask threshold (default 127)
   *   smooth     diffusion passes cap (default adaptive, max 48)
   *   method     'context' (BFS+diffuse, default) | 'nearest' (BFS only)
   * @returns {Uint8ClampedArray} new RGBA buffer, same dimensions
   */
  function contextFillRGBA(srcRGBA, mask, width, height, opts) {
    opts = opts || {};
    var W = width | 0, H = height | 0;
    var n = W * H;
    if (!srcRGBA || srcRGBA.length < n * 4) {
      throw new Error('PWExport.contextFillRGBA: source RGBA buffer too small');
    }
    var threshold = opts.threshold == null ? 127 : opts.threshold;

    // Work on a fresh buffer so the caller's source is never mutated.
    var out = new Uint8ClampedArray(n * 4);
    out.set(srcRGBA.subarray ? srcRGBA.subarray(0, n * 4) : srcRGBA.slice(0, n * 4));

    var hole = new Uint8Array(n);
    var holeCount = 0;
    for (var i = 0; i < n; i++) {
      if (mask && mask[i] > threshold) { hole[i] = 1; holeCount++; }
    }
    if (holeCount === 0) return out; // nothing to erase: exact copy

    // ---- Pass 1: multi-source BFS, carry nearest outside colour ----
    // dist[] doubles as "visited"; queue is a flat Int32 ring-ish array.
    var dist = new Int32Array(n);
    for (var d = 0; d < n; d++) dist[d] = -1;
    var queue = new Int32Array(n);
    var qHead = 0, qTail = 0;
    for (var s = 0; s < n; s++) {
      if (!hole[s]) { dist[s] = 0; queue[qTail++] = s; }
    }

    var maxDist = 0;
    while (qHead < qTail) {
      var p = queue[qHead++];
      var px = p % W;
      var py = (p - px) / W;
      var pd = dist[p];
      // 4 neighbours with border checks
      if (px > 0) {
        var ql = p - 1;
        if (hole[ql] && dist[ql] === -1) {
          dist[ql] = pd + 1; if (pd + 1 > maxDist) maxDist = pd + 1;
          out[ql * 4] = out[p * 4]; out[ql * 4 + 1] = out[p * 4 + 1];
          out[ql * 4 + 2] = out[p * 4 + 2]; out[ql * 4 + 3] = 255;
          queue[qTail++] = ql;
        }
      }
      if (px < W - 1) {
        var qr = p + 1;
        if (hole[qr] && dist[qr] === -1) {
          dist[qr] = pd + 1; if (pd + 1 > maxDist) maxDist = pd + 1;
          out[qr * 4] = out[p * 4]; out[qr * 4 + 1] = out[p * 4 + 1];
          out[qr * 4 + 2] = out[p * 4 + 2]; out[qr * 4 + 3] = 255;
          queue[qTail++] = qr;
        }
      }
      if (py > 0) {
        var qu = p - W;
        if (hole[qu] && dist[qu] === -1) {
          dist[qu] = pd + 1; if (pd + 1 > maxDist) maxDist = pd + 1;
          out[qu * 4] = out[p * 4]; out[qu * 4 + 1] = out[p * 4 + 1];
          out[qu * 4 + 2] = out[p * 4 + 2]; out[qu * 4 + 3] = 255;
          queue[qTail++] = qu;
        }
      }
      if (py < H - 1) {
        var qd = p + W;
        if (hole[qd] && dist[qd] === -1) {
          dist[qd] = pd + 1; if (pd + 1 > maxDist) maxDist = pd + 1;
          out[qd * 4] = out[p * 4]; out[qd * 4 + 1] = out[p * 4 + 1];
          out[qd * 4 + 2] = out[p * 4 + 2]; out[qd * 4 + 3] = 255;
          queue[qTail++] = qd;
        }
      }
    }

    if (opts.method === 'nearest') return out;

    // ---- Pass 2: adaptive Jacobi diffusion inside the hole ----
    // Boundary (non-hole) pixels stay pinned to the original image.
    var passes = opts.smooth == null
      ? Math.max(4, Math.min(48, Math.round(maxDist * 0.9)))
      : Math.max(0, opts.smooth | 0);
    if (passes === 0) return out;

    var cur = out;
    var nxt = new Uint8ClampedArray(n * 4);
    for (var pass = 0; pass < passes; pass++) {
      nxt.set(cur); // start from current (non-hole pixels copied verbatim)
      for (var y = 0; y < H; y++) {
        for (var x = 0; x < W; x++) {
          var idx = y * W + x;
          if (!hole[idx]) continue;
          // 4-neighbour average (edge pixels use available neighbours).
          var rSum = 0, gSum = 0, bSum = 0, cnt = 0;
          if (x > 0) { var l = (idx - 1) * 4; rSum += cur[l]; gSum += cur[l + 1]; bSum += cur[l + 2]; cnt++; }
          if (x < W - 1) { var rr = (idx + 1) * 4; rSum += cur[rr]; gSum += cur[rr + 1]; bSum += cur[rr + 2]; cnt++; }
          if (y > 0) { var u = (idx - W) * 4; rSum += cur[u]; gSum += cur[u + 1]; bSum += cur[u + 2]; cnt++; }
          if (y < H - 1) { var d = (idx + W) * 4; rSum += cur[d]; gSum += cur[d + 1]; bSum += cur[d + 2]; cnt++; }
          var o = idx * 4;
          nxt[o] = clamp255(rSum / cnt);
          nxt[o + 1] = clamp255(gSum / cnt);
          nxt[o + 2] = clamp255(bSum / cnt);
          nxt[o + 3] = 255;
        }
      }
      var tmp = cur; cur = nxt; nxt = tmp;
    }
    return cur;
  }

  /**
   * Composite into an ImageData-like result {width,height,data}.
   * Convenience for tests / non-DOM runtimes.
   */
  function composite(sourceImageData, mask, opts) {
    var W = sourceImageData.width, H = sourceImageData.height;
    var data = contextFillRGBA(sourceImageData.data, mask, W, H, opts);
    return { width: W, height: H, data: data };
  }

  /**
   * Browser: build an export <canvas> at FULL native resolution with
   * the composite result. Never scales the source.
   * @param source Canvas|ImageData|{width,height,data}
   * @param mask Uint8Array
   * @param opts fill options + {flattenWhite?:boolean} for JPEG
   */
  function renderExportCanvas(source, mask, opts) {
    opts = opts || {};
    var W, H, srcData;
    if (source && source.data && source.width) {
      W = source.width; H = source.height; srcData = source.data;
    } else if (typeof document !== 'undefined' && source && source.getContext) {
      W = source.width; H = source.height;
      srcData = source.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    } else {
      throw new Error('PWExport.renderExportCanvas: unsupported source');
    }
    var filled = contextFillRGBA(srcData, mask, W, H, opts);
    if (opts.flattenWhite) {
      // Flatten alpha onto white (JPEG has no alpha).
      for (var i = 0; i < filled.length; i += 4) {
        var a = filled[i + 3] / 255;
        if (a < 1) {
          filled[i] = clamp255(filled[i] * a + 255 * (1 - a));
          filled[i + 1] = clamp255(filled[i + 1] * a + 255 * (1 - a));
          filled[i + 2] = clamp255(filled[i + 2] * a + 255 * (1 - a));
          filled[i + 3] = 255;
        }
      }
    }
    if (typeof document === 'undefined') {
      return { width: W, height: H, data: filled };
    }
    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');
    // Prefer the native ImageData constructor; fall back to a plain
    // object assignment for exotic environments.
    var imageData;
    if (typeof ImageData !== 'undefined') {
      imageData = new ImageData(filled, W, H);
    } else {
      imageData = { width: W, height: H, data: filled };
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
  }

  /** Canvas -> Blob promise. */
  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      if (!canvas || !canvas.toBlob) {
        reject(new Error('canvas.toBlob unavailable'));
        return;
      }
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error('canvas.toBlob returned null'));
      }, type || 'image/png', quality);
    });
  }

  /** Blob -> data URL promise. */
  function blobToDataURL(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error || new Error('FileReader failed')); };
      fr.readAsDataURL(blob);
    });
  }

  /** Trigger a browser download for a blob. */
  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename || 'photoweaver-export.png';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 2000);
  }

  /** FNV-1a hash of an RGBA buffer (test/diagnostic helper). */
  function hashRGBA(data) {
    var h = 0x811c9dc5;
    for (var i = 0; i < data.length; i++) {
      h ^= data[i];
      h = Math.imul(h, 0x01000193);
    }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }

  return {
    VERSION: '1.0.0',
    contextFillRGBA: contextFillRGBA,
    composite: composite,
    renderExportCanvas: renderExportCanvas,
    canvasToBlob: canvasToBlob,
    blobToDataURL: blobToDataURL,
    downloadBlob: downloadBlob,
    hashRGBA: hashRGBA
  };
});

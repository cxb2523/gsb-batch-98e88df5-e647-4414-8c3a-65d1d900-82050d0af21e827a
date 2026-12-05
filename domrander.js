(function (global) {
    "use strict";

    class DOMRander {
        // Decoded images keyed by absolute URL. Entries survive across
        // renders while the URL is still referenced by the rendered tree.
        static #imageCache = new Map();

        // Transforms are temporarily disabled while measuring so their
        // matrices are applied exactly once during painting. That makes
        // the measure/paint phase exclusive between concurrent renders.
        static #renderLock = Promise.resolve();

        static #withRenderLock(task) {
            const previous = this.#renderLock;

            let release;

            this.#renderLock = new Promise(resolve => {
                release = resolve;
            });

            return previous
                .catch(() => {})
                .then(async () => {
                    try {
                        return await task();
                    } finally {
                        release();
                    }
                });
        }

        static async toCanvas(element, options = {}) {
            if (!(element instanceof Element)) {
                throw new TypeError("DOMRander: element must be a DOM Element");
            }

            await this.#waitForFonts();

            const scale = Number(options.scale) > 0 ? Number(options.scale) : 1;
            const backgroundColor =
                options.backgroundColor === undefined
                    ? null
                    : options.backgroundColor;

            // Decode every image in the subtree before drawing anything.
            // Failures are represented as missing entries, so a broken or
            // cross-origin image is skipped instead of aborting the render.
            const images = await this.#prepareImages(element);

            // Measure every element in its layout space: transforms are
            // temporarily disabled, then each element's matrix is applied
            // once while drawing. This keeps images, text and nested
            // transforms from being transformed twice by the canvas.
            return this.#withRenderLock(async () => {
                // The post-transform box of the root, captured before
                // transforms are disabled so a transformed root still fits
                // its output. Measuring inside the lock avoids observing
                // another render's temporary transform suppression.
                const visualRect =
                    element.getBoundingClientRect();

                const transforms = this.#disableTransforms(element);

                try {
                    const rect = element.getBoundingClientRect();

                    const fit = this.#fitRootBox(
                        rect,
                        visualRect,
                        this.#findTransform(
                            { transforms },
                            element
                        ) !== null
                    );

                    const width = fit.width;
                    const height = fit.height;

                    const offsetX = fit.offsetX;
                    const offsetY = fit.offsetY;

                    const canvas = document.createElement("canvas");

                    canvas.width = Math.ceil(width * scale);
                    canvas.height = Math.ceil(height * scale);

                    canvas.style.width = `${width}px`;
                    canvas.style.height = `${height}px`;

                    const ctx = canvas.getContext("2d", {
                        alpha: true
                    });

                    ctx.scale(scale, scale);

                    if (backgroundColor !== null) {
                        ctx.fillStyle = backgroundColor;
                        ctx.fillRect(0, 0, width, height);
                    }

                    await this.#renderNode(
                        element,
                        ctx,
                        offsetX,
                        offsetY,
                        {
                            root: element,
                            images,
                            transforms
                        }
                    );

                    return canvas;
                } finally {
                    this.#restoreTransforms(transforms);
                }
            });
        }

        static #fitRootBox(rect, visualRect, transformed) {
            const width = Math.max(1, rect.width);
            const height = Math.max(1, rect.height);

            if (!transformed || !visualRect) {
                return {
                    width: Math.max(1, Math.ceil(width)),
                    height: Math.max(1, Math.ceil(height)),
                    offsetX: rect.left,
                    offsetY: rect.top
                };
            }

            // Union of the layout box and the transformed box, expressed
            // relative to the layout origin.
            const left = Math.min(
                0,
                visualRect.left - rect.left
            );

            const top = Math.min(
                0,
                visualRect.top - rect.top
            );

            const right = Math.max(
                width,
                visualRect.right - rect.left
            );

            const bottom = Math.max(
                height,
                visualRect.bottom - rect.top
            );

            return {
                width: Math.max(1, Math.ceil(right - left)),
                height: Math.max(1, Math.ceil(bottom - top)),
                offsetX: rect.left + left,
                offsetY: rect.top + top
            };
        }

        static #disableTransforms(root) {
            const entries = [];
            const byElement = new Map();

            const candidates = [
                root,
                ...root.querySelectorAll("*")
            ];

            for (const element of candidates) {
                if (element.nodeType !== Node.ELEMENT_NODE) {
                    continue;
                }

                const style = getComputedStyle(element);

                if (
                    !style.transform ||
                    style.transform === "none"
                ) {
                    continue;
                }

                const entry = {
                    element,
                    value: element.style.getPropertyValue(
                        "transform"
                    ),
                    priority: element.style.getPropertyPriority(
                        "transform"
                    ),
                    matrix: style.transform,
                    origin: style.transformOrigin
                };

                entries.push(entry);
                byElement.set(element, entry);

                element.style.setProperty(
                    "transform",
                    "none",
                    "important"
                );
            }

            if (entries.length) {
                // Force a layout so subsequent getBoundingClientRect()
                // reads use the untransformed boxes.
                void root.offsetWidth;
            }

            return {
                entries,
                byElement
            };
        }

        static #restoreTransforms(transforms) {
            if (!transforms) {
                return;
            }

            for (const entry of transforms.entries) {
                if (entry.value) {
                    entry.element.style.setProperty(
                        "transform",
                        entry.value,
                        entry.priority
                    );
                } else {
                    entry.element.style.removeProperty(
                        "transform"
                    );
                }
            }
        }

        static async toDataURL(element, options = {}) {
            const canvas = await this.toCanvas(
                element,
                options
            );

            return canvas.toDataURL(
                options.type || "image/png",
                options.quality ?? 1
            );
        }

        static async toBlob(element, options = {}) {
            const canvas = await this.toCanvas(
                element,
                options
            );

            return new Promise((resolve, reject) => {
                canvas.toBlob(
                    blob => {
                        if (blob) {
                            resolve(blob);
                        } else {
                            reject(
                                new Error(
                                    "DOMRander: failed to create Blob"
                                )
                            );
                        }
                    },
                    options.type || "image/png",
                    options.quality ?? 1
                );
            });
        }

        static async #waitForFonts() {
            if (document.fonts?.ready) {
                try {
                    await document.fonts.ready;
                } catch (_) {}
            }
        }

        static #renderImage(
            ctx,
            element,
            rect,
            style,
            offsetX,
            offsetY,
            state
        ) {
            const key = this.#getImageKey(element);

            if (!key || !state.images) {
                return;
            }

            const entry = state.images.get(key);

            // Undecodable or cross-origin images are skipped; the rest of
            // the tree keeps rendering.
            if (
                !entry ||
                entry.status !== "ready" ||
                !entry.image ||
                entry.width <= 0 ||
                entry.height <= 0
            ) {
                return;
            }

            const x = rect.left - offsetX;
            const y = rect.top - offsetY;
            const width = rect.width;
            const height = rect.height;

            if (width <= 0 || height <= 0) {
                return;
            }

            // The bitmap occupies the content box, inside border and
            // padding, while the clip path follows the border box.
            const borderLeft =
                parseFloat(style.borderLeftWidth) || 0;
            const borderTop =
                parseFloat(style.borderTopWidth) || 0;
            const paddingLeft =
                parseFloat(style.paddingLeft) || 0;
            const paddingTop =
                parseFloat(style.paddingTop) || 0;
            const paddingRight =
                parseFloat(style.paddingRight) || 0;
            const paddingBottom =
                parseFloat(style.paddingBottom) || 0;
            const borderRight =
                parseFloat(style.borderRightWidth) || 0;
            const borderBottom =
                parseFloat(style.borderBottomWidth) || 0;

            const contentX =
                x + borderLeft + paddingLeft;
            const contentY =
                y + borderTop + paddingTop;
            const contentWidth = Math.max(
                0,
                width -
                    borderLeft -
                    borderRight -
                    paddingLeft -
                    paddingRight
            );
            const contentHeight = Math.max(
                0,
                height -
                    borderTop -
                    borderBottom -
                    paddingTop -
                    paddingBottom
            );

            if (contentWidth <= 0 || contentHeight <= 0) {
                return;
            }

            const fit = style.objectFit || "fill";

            const destination = this.#getObjectFitRect(
                entry.width,
                entry.height,
                contentWidth,
                contentHeight,
                fit,
                this.#parseObjectPosition(
                    style.objectPosition
                )
            );

            ctx.save();

            // Clip to the rounded border box, then to the content box, so
            // the bitmap never spills into padding or outside the border
            // radius.
            this.#roundedPath(
                ctx,
                x,
                y,
                width,
                height,
                this.#getRadii(style, rect.width, rect.height)
            );

            ctx.clip();

            ctx.beginPath();
            ctx.rect(
                contentX,
                contentY,
                contentWidth,
                contentHeight
            );
            ctx.clip();

            const imageSmoothing =
                style.imageRendering === "pixelated"
                    ? false
                    : true;

            ctx.imageSmoothingEnabled = imageSmoothing;

            ctx.drawImage(
                entry.image,
                contentX + destination.dx,
                contentY + destination.dy,
                destination.dw,
                destination.dh
            );

            ctx.restore();
        }

        static #getObjectFitRect(
            naturalWidth,
            naturalHeight,
            boxWidth,
            boxHeight,
            fit,
            position
        ) {
            const containScale = Math.min(
                boxWidth / naturalWidth,
                boxHeight / naturalHeight
            );

            const coverScale = Math.max(
                boxWidth / naturalWidth,
                boxHeight / naturalHeight
            );

            if (fit === "scale-down") {
                // CSS: whichever of none/contain results in a smaller
                // concrete object size.
                const useNatural =
                    naturalWidth <= boxWidth &&
                    naturalHeight <= boxHeight;

                return useNatural
                    ? this.#getObjectFitRect(
                        naturalWidth,
                        naturalHeight,
                        boxWidth,
                        boxHeight,
                        "none",
                        position
                    )
                    : this.#getObjectFitRect(
                        naturalWidth,
                        naturalHeight,
                        boxWidth,
                        boxHeight,
                        "contain",
                        position
                    );
            }

            if (fit === "none") {
                return {
                    // Natural size, positioned inside the box and clipped
                    // by the rounded box path.
                    dx: this.#resolveOffset(
                        position.x,
                        boxWidth,
                        naturalWidth
                    ),
                    dy: this.#resolveOffset(
                        position.y,
                        boxHeight,
                        naturalHeight
                    ),
                    dw: naturalWidth,
                    dh: naturalHeight
                };
            }

            if (fit === "contain" || fit === "cover") {
                const scale =
                    fit === "contain"
                        ? containScale
                        : coverScale;

                const scaledWidth = naturalWidth * scale;
                const scaledHeight = naturalHeight * scale;

                return {
                    dx: this.#resolveOffset(
                        position.x,
                        boxWidth,
                        scaledWidth
                    ),
                    dy: this.#resolveOffset(
                        position.y,
                        boxHeight,
                        scaledHeight
                    ),
                    dw: scaledWidth,
                    dh: scaledHeight
                };
            }

            // fill (and any unknown value): stretch to the box.
            return {
                dx: 0,
                dy: 0,
                dw: boxWidth,
                dh: boxHeight
            };
        }

        static #resolveOffset(position, boxSize, objectSize) {
            // object-position percentage/keyword: distribute the free
            // space. Pixel offsets are absolute from the box edge.
            if (position.px !== undefined) {
                return position.px;
            }

            return (boxSize - objectSize) * position.fraction;
        }

        static #parseObjectPosition(
            value
        ) {
            const parts = String(value || "50% 50%")
                .trim()
                .split(/\s+/)
                .filter(Boolean);

            const parseAxis = (token, axis) => {
                const lower =
                    String(token || "").toLowerCase();

                const keywords =
                    axis === "x"
                        ? { left: 0, right: 1, center: 0.5 }
                        : { top: 0, bottom: 1, center: 0.5 };

                if (lower in keywords) {
                    return { fraction: keywords[lower] };
                }

                if (token && token.endsWith("%")) {
                    return {
                        fraction: parseFloat(token) / 100
                    };
                }

                if (token && token.endsWith("px")) {
                    return { px: parseFloat(token) };
                }

                const number = parseFloat(token);

                return Number.isNaN(number)
                    ? { fraction: 0.5 }
                    : { fraction: number };
            };

            let xToken = parts[0];
            let yToken = parts[1];

            if (yToken === undefined) {
                // A single vertical keyword ("top"/"bottom") centres
                // horizontally and anchors on that edge vertically.
                const single = String(
                    xToken || ""
                ).toLowerCase();

                if (single === "top" || single === "bottom") {
                    yToken = xToken;
                    xToken = "center";
                } else {
                    yToken = "center";
                }
            }

            return {
                x: parseAxis(xToken, "x"),
                y: parseAxis(yToken, "y")
            };
        }

        static async #prepareImages(root) {
            const images = new Map();
            const keys = new Set();
            const elements = [];

            const collect = element => {
                if (element.localName !== "img") {
                    return;
                }

                const style = getComputedStyle(element);

                if (
                    style.display === "none" ||
                    style.visibility === "hidden" ||
                    parseFloat(style.opacity) === 0
                ) {
                    return;
                }

                const rect = element.getBoundingClientRect();

                if (rect.width <= 0 || rect.height <= 0) {
                    return;
                }

                elements.push(element);
            };

            if (root.nodeType === Node.ELEMENT_NODE) {
                collect(root);

                for (const image of root.querySelectorAll("img")) {
                    collect(image);
                }
            }

            await Promise.all(
                elements.map(async element => {
                    // Let the live <img> settle first so the layout used
                    // for measurements matches the visible preview.
                    const key =
                        await this.#settleImageElement(element);

                    if (!key) {
                        return;
                    }

                    keys.add(key);

                    // Prefer snapshotting the live element: its pixels are
                    // already decoded, so no second request is made.
                    // createImageBitmap throws for a tainted source, in
                    // which case we fall back to a CORS-clean decode.
                    if (this.#canDrawLiveImage(element)) {
                        const entry =
                            await this.#getLiveImageEntry(
                                element,
                                key
                            );

                        if (entry) {
                            images.set(key, entry);

                            return;
                        }
                    }

                    const entry =
                        await this.#getDecodedImage(key);

                    if (entry) {
                        images.set(key, entry);
                    }
                })
            );

            this.#pruneImageCache(keys);

            return images;
        }

        static async #settleImageElement(element) {
            let key = this.#getImageKey(element);

            if (!key) {
                return null;
            }

            await this.#waitForImageElement(element);

            // Only ask for a decode once the element has a decoded
            // candidate; decoding an image that will never load (lazy
            // offscreen, missing src) can block indefinitely.
            if (
                element.complete &&
                element.naturalWidth > 0
            ) {
                try {
                    if (element.decode) {
                        await element.decode();
                    }
                } catch (_) {
                    // A broken image stays broken; the decode copy will
                    // decide whether it can be drawn.
                }
            }

            // src may have changed while waiting; the settled element
            // wins so a stale URL is never drawn.
            const settled = this.#getImageKey(element);

            if (settled && settled !== key) {
                await this.#waitForImageElement(element);

                key = settled;
            }

            return key;
        }

        static #waitForImageElement(element) {
            if (element.complete) {
                return Promise.resolve();
            }

            // Lazy images outside the viewport may never start loading;
            // do not block the render on them.
            if (element.loading === "lazy") {
                return Promise.resolve();
            }

            return new Promise(resolve => {
                const done = () => {
                    element.removeEventListener("load", done);
                    element.removeEventListener("error", done);
                    resolve();
                };

                element.addEventListener("load", done);
                element.addEventListener("error", done);
            });
        }

        static #getImageKey(element) {
            const attr = element.getAttribute("src");
            const srcset = element.getAttribute("srcset");

            // With srcset the browser may pick a different candidate than
            // the src attribute, so key off the actually selected URL.
            // currentSrc is read after the element settles, which keeps it
            // in sync with the chosen candidate.
            if (
                srcset &&
                srcset.trim() &&
                element.currentSrc
            ) {
                return element.currentSrc;
            }

            // Prefer the actual src attribute so that changing it always
            // produces a different cache key. currentSrc can lag behind
            // a freshly assigned src while the new source is loading.
            if (attr && attr.trim()) {
                return element.src;
            }

            return element.currentSrc || null;
        }

        static #canDrawLiveImage(element) {
            return (
                element.naturalWidth > 0 &&
                element.naturalHeight > 0 &&
                element.complete
            );
        }

        static async #getLiveImageEntry(element, key) {
            const cached = this.#imageCache.get(key);

            if (cached && cached.status === "ready") {
                return cached;
            }

            const entry = {
                status: "loading",
                image: null,
                width: 0,
                height: 0,
                promise: null
            };

            entry.promise = (async () => {
                try {
                    const bitmap =
                        await this.#snapshotImage(element);

                    entry.image = bitmap;
                    entry.width = bitmap.width;
                    entry.height = bitmap.height;
                    entry.status = "ready";

                    return entry;
                } catch (_) {
                    // Snapshotting can fail (e.g. a tainted source). Drop
                    // the entry and fall back to a CORS-clean decode.
                    if (this.#imageCache.get(key) === entry) {
                        this.#imageCache.delete(key);
                    }

                    return null;
                }
            })();

            this.#imageCache.set(key, entry);

            return entry.promise;
        }

        static async #snapshotImage(element) {
            if (
                typeof createImageBitmap !== "function"
            ) {
                throw new Error("DOMRander: createImageBitmap unavailable");
            }

            // ImageBitmap is cheaper to draw repeatedly than an <img>
            // and captures the current frame of this element.
            const bitmap = await createImageBitmap(element);

            if (!bitmap || !bitmap.width || !bitmap.height) {
                if (bitmap && bitmap.close) {
                    bitmap.close();
                }

                throw new Error("DOMRander: empty snapshot");
            }

            // createImageBitmap can succeed for a tainted source, but
            // drawing it would poison the output canvas. Probe a 1×1
            // copy once; a readback failure means the bitmap is unsafe.
            const probe = document.createElement("canvas");

            probe.width = 1;
            probe.height = 1;

            const probeCtx = probe.getContext("2d");

            try {
                probeCtx.drawImage(bitmap, 0, 0, 1, 1);

                // The readback itself is the test: it throws for a
                // tainted source and succeeds otherwise.
                probeCtx.getImageData(0, 0, 1, 1);
            } catch (_) {
                if (bitmap.close) {
                    bitmap.close();
                }

                throw new Error("DOMRander: tainted snapshot");
            }

            return bitmap;
        }

        static async #getDecodedImage(key) {
            const cached = this.#imageCache.get(key);

            if (cached) {
                return cached.promise;
            }

            const entry = {
                status: "loading",
                image: null,
                width: 0,
                height: 0,
                promise: null
            };

            entry.promise = this.#loadImage(key)
                .then(image => {
                    entry.status = "ready";
                    entry.image = image;
                    entry.width = image.naturalWidth;
                    entry.height = image.naturalHeight;

                    return entry;
                })
                .catch(() => {
                    // Remove failed entries so a later render can retry
                    // once the resource becomes available again.
                    if (this.#imageCache.get(key) === entry) {
                        this.#imageCache.delete(key);
                    }

                    return null;
                });

            this.#imageCache.set(key, entry);

            return entry.promise;
        }

        static #loadImage(key) {
            return new Promise((resolve, reject) => {
                const image = new Image();

                // Only cross-origin HTTP(S) sources need a CORS request.
                // data:, blob: and same-origin URLs are already readable
                // without one.
                if (this.#requiresCors(key)) {
                    // Request a CORS-clean decode so the exported canvas
                    // stays untainted. Sources without CORS headers fail
                    // here and are skipped instead of poisoning the output.
                    image.crossOrigin = "anonymous";
                }

                image.decoding = "async";

                image.onload = async () => {
                    try {
                        if (image.decode) {
                            await image.decode();
                        }
                    } catch (_) {
                        // onload already guarantees a usable bitmap.
                    }

                    resolve(image);
                };

                image.onerror = () => {
                    reject(
                        new Error(
                            `DOMRander: failed to load image ${key}`
                        )
                    );
                };

                image.src = key;
            });
        }

        static #requiresCors(key) {
            try {
                const url = new URL(
                    key,
                    document.baseURI
                );

                if (
                    url.protocol === "data:" ||
                    url.protocol === "blob:"
                ) {
                    return false;
                }

                if (
                    url.protocol === "http:" ||
                    url.protocol === "https:"
                ) {
                    // Same-origin HTTP images are readable without a CORS
                    // request; everything else must opt in so the output
                    // canvas stays exportable.
                    return url.origin !== location.origin;
                }

                if (url.protocol === "file:") {
                    // Browsers give every file: resource an opaque origin,
                    // so a local <img> can still taint the output canvas.
                    // Require a CORS-clean decode; images that cannot be
                    // read safely are skipped instead of poisoning export.
                    return true;
                }

                // chrome-extension:, custom schemes: we cannot prove the
                // bitmap is readable, so require CORS and skip the image
                // if it fails rather than tainting the output.
                return true;
            } catch (_) {
                return true;
            }
        }

        static #pruneImageCache(liveKeys) {
            // The cache is only ever consulted for keys collected from
            // an image element's current src, so an entry is stale when
            // no live <img> anywhere in the document still references it.
            // This drops both removed elements and replaced src values.
            const referenced = new Set(liveKeys);

            if (
                typeof document !== "undefined" &&
                document.querySelectorAll
            ) {
                for (const image of document.querySelectorAll("img")) {
                    const key = this.#getImageKey(image);

                    if (key) {
                        referenced.add(key);
                    }
                }
            }

            for (const [key, entry] of this.#imageCache) {
                // Pictures currently being decoded by another render must
                // stay so concurrent renders can share the download.
                if (entry.status === "loading") {
                    continue;
                }

                if (!referenced.has(key)) {
                    this.#imageCache.delete(key);
                }
            }
        }

        static async #renderNode(
            node,
            ctx,
            offsetX,
            offsetY,
            state
        ) {
            if (node.nodeType === Node.TEXT_NODE) {
                this.#renderText(
                    node,
                    ctx,
                    offsetX,
                    offsetY,
                    state
                );
                return;
            }

            if (node.nodeType !== Node.ELEMENT_NODE) {
                return;
            }

            const element = node;

            const style = getComputedStyle(element);

            if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                parseFloat(style.opacity) === 0
            ) {
                return;
            }

            const rect = element.getBoundingClientRect();

            if (
                rect.width <= 0 &&
                rect.height <= 0
            ) {
                return;
            }

            ctx.save();

            const opacity =
                parseFloat(style.opacity);

            if (!Number.isNaN(opacity)) {
                ctx.globalAlpha *= opacity;
            }

            // Transforms were disabled before measurement, so rect is
            // the pre-transform layout box. Apply the saved matrix once.
            const transform =
                this.#findTransform(state, element);

            if (transform) {
                this.#applyTransform(
                    ctx,
                    transform,
                    rect,
                    offsetX,
                    offsetY
                );
            }

            this.#renderBoxShadow(
                ctx,
                element,
                rect,
                style,
                offsetX,
                offsetY
            );

            this.#renderBackground(
                ctx,
                element,
                rect,
                style,
                offsetX,
                offsetY
            );

            this.#renderBorders(
                ctx,
                rect,
                style,
                offsetX,
                offsetY
            );

            if (element.localName === "img") {
                this.#renderImage(
                    ctx,
                    element,
                    rect,
                    style,
                    offsetX,
                    offsetY,
                    state
                );
            }

            const overflowHidden =
                style.overflow === "hidden" ||
                style.overflowX === "hidden" ||
                style.overflowY === "hidden";

            if (overflowHidden) {
                ctx.save();

                this.#roundedPath(
                    ctx,
                    rect.left - offsetX,
                    rect.top - offsetY,
                    rect.width,
                    rect.height,
                    this.#getRadii(style, rect.width, rect.height)
                );

                ctx.clip();
            }

            for (const child of element.childNodes) {
                await this.#renderNode(
                    child,
                    ctx,
                    offsetX,
                    offsetY,
                    state
                );
            }

            if (overflowHidden) {
                ctx.restore();
            }

            ctx.restore();
        }

        static #renderText(
            textNode,
            ctx,
            offsetX,
            offsetY
        ) {
            const text = textNode.nodeValue;

            if (!text || !text.length) {
                return;
            }

            const element = textNode.parentElement;

            if (!element) {
                return;
            }

            const style = getComputedStyle(element);

            if (
                style.display === "none" ||
                style.visibility === "hidden"
            ) {
                return;
            }

            const range = document.createRange();

            const segments =
                this.#getTextSegments(
                    textNode,
                    range
                );

            for (const segment of segments) {
                this.#drawTextSegment(
                    segment.text,
                    segment.rect,
                    style,
                    ctx,
                    offsetX,
                    offsetY
                );
            }

            range.detach();
        }

        static #getTextSegments(
            textNode,
            range
        ) {
            const text = textNode.nodeValue;
            const segments = [];

            let start = 0;

            while (start < text.length) {
                let end = start + 1;
                let lastValid = null;

                while (end <= text.length) {
                    range.setStart(
                        textNode,
                        start
                    );

                    range.setEnd(
                        textNode,
                        end
                    );

                    const rects =
                        Array.from(
                            range.getClientRects()
                        );

                    if (!rects.length) {
                        end++;
                        continue;
                    }

                    const rect =
                        rects[rects.length - 1];

                    if (!lastValid) {
                        lastValid = {
                            end,
                            rect
                        };

                        end++;
                        continue;
                    }

                    const sameLine =
                        Math.abs(
                            rect.top -
                            lastValid.rect.top
                        ) <= 1.5;

                    const sameVertical =
                        Math.abs(
                            rect.bottom -
                            lastValid.rect.bottom
                        ) <= 1.5;

                    if (
                        !sameLine ||
                        !sameVertical
                    ) {
                        break;
                    }

                    lastValid = {
                        end,
                        rect
                    };

                    end++;
                }

                if (!lastValid) {
                    break;
                }

                let segmentText =
                    text.slice(
                        start,
                        lastValid.end
                    );

                if (
                    segmentText &&
                    !segmentText.trim() &&
                    start === 0
                ) {
                    start = lastValid.end;
                    continue;
                }

                range.setStart(
                    textNode,
                    start
                );

                range.setEnd(
                    textNode,
                    lastValid.end
                );

                const rects =
                    Array.from(
                        range.getClientRects()
                    );

                const rect =
                    rects[rects.length - 1];

                segments.push({
                    text: segmentText,
                    rect
                });

                start = lastValid.end;
            }

            return segments;
        }

        static #drawTextSegment(
            text,
            rect,
            style,
            ctx,
            offsetX,
            offsetY
        ) {
            if (!text) {
                return;
            }

            const fontSize =
                parseFloat(style.fontSize) || 16;

            const fontFamily =
                style.fontFamily || "sans-serif";

            const fontWeight =
                style.fontWeight || "400";

            const fontStyle =
                style.fontStyle || "normal";

            const fontVariant =
                style.fontVariant || "normal";

            const fontStretch =
                style.fontStretch || "normal";

            const lineHeight =
                this.#getLineHeight(
                    style,
                    fontSize
                );

            const direction =
                style.direction === "rtl"
                    ? "rtl"
                    : "ltr";

            const unicodeBidi =
                style.unicodeBidi || "normal";

            const textAlign =
                this.#resolveTextAlign(
                    style.textAlign,
                    direction
                );

            ctx.save();

            ctx.font =
                `${fontStyle} ${fontVariant} ${fontWeight} ${fontStretch} ${fontSize}px ${fontFamily}`;

            ctx.fillStyle =
                style.color || "#000";

            ctx.textBaseline = "alphabetic";

            ctx.direction = direction;

            ctx.fontKerning = "normal";
            ctx.fontStretch = fontStretch;

            if ("fontVariantCaps" in ctx) {
                ctx.fontVariantCaps =
                    style.fontVariantCaps;
            }

            if ("letterSpacing" in ctx) {
                ctx.letterSpacing =
                    style.letterSpacing;
            }

            if ("wordSpacing" in ctx) {
                ctx.wordSpacing =
                    style.wordSpacing;
            }

            let x;

            if (textAlign === "center") {
                x =
                    rect.left -
                    offsetX +
                    rect.width / 2;
            } else if (textAlign === "right") {
                x =
                    rect.right -
                    offsetX;
            } else {
                x =
                    rect.left -
                    offsetX;
            }

            const y =
                rect.bottom -
                offsetY -
                this.#getBaselineCorrection(
                    style,
                    fontSize,
                    lineHeight
                );

            const content =
                unicodeBidi === "plaintext"
                    ? this.#normalizePlaintext(
                        text,
                        direction
                    )
                    : text;

            ctx.textAlign = textAlign;

            this.#drawTextWithSpacing(
                ctx,
                content,
                x,
                y,
                style,
                direction,
                textAlign
            );

            ctx.restore();
        }

        static #drawTextWithSpacing(
            ctx,
            text,
            x,
            y,
            style,
            direction,
            textAlign
        ) {
            const letterSpacing =
                this.#parseLength(
                    style.letterSpacing
                );

            const wordSpacing =
                this.#parseLength(
                    style.wordSpacing
                );

            if (
                Math.abs(letterSpacing) < 0.01 &&
                Math.abs(wordSpacing) < 0.01
            ) {
                ctx.fillText(
                    text,
                    x,
                    y
                );

                return;
            }

            const graphemes =
                this.#segmentGraphemes(text);

            if (graphemes.length <= 1) {
                ctx.fillText(
                    text,
                    x,
                    y
                );

                return;
            }

            const widths =
                graphemes.map(g => {
                    let width =
                        ctx.measureText(g).width;

                    if (
                        g === " " ||
                        g === "\u00A0"
                    ) {
                        width += wordSpacing;
                    }

                    return width;
                });

            const totalWidth =
                widths.reduce(
                    (a, b) => a + b,
                    0
                ) +
                letterSpacing *
                    Math.max(
                        0,
                        graphemes.length - 1
                    );

            let cursor;

            if (textAlign === "center") {
                cursor =
                    x -
                    totalWidth / 2;
            } else if (
                (
                    direction === "rtl" &&
                    textAlign === "right"
                ) ||
                (
                    direction === "ltr" &&
                    textAlign === "left"
                )
            ) {
                cursor =
                    direction === "rtl"
                        ? x
                        : x;
            } else {
                cursor =
                    x;
            }

            if (direction === "rtl") {
                if (
                    textAlign === "right"
                ) {
                    cursor = x;
                } else if (
                    textAlign === "left"
                ) {
                    cursor =
                        x +
                        totalWidth;
                }

                for (let i = 0; i < graphemes.length; i++) {
                    const width =
                        widths[i];

                    cursor -= width;

                    ctx.fillText(
                        graphemes[i],
                        cursor,
                        y
                    );

                    cursor -= letterSpacing;
                }

                return;
            }

            for (let i = 0; i < graphemes.length; i++) {
                ctx.fillText(
                    graphemes[i],
                    cursor,
                    y
                );

                cursor +=
                    widths[i] +
                    letterSpacing;
            }
        }

        static #normalizePlaintext(
            text,
            direction
        ) {
            if (
                direction !== "rtl"
            ) {
                return text;
            }

            return text;
        }

        static #segmentGraphemes(text) {
            if (
                typeof Intl !== "undefined" &&
                Intl.Segmenter
            ) {
                const segmenter =
                    new Intl.Segmenter(
                        undefined,
                        {
                            granularity:
                                "grapheme"
                        }
                    );

                return Array.from(
                    segmenter.segment(text),
                    item => item.segment
                );
            }

            return Array.from(text);
        }

        static #getLineHeight(
            style,
            fontSize
        ) {
            if (
                style.lineHeight === "normal"
            ) {
                return fontSize * 1.2;
            }

            const value =
                parseFloat(style.lineHeight);

            if (
                Number.isNaN(value)
            ) {
                return fontSize * 1.2;
            }

            if (
                !style.lineHeight.includes("px")
            ) {
                return value * fontSize;
            }

            return value;
        }

        static #getBaselineCorrection(
            style,
            fontSize,
            lineHeight
        ) {
            const extra =
                lineHeight - fontSize;

            return Math.max(
                0,
                extra / 2
            );
        }

        static #resolveTextAlign(
            align,
            direction
        ) {
            if (
                align === "start"
            ) {
                return direction === "rtl"
                    ? "right"
                    : "left";
            }

            if (
                align === "end"
            ) {
                return direction === "rtl"
                    ? "left"
                    : "right";
            }

            if (
                align === "justify"
            ) {
                return direction === "rtl"
                    ? "right"
                    : "left";
            }

            if (
                align === "match-parent"
            ) {
                return direction === "rtl"
                    ? "right"
                    : "left";
            }

            return align || (
                direction === "rtl"
                    ? "right"
                    : "left"
            );
        }

        static #parseLength(value) {
            if (
                !value ||
                value === "normal"
            ) {
                return 0;
            }

            const number =
                parseFloat(value);

            return Number.isNaN(number)
                ? 0
                : number;
        }

        static #renderBackground(
            ctx,
            element,
            rect,
            style,
            offsetX,
            offsetY
        ) {
            const x =
                rect.left - offsetX;

            const y =
                rect.top - offsetY;

            const radii =
                this.#getRadii(style, rect.width, rect.height);

            const backgroundColor =
                style.backgroundColor;

            if (
                backgroundColor &&
                backgroundColor !==
                    "transparent" &&
                backgroundColor !==
                    "rgba(0, 0, 0, 0)"
            ) {
                ctx.save();

                this.#roundedPath(
                    ctx,
                    x,
                    y,
                    rect.width,
                    rect.height,
                    radii
                );

                ctx.fillStyle =
                    backgroundColor;

                ctx.fill();

                ctx.restore();
            }

            const image =
                style.backgroundImage;

            if (
                image &&
                image !== "none"
            ) {
                const gradient =
                    this.#createGradient(
                        image,
                        rect
                    );

                if (gradient) {
                    ctx.save();

                    this.#roundedPath(
                        ctx,
                        x,
                        y,
                        rect.width,
                        rect.height,
                        radii
                    );

                    ctx.fillStyle =
                        gradient;

                    ctx.fill();

                    ctx.restore();
                }
            }
        }

        static #createGradient(
            value,
            rect
        ) {
            const linear =
                value.match(
                    /linear-gradient\((.*)\)/i
                );

            if (!linear) {
                return null;
            }

            const parts =
                this.#splitArguments(
                    linear[1]
                );

            if (
                parts.length < 2
            ) {
                return null;
            }

            let angle = 180;
            let start = 0;

            const first =
                parts[0].trim();

            if (
                first.includes("deg") ||
                first.startsWith("to ")
            ) {
                angle =
                    this.#gradientAngle(
                        first
                    );

                start = 1;
            }

            const stops =
                parts
                    .slice(start)
                    .map(part =>
                        this.#parseColorStop(
                            part
                        )
                    )
                    .filter(Boolean);

            if (
                stops.length < 2
            ) {
                return null;
            }

            const radians =
                (angle - 90) *
                Math.PI /
                180;

            const cx =
                rect.width / 2;

            const cy =
                rect.height / 2;

            const length =
                Math.abs(
                    rect.width *
                    Math.cos(radians)
                ) +
                Math.abs(
                    rect.height *
                    Math.sin(radians)
                );

            const x1 =
                cx -
                Math.cos(radians) *
                    length / 2;

            const y1 =
                cy -
                Math.sin(radians) *
                    length / 2;

            const x2 =
                cx +
                Math.cos(radians) *
                    length / 2;

            const y2 =
                cy +
                Math.sin(radians) *
                    length / 2;

            const temp =
                document.createElement(
                    "canvas"
                );

            const tempCtx =
                temp.getContext("2d");

            const gradient =
                tempCtx.createLinearGradient(
                    x1,
                    y1,
                    x2,
                    y2
                );

            stops.forEach(
                (stop, index) => {
                    const position =
                        stop.position !== null
                            ? stop.position
                            : index /
                                (stops.length - 1);

                    gradient.addColorStop(
                        Math.max(
                            0,
                            Math.min(
                                1,
                                position
                            )
                        ),
                        stop.color
                    );
                }
            );

            return gradient;
        }

        static #parseColorStop(value) {
            const match =
                value
                    .trim()
                    .match(
                        /^(.+?)(?:\s+(\d+(?:\.\d+)?)%)?$/
                    );

            if (!match) {
                return null;
            }

            return {
                color: match[1],
                position:
                    match[2] !== undefined
                        ? parseFloat(
                            match[2]
                        ) / 100
                        : null
            };
        }

        static #gradientAngle(value) {
            value = value.trim();

            if (
                value.includes("deg")
            ) {
                return parseFloat(value);
            }

            if (
                value === "to right"
            ) {
                return 90;
            }

            if (
                value === "to left"
            ) {
                return 270;
            }

            if (
                value === "to bottom"
            ) {
                return 180;
            }

            if (
                value === "to top"
            ) {
                return 0;
            }

            if (
                value.includes("bottom right")
            ) {
                return 135;
            }

            if (
                value.includes("bottom left")
            ) {
                return 225;
            }

            if (
                value.includes("top right")
            ) {
                return 45;
            }

            if (
                value.includes("top left")
            ) {
                return 315;
            }

            return 180;
        }

        static #splitArguments(value) {
            const result = [];

            let current = "";
            let depth = 0;

            for (const char of value) {
                if (char === "(") {
                    depth++;
                }

                if (char === ")") {
                    depth--;
                }

                if (
                    char === "," &&
                    depth === 0
                ) {
                    result.push(
                        current.trim()
                    );

                    current = "";
                } else {
                    current += char;
                }
            }

            if (current.trim()) {
                result.push(
                    current.trim()
                );
            }

            return result;
        }

        static #renderBorders(
            ctx,
            rect,
            style,
            offsetX,
            offsetY
        ) {
            const borders = [
                {
                    width:
                        parseFloat(
                            style.borderTopWidth
                        ),
                    color:
                        style.borderTopColor,
                    style:
                        style.borderTopStyle
                },
                {
                    width:
                        parseFloat(
                            style.borderRightWidth
                        ),
                    color:
                        style.borderRightColor,
                    style:
                        style.borderRightStyle
                },
                {
                    width:
                        parseFloat(
                            style.borderBottomWidth
                        ),
                    color:
                        style.borderBottomColor,
                    style:
                        style.borderBottomStyle
                },
                {
                    width:
                        parseFloat(
                            style.borderLeftWidth
                        ),
                    color:
                        style.borderLeftColor,
                    style:
                        style.borderLeftStyle
                }
            ];

            if (
                borders.every(
                    border =>
                        !border.width ||
                        border.style === "none"
                )
            ) {
                return;
            }

            const x =
                rect.left - offsetX;

            const y =
                rect.top - offsetY;

            const radii =
                this.#getRadii(style, rect.width, rect.height);

            ctx.save();

            this.#roundedPath(
                ctx,
                x,
                y,
                rect.width,
                rect.height,
                radii
            );

            for (const border of borders) {
                if (
                    !border.width ||
                    border.style === "none"
                ) {
                    continue;
                }

                ctx.lineWidth =
                    border.width;

                ctx.strokeStyle =
                    border.color;

                ctx.setLineDash(
                    this.#borderDash(
                        border.style,
                        border.width
                    )
                );

                ctx.stroke();

                break;
            }

            ctx.restore();
        }

        static #borderDash(
            style,
            width
        ) {
            if (style === "dashed") {
                return [
                    width * 3,
                    width * 2
                ];
            }

            if (style === "dotted") {
                return [
                    width,
                    width * 1.5
                ];
            }

            return [];
        }

        static #renderBoxShadow(
            ctx,
            element,
            rect,
            style,
            offsetX,
            offsetY
        ) {
            const shadow =
                style.boxShadow;

            if (
                !shadow ||
                shadow === "none"
            ) {
                return;
            }

            const shadows =
                this.#splitArguments(
                    shadow
                );

            for (const value of shadows) {
                const parsed =
                    this.#parseShadow(
                        value
                    );

                if (!parsed) {
                    continue;
                }

                ctx.save();

                ctx.shadowOffsetX =
                    parsed.x;

                ctx.shadowOffsetY =
                    parsed.y;

                ctx.shadowBlur =
                    parsed.blur;

                ctx.shadowColor =
                    parsed.color;

                ctx.fillStyle =
                    "rgba(0,0,0,0.001)";

                this.#roundedPath(
                    ctx,
                    rect.left - offsetX +
                        parsed.spread,
                    rect.top - offsetY +
                        parsed.spread,
                    rect.width -
                        parsed.spread * 2,
                    rect.height -
                        parsed.spread * 2,
                    this.#getRadii(style, rect.width, rect.height)
                );

                ctx.fill();

                ctx.restore();
            }
        }

        static #parseShadow(value) {
            const match =
                value.match(
                    /(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px(?:\s+(-?\d+(?:\.\d+)?)px)?(?:\s+(-?\d+(?:\.\d+)?)px)?\s+(.+)/
                );

            if (!match) {
                return null;
            }

            return {
                x:
                    parseFloat(match[1]),
                y:
                    parseFloat(match[2]),
                blur:
                    parseFloat(
                        match[3] || 0
                    ),
                spread:
                    parseFloat(
                        match[4] || 0
                    ),
                color:
                    match[5]
            };
        }

        static #findTransform(state, element) {
            if (!state.transforms) {
                return null;
            }

            return state.transforms.byElement.get(element) || null;
        }

        static #applyTransform(
            ctx,
            transform,
            rect,
            offsetX,
            offsetY
        ) {
            if (
                !transform.matrix ||
                transform.matrix === "none"
            ) {
                return;
            }

            const matrix =
                new DOMMatrix(
                    transform.matrix
                );

            const origin =
                this.#parseTransformOrigin(
                    transform.origin,
                    rect
                );

            const baseX = rect.left - offsetX;
            const baseY = rect.top - offsetY;

            // Canvas children are painted in world coordinates. Rotate
            // around the element's origin, then shift that entire space
            // back so children still draw at the world position.
            ctx.translate(
                baseX + origin.x,
                baseY + origin.y
            );

            ctx.transform(
                matrix.a,
                matrix.b,
                matrix.c,
                matrix.d,
                matrix.e,
                matrix.f
            );

            ctx.translate(
                -baseX - origin.x,
                -baseY - origin.y
            );
        }

        static #parseTransformOrigin(
            value,
            rect
        ) {
            const parts =
                value
                    .split(/\s+/)
                    .map(
                        item =>
                            item.trim()
                    );

            const parse =
                (value, size) => {
                    if (
                        value.endsWith("%")
                    ) {
                        return (
                            parseFloat(value) /
                            100
                        ) * size;
                    }

                    if (value.endsWith("px")) {
                        return parseFloat(value);
                    }

                    const number =
                        parseFloat(value);

                    return Number.isNaN(number)
                        ? size / 2
                        : number;
                };

            return {
                x:
                    parse(
                        parts[0] || "50%",
                        rect.width
                    ),
                y:
                    parse(
                        parts[1] || "50%",
                        rect.height
                    )
            };
        }

        static #getRadii(style, width, height) {
            return {
                topLeft:
                    this.#parseRadius(
                        style.borderTopLeftRadius,
                        width,
                        height
                    ),
                topRight:
                    this.#parseRadius(
                        style.borderTopRightRadius,
                        width,
                        height
                    ),
                bottomRight:
                    this.#parseRadius(
                        style.borderBottomRightRadius,
                        width,
                        height
                    ),
                bottomLeft:
                    this.#parseRadius(
                        style.borderBottomLeftRadius,
                        width,
                        height
                    )
            };
        }

        static #parseRadius(value, width, height) {
            if (!value) {
                return 0;
            }

            // A computed radius can be an ellipse pair: "horizontal vertical".
            const parts = String(value)
                .trim()
                .split(/\s+/);

            const resolve = (token, size) => {
                if (!token) {
                    return 0;
                }

                if (token.endsWith("%")) {
                    return (parseFloat(token) / 100) * size;
                }

                const number = parseFloat(token);

                return Number.isNaN(number) ? 0 : number;
            };

            const horizontal = resolve(parts[0], width || 0);
            const vertical =
                parts[1] !== undefined
                    ? resolve(parts[1], height || 0)
                    : horizontal;

            // Canvas only supports circular corners in this path helper,
            // so use the smaller axis as the drawn radius.
            return Math.min(
                horizontal,
                vertical
            );
        }

        static #roundedPath(
            ctx,
            x,
            y,
            width,
            height,
            radii
        ) {
            const tl =
                Math.min(
                    radii.topLeft,
                    width / 2,
                    height / 2
                );

            const tr =
                Math.min(
                    radii.topRight,
                    width / 2,
                    height / 2
                );

            const br =
                Math.min(
                    radii.bottomRight,
                    width / 2,
                    height / 2
                );

            const bl =
                Math.min(
                    radii.bottomLeft,
                    width / 2,
                    height / 2
                );

            ctx.beginPath();

            ctx.moveTo(
                x + tl,
                y
            );

            ctx.lineTo(
                x + width - tr,
                y
            );

            ctx.quadraticCurveTo(
                x + width,
                y,
                x + width,
                y + tr
            );

            ctx.lineTo(
                x + width,
                y + height - br
            );

            ctx.quadraticCurveTo(
                x + width,
                y + height,
                x + width - br,
                y + height
            );

            ctx.lineTo(
                x + bl,
                y + height
            );

            ctx.quadraticCurveTo(
                x,
                y + height,
                x,
                y + height - bl
            );

            ctx.lineTo(
                x,
                y + tl
            );

            ctx.quadraticCurveTo(
                x,
                y,
                x + tl,
                y
            );

            ctx.closePath();
        }
    }

    global.DOMRander = DOMRander;

})(window);
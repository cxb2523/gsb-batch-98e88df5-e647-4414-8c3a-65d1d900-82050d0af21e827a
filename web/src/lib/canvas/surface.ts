/**
 * A stack of canvases sharing one coordinate space.
 *
 * Separating layers is what makes interaction cheap: dragging a selection
 * rectangle repaints only the overlay, leaving the schematic — which may hold
 * thousands of components — exactly where it was.
 */

export interface SurfaceSize {
	width: number;
	height: number;
}

/** A PNG produced by {@link LayeredSurface.exportPngSnapshot}, with the snapshot it came from. */
export interface SurfacePng {
	blob: Blob;
	/** Output pixel width — the trigger-moment CSS width times dpr. */
	width: number;
	/** Output pixel height — the trigger-moment CSS height times dpr. */
	height: number;
	dpr: number;
}

export class LayeredSurface {
	readonly container: HTMLElement;
	readonly names: readonly string[];

	private canvases = new Map<string, HTMLCanvasElement>();
	private contexts = new Map<string, CanvasRenderingContext2D>();
	private observer: ResizeObserver | null = null;
	/** Set by {@link destroy}; export treats a destroyed surface as an unavailable one. */
	private destroyed = false;

	width = 0;
	height = 0;
	dpr = 1;

	/** Called after a resize, so the owner can repaint everything. */
	onResize: (() => void) | null = null;

	constructor(container: HTMLElement, names: readonly string[]) {
		this.container = container;
		this.names = names;

		if (getComputedStyle(container).position === 'static') {
			container.style.position = 'relative';
		}

		for (const name of names) {
			const canvas = document.createElement('canvas');
			canvas.dataset.layer = name;
			canvas.style.position = 'absolute';
			canvas.style.inset = '0';
			canvas.style.width = '100%';
			canvas.style.height = '100%';
			// Input is handled once, on the container, rather than per layer.
			canvas.style.pointerEvents = 'none';
			container.appendChild(canvas);

			const ctx = canvas.getContext('2d');
			if (!ctx) throw new Error('this browser has no 2D canvas context');
			this.canvases.set(name, canvas);
			this.contexts.set(name, ctx);
		}

		this.measure();
		if (typeof ResizeObserver !== 'undefined') {
			this.observer = new ResizeObserver(() => {
				if (this.measure()) this.onResize?.();
			});
			this.observer.observe(container);
		}
	}

	context(name: string): CanvasRenderingContext2D {
		const ctx = this.contexts.get(name);
		if (!ctx) throw new Error(`no such layer: ${name}`);
		return ctx;
	}

	get size(): SurfaceSize {
		return { width: this.width, height: this.height };
	}

	/**
	 * Re-read the container size and resize the backing stores.
	 * Returns true if anything actually changed.
	 */
	measure(): boolean {
		const rect = this.container.getBoundingClientRect();
		const dpr = window.devicePixelRatio || 1;
		const width = Math.max(Math.round(rect.width), 0);
		const height = Math.max(Math.round(rect.height), 0);

		if (width === this.width && height === this.height && dpr === this.dpr) return false;

		this.width = width;
		this.height = height;
		this.dpr = dpr;

		for (const canvas of this.canvases.values()) {
			// Resizing the backing store also clears it, which is what we want.
			canvas.width = Math.max(Math.round(width * dpr), 1);
			canvas.height = Math.max(Math.round(height * dpr), 1);
		}
		return true;
	}

	clear(name: string): void {
		const ctx = this.context(name);
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
	}

	/**
	 * Export the current layer stack as a PNG Blob.
	 *
	 * This is the entry point callers and tests use. It is the dimension-rich
	 * {@link exportPngSnapshot} with the snapshot metadata stripped; resolves to
	 * `null` (never rejects) when the surface is destroyed, has no measurable
	 * size, or the browser refuses to encode the PNG.
	 */
	async exportPng(): Promise<Blob | null> {
		const result = await this.exportPngSnapshot();
		return result?.blob ?? null;
	}

	/**
	 * Export the layer stack together with the trigger-moment pixel geometry.
	 *
	 * The size, dpr and layer bitmaps are captured and the whole composite is
	 * painted in one synchronous section before this method's first await:
	 * {@link LayeredSurface.measure} (and the `onResize` repaint it triggers)
	 * can only run after that section has finished, so a resize landing during
	 * the export cannot resize-and-clear a layer halfway through and mix the
	 * new empty backing stores into the snapshot. The output is always the
	 * surface as it was at the moment export was called.
	 *
	 * The layer canvases already carry `width * dpr` device pixels and their
	 * Painter transforms bake dpr in, so each layer is copied 1:1 into an
	 * offscreen of the same pixel size — no second dpr scaling, no
	 * half-resolution and no offset. The live contexts and transforms are
	 * never touched.
	 *
	 * Returns `null` (never throws) when the surface has been destroyed, has
	 * no measurable size, or the browser refuses to encode the PNG.
	 */
	async exportPngSnapshot(): Promise<SurfacePng | null> {
		let output: HTMLCanvasElement | null = null;
		try {
			output = this.composeExport();
			if (!output) return null;
			const blob = await encodePngBlob(output);
			if (!blob) return null;
			return { blob, width: output.width, height: output.height, dpr: this.dpr };
		} catch {
			// A destroyed/half-torn-down surface or an encoder failure must be
			// a reported failure, not an uncaught rejection for the caller.
			return null;
		} finally {
			if (output) releaseCanvas(output);
		}
	}

	/**
	 * Synchronous variant of {@link exportPng} returning a PNG data URL, or
	 * `null` when export is unavailable. The composite is released before the
	 * string is returned; the caller owns the URL string.
	 */
	exportPngDataUrl(): string | null {
		let output: HTMLCanvasElement | null = null;
		try {
			output = this.composeExport();
			if (!output) return null;
			return output.toDataURL('image/png');
		} catch {
			return null;
		} finally {
			if (output) releaseCanvas(output);
		}
	}

	/**
	 * Build the offscreen composite for the trigger-moment snapshot.
	 *
	 * Purely synchronous and side-effect-free with respect to the live layers:
	 * it only reads their bitmaps. Returns the detached offscreen canvas, or
	 * `null` when there is nothing valid to export.
	 */
	private composeExport(): HTMLCanvasElement | null {
		if (this.destroyed) return null;

		// Snapshot the trigger-moment geometry. These are public mutable fields,
		// so read them once and never re-read after an await (there is none
		// before the composite anyway).
		const { width, height, dpr } = this;
		if (
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			!Number.isFinite(dpr) ||
			width <= 0 ||
			height <= 0 ||
			dpr <= 0
		) {
			return null;
		}

		// Same rounding measure() uses for the layer backing stores, so the
		// destination and every source are identical pixel grids and drawImage
		// is a exact device-pixel copy.
		const pixelWidth = Math.max(1, Math.round(width * dpr));
		const pixelHeight = Math.max(1, Math.round(height * dpr));

		// Resolve the ordered sources up front. After destroy the maps are
		// empty, and a missing name means the surface is not in a usable state.
		const layers: HTMLCanvasElement[] = [];
		for (const name of this.names) {
			const layer = this.canvases.get(name);
			if (!layer) return null;
			layers.push(layer);
		}
		if (layers.length === 0) return null;

		const output = document.createElement('canvas');
		output.width = pixelWidth;
		output.height = pixelHeight;
		const ctx = output.getContext('2d');
		if (!ctx) return null;

		// Identity transform on the offscreen: coordinates are device pixels
		// throughout. names is the bottom-to-top stacking order the DOM uses
		// (later canvases are appended on top), so painting in this order
		// reproduces the screen stack exactly.
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		for (const layer of layers) {
			ctx.drawImage(layer, 0, 0, pixelWidth, pixelHeight);
		}
		return output;
	}

	destroy(): void {
		this.destroyed = true;
		this.observer?.disconnect();
		this.observer = null;
		for (const canvas of this.canvases.values()) canvas.remove();
		this.canvases.clear();
		this.contexts.clear();
	}
}

/**
 * Functional entry for the export: composite `surface`'s layers in `names`
 * order into one PNG Blob. Equivalent to {@link LayeredSurface.exportPng};
 * provided so the export can be invoked without holding the class.
 */
export async function exportPng(surface: LayeredSurface): Promise<Blob | null> {
	return surface.exportPng();
}

/** Encode a canvas as a PNG Blob, preferring the async `toBlob` path. */
function encodePngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
	if (typeof canvas.toBlob === 'function') {
		return new Promise((resolve) => {
			try {
				canvas.toBlob((blob) => resolve(blob), 'image/png');
			} catch {
				resolve(null);
			}
		});
	}
	// Fallback for environments whose canvas shim only implements toDataURL.
	try {
		return Promise.resolve(dataUrlToBlob(canvas.toDataURL('image/png')));
	} catch {
		return Promise.resolve(null);
	}
}

/** Decode a `data:<type>;base64,....` URL into a Blob. */
function dataUrlToBlob(url: string): Blob | null {
	const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(url);
	if (!match) return null;
	const type = match[1] ?? 'image/png';
	const payload = match[2] ?? '';
	if (url.includes(';base64,')) {
		const binary = atob(payload);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return new Blob([bytes], { type });
	}
	return new Blob([decodeURIComponent(payload)], { type });
}

/**
 * Release an export canvas's backing store as soon as its encoded bytes are
 * independent of it. The canvas was never attached to the DOM and no
 * ImageBitmap is created by this path, so dropping the local reference plus
 * resetting the dimensions is the whole cleanup; doing it explicitly keeps
 * repeated exports from pinning full-resolution buffers until GC.
 */
function releaseCanvas(canvas: HTMLCanvasElement): void {
	try {
		canvas.width = 0;
		canvas.height = 0;
	} catch {
		// A read-only/shim canvas in a test environment; the local reference is
		// dropped regardless and nothing was retained on the surface.
	}
}

import type GdkPixbuf from 'gi://GdkPixbuf';
import type Meta from 'gi://Meta';

import type { CornerRadii } from '../../border_painter/index.js';
import type { WindowCapture } from '../../window_capture/index.js';

/** Side of the square sampled at each corner, in logical pixels (= largest detectable radius). */
const SAMPLE = 40;
/** Below this alpha the window's interior is see-through and the shape cannot be trusted. */
const MIN_INTERIOR_ALPHA = 60;
/** Share of mismatching pixels above which the corner is not a clean rounded rectangle. */
const MAX_MISMATCH = 0.06;
const RADIUS_STEP = 0.25;

type Corner = keyof CornerRadii;
const CORNERS: readonly Corner[] = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];

/** Per-corner result: a radius, or null when that corner could not be read. */
export type DetectedRadii = { readonly [K in Corner]: number | null };

export type DetectionCallback = (radii: DetectedRadii) => void;

/**
 * CornerDetector — looks at the pixels the application actually drew in
 * each corner of its window and finds the rounding that matches them, so
 * the border hugs square, slightly rounded and Adwaita windows alike.
 */
export class CornerDetector {
    constructor(private readonly capture: WindowCapture) {}

    detect(window: Meta.Window, actor: Meta.WindowActor, callback: DetectionCallback): void {
        const frame = window.get_frame_rect();
        const size = Math.min(SAMPLE, Math.floor(frame.width / 2), Math.floor(frame.height / 2));
        if (size < 4) {
            callback({ topLeft: null, topRight: null, bottomRight: null, bottomLeft: null });
            return;
        }

        const origins: Record<Corner, [number, number]> = {
            topLeft: [frame.x, frame.y],
            topRight: [frame.x + frame.width - size, frame.y],
            bottomRight: [frame.x + frame.width - size, frame.y + frame.height - size],
            bottomLeft: [frame.x, frame.y + frame.height - size],
        };

        const result: Record<Corner, number | null> = { topLeft: null, topRight: null, bottomRight: null, bottomLeft: null };
        let pending = CORNERS.length;
        const done = (): void => {
            pending--;
            if (pending === 0)
                callback(result);
        };

        for (const corner of CORNERS) {
            const [x, y] = origins[corner];
            this.capture.capture(actor, { x, y, width: size, height: size }, pixbuf => {
                result[corner] = pixbuf ? this.fit(pixbuf, corner, size) : null;
                done();
            });
        }
    }

    /** Finds the circle-corner radius that best explains the opaque pixels. */
    private fit(pixbuf: GdkPixbuf.Pixbuf, corner: Corner, logicalSize: number): number | null {
        const width = pixbuf.get_width();
        const height = pixbuf.get_height();
        const n = Math.min(width, height);
        const channels = pixbuf.get_n_channels();
        if (channels < 4 || n < 4)
            return null;
        const stride = pixbuf.get_rowstride();
        const pixels = pixbuf.get_pixels();
        const flipX = corner === 'topRight' || corner === 'bottomRight';
        const flipY = corner === 'bottomLeft' || corner === 'bottomRight';

        // Alpha in "top-left corner" orientation.
        const alpha = (x: number, y: number): number => {
            const px = flipX ? width - 1 - x : x;
            const py = flipY ? height - 1 - y : y;
            return pixels[py * stride + px * channels + 3] ?? 0;
        };

        const interior = alpha(n - 1, n - 1);
        if (interior < MIN_INTERIOR_ALPHA)
            return null;
        const threshold = interior / 2;

        // Opaque pixels before each column of each row, and the see-through ones in all.
        const row = n + 1;
        const opaqueBefore = new Int32Array(n * row);
        let seeThrough = 0;
        for (let y = 0; y < n; y++) {
            for (let x = 0; x < n; x++) {
                const opaque = alpha(x, y) >= threshold;
                opaqueBefore[y * row + x + 1] = opaqueBefore[y * row + x]! + (opaque ? 1 : 0);
                if (!opaque)
                    seeThrough++;
            }
        }

        const outside = (x: number, y: number, radius: number): boolean => {
            const cx = x + 0.5;
            const cy = y + 0.5;
            return cx < radius && cy < radius && (radius - cx) ** 2 + (radius - cy) ** 2 > radius ** 2;
        };

        // A pixel mismatches when it is opaque outside the arc, or see-through inside it. The pixels outside the arc
        // start each row, so a row costs only finding where they end: this ran once per pixel for every radius tried,
        // long enough (~85 ms a window) to stall the Shell's animations.
        let bestRadius = 0;
        let bestMismatch = Number.POSITIVE_INFINITY;
        for (let radius = 0; radius <= n - 1; radius += RADIUS_STEP) {
            let mismatch = seeThrough;
            for (let y = 0; y < n && y + 0.5 < radius; y++) {
                const rise = radius - (y + 0.5);
                let count = Math.min(n, Math.max(0, Math.ceil(radius - Math.sqrt(Math.max(0, radius ** 2 - rise ** 2)) - 0.5)));
                // The estimate is exact but for rounding: settle it on the same test as each pixel.
                while (count > 0 && !outside(count - 1, y, radius))
                    count--;
                while (count < n && outside(count, y, radius))
                    count++;
                mismatch += 2 * opaqueBefore[y * row + count]! - count;
            }
            if (mismatch < bestMismatch) {
                bestMismatch = mismatch;
                bestRadius = radius;
            }
        }

        if (bestMismatch / (n * n) > MAX_MISMATCH)
            return null;
        const scale = n / logicalSize;
        const radius = bestRadius / scale;
        return radius < 1 ? 0 : Math.round(radius);
    }
}

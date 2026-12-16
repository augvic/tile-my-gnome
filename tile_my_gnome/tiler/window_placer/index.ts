import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import type { Rect } from '../layouts/index.js';
import { TileSizeConstraint } from './tile_size_constraint/index.js';
import type { WindowAnimator } from './window_animator/index.js';
import type { RevealGate, RevealListener, WindowReveal } from './window_reveal/index.js';

interface TilePlacement {
    readonly tile: Rect;
    readonly frame: Rect;
    readonly forceSize: boolean;
}

/**
 * WindowPlacer — the only component that actually moves and resizes
 * windows: glides existing ones, and pops new ones in once they are placed.
 */
export class WindowPlacer {
    private readonly constraints = new Map<Meta.Window, InstanceType<typeof TileSizeConstraint>>();

    constructor(
        private readonly animator: WindowAnimator,
        private readonly reveal: WindowReveal,
    ) {}

    /** A new window is about to appear: keep it invisible until it sits in its tile. */
    hideUntilPlaced(window: Meta.Window): void {
        this.reveal.hide(window);
    }

    /** Shows a window hidden by hideUntilPlaced where it is (e.g. it turned out to float). */
    showNow(window: Meta.Window): void {
        this.reveal.show(window);
    }

    /** A hidden window that will not be tiled appears where it is, once ready. */
    revealInPlace(window: Meta.Window): void {
        this.reveal.expectAnywhere(window);
    }

    setRevealGate(gate: RevealGate): void {
        this.reveal.setGate(gate);
    }

    isHidden(window: Meta.Window): boolean {
        return this.reveal.isHidden(window);
    }

    onRevealed(listener: RevealListener): void {
        this.reveal.onRevealed(listener);
    }

    /** Undoes states that would fight the layout (maximized). */
    prepare(window: Meta.Window): void {
        if (window.is_maximized())
            window.unmaximize();
    }

    rememberWorkspaceOrigin(window: Meta.Window): boolean {
        return this.animator.enabled && !this.reveal.isHidden(window) && this.animator.rememberWorkspaceOrigin(window);
    }

    cancelWorkspaceTransfer(window: Meta.Window): void {
        this.animator.cancelWorkspaceTransfer(window);
    }

    restoreWorkspaceOrigins(workspace: Meta.Workspace): void {
        if (this.animator.enabled)
            this.animator.restoreWorkspaceOrigins(workspace);
    }

    /** XWayland can use an exact Mutter constraint. Wayland clients can keep drawing larger buffers. */
    tilePlacement(window: Meta.Window, tile: Rect, workArea: Rect): TilePlacement {
        const frame = this.fitMinimumSize(window, tile, workArea);
        const forceSize = frame !== tile && window.get_client_type() === Meta.WindowClientType.X11;
        return { tile, frame: forceSize ? tile : frame, forceSize };
    }

    placeTile(window: Meta.Window, placement: TilePlacement, animate: boolean): void {
        if (placement.forceSize) {
            const existing = this.constraints.get(window);
            if (existing) {
                existing.tile = placement.tile;
            } else {
                const constraint = new TileSizeConstraint();
                constraint.tile = placement.tile;
                window.add_external_constraint(constraint);
                this.constraints.set(window, constraint);
            }
        } else {
            this.removeConstraint(window);
        }
        this.place(window, placement.frame, animate, placement.tile === placement.frame ? undefined : placement.tile);
    }

    /** Shows a visible window gliding to its tile without moving it yet (see WindowAnimator.preview). */
    previewTile(window: Meta.Window, placement: TilePlacement): void {
        if (this.animator.enabled && !this.reveal.isHidden(window))
            this.animator.preview(window, placement.tile);
    }

    fittedTile(window: Meta.Window): Rect | undefined {
        return this.animator.fittedTile(window);
    }

    float(window: Meta.Window, rect: Rect): void {
        this.removeConstraint(window);
        this.place(window, this.fitMinimumSize(window, rect, window.get_work_area_current_monitor()), true);
    }

    releaseTile(window: Meta.Window, restoreSize = true): void {
        const forced = this.removeConstraint(window);
        const fitted = !!this.fittedTile(window);
        this.animator.reset(window);
        if (forced || fitted)
            this.reveal.expectAnywhere(window);
        if (forced && restoreSize && !window.minimized && !window.is_maximized() && !window.is_fullscreen()) {
            const frame = window.get_frame_rect();
            const actual = this.fitMinimumSize(window, frame, window.get_work_area_current_monitor());
            if (frame !== actual)
                window.move_resize_frame(false, actual.x, actual.y, actual.width, actual.height);
        }
    }

    private removeConstraint(window: Meta.Window): boolean {
        const constraint = this.constraints.get(window);
        if (!constraint)
            return false;
        this.constraints.delete(window);
        window.remove_external_constraint(constraint);
        return true;
    }

    private fitMinimumSize(window: Meta.Window, rect: Rect, workArea: Rect): Rect {
        const [hasMinimum, minimumWidth, minimumHeight] = window.get_min_size();
        if (!hasMinimum)
            return rect;

        // Mutter reports size hints in client coordinates. Tiles describe the visible frame.
        const minimumFrame = window.client_rect_to_frame_rect(new Mtk.Rectangle({ width: minimumWidth, height: minimumHeight }));
        const width = Math.max(rect.width, minimumFrame.width);
        const height = Math.max(rect.height, minimumFrame.height);
        if (width === rect.width && height === rect.height)
            return rect;

        // Keep the tile's origin when possible and make room at the work area's far edge.
        const x = width > rect.width
            ? Math.min(rect.x, workArea.x + Math.max(0, workArea.width - width))
            : rect.x;
        const y = height > rect.height
            ? Math.min(rect.y, workArea.y + Math.max(0, workArea.height - height))
            : rect.y;
        return { x, y, width, height };
    }

    /** Moves `window` to `rect`; glides there when `animate` and animations are on. */
    private place(window: Meta.Window, rect: Rect, animate: boolean, fit?: Rect): void {
        if (this.reveal.isHidden(window))
            this.reveal.expect(window, rect, fit && (scale => this.animator.revealFit(window, fit, scale)));
        const frame = window.get_frame_rect();
        const moving = frame.x !== rect.x || frame.y !== rect.y || frame.width !== rect.width || frame.height !== rect.height;
        const hidden = this.reveal.isHidden(window);
        if (animate && this.animator.enabled && !hidden) {
            this.animator.prepare(window, rect, moving, fit);
        } else {
            this.animator.cancelWorkspaceTransfer(window);
            if (!hidden && (moving || fit || this.fittedTile(window)))
                this.animator.settleFit(window, fit);
        }
        if (!moving)
            return;
        if (frame.x !== rect.x || frame.y !== rect.y)
            window.move_frame(false, rect.x, rect.y);
        window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
    }

    forget(window: Meta.Window): void {
        this.removeConstraint(window);
        this.animator.forget(window);
        this.reveal.forget(window);
    }

    destroy(): void {
        for (const window of [...this.constraints.keys()])
            this.releaseTile(window);
        this.reveal.destroy();
        this.animator.destroy();
    }
}

export { WindowAnimator } from './window_animator/index.js';
export { WindowReveal } from './window_reveal/index.js';
export type { RevealGate } from './window_reveal/index.js';

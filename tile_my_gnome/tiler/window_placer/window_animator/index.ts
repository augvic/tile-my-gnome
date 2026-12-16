import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import type Meta from 'gi://Meta';

import type { InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';
import { WorkspaceGroup } from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

import type { Configuration } from '../../../configuration/index.js';
import type { Rect } from '../../layouts/index.js';

/** Give the client time to commit the requested size before animating to a constrained size. */
const GEOMETRY_WAIT_MS = 120;
const LATE_GEOMETRY_MS = 600;
const GEOMETRY_TOLERANCE = 2;
const TRANSFORM_PROPERTIES = ['translation-x', 'translation-y', 'scale-x', 'scale-y'];
const RESIZE_EASE_OUT_EXPONENT = 3.4;

interface Placement {
    readonly requested: Rect;
    visual: Rect;
    destination: Rect | null;
    timeline: Clutter.Timeline | null;
    waitId: number;
}

interface Snapshot {
    readonly actor: Clutter.Actor;
    /** The window's own content (Mutter's surface actor), faded in once the picture is gone. */
    readonly surface: Clutter.Actor | null;
    fading: boolean;
    timeoutId: number;
}

interface WorkspaceCloneFactory {
    _createClone(actor: Meta.WindowActor): Clutter.Clone;
}

/**
 * WindowAnimator — makes layout changes glide instead of teleport.
 * Before a window is moved it remembers where the window *looks* like it
 * is; when Mutter applies the new geometry, it puts the window back there
 * visually (translation + scale) and eases it into its new place.
 */
export class WindowAnimator {
    private readonly placements = new Map<Meta.Window, Placement>();
    private readonly workspaceTransfers = new Map<Meta.Window, { readonly origin: Rect; placedIn: Meta.Workspace | null }>();
    private readonly fitted = new Map<Meta.Window, Rect>();
    private readonly watched = new Set<Meta.Window>();
    /** Windows whose transform we are currently animating (and may therefore reset). */
    private readonly owned = new Set<Meta.Window>();
    /** Windows shown in their tiles by preview, not yet placed there. */
    private readonly previewed = new Set<Meta.Window>();
    /** What a previewed window looked like before it was resized, laid over it until the app draws its new size. */
    private readonly snapshots = new Map<Meta.Window, Snapshot>();

    constructor(
        private readonly configuration: Configuration,
        private readonly injections: InjectionManager,
    ) {}

    get enabled(): boolean {
        return this.configuration.current.animationsEnabled;
    }

    enable(isTiled: (window: Meta.Window) => boolean): void {
        const group = Object.getPrototypeOf(WorkspaceGroup.prototype) as WorkspaceCloneFactory;
        if (typeof group._createClone !== 'function')
            return;

        const animator = this;
        this.injections.overrideMethod(group, '_createClone', original =>
            function (this: WorkspaceCloneFactory, actor: Meta.WindowActor): Clutter.Clone {
                const clone = original.call(this, actor);
                const window = actor.get_meta_window();
                if (this instanceof WorkspaceGroup && animator.configuration.current.tilingEnabled
                    && window && isTiled(window) && (animator.enabled || animator.fitted.has(window)))
                    animator.syncWorkspaceClone(actor, clone);
                return clone;
            });
    }

    /** Capture the geometry before Mutter or the destination layout starts to move the window. */
    rememberWorkspaceOrigin(window: Meta.Window): boolean {
        const actor = this.actorOf(window);
        if (!actor || this.workspaceTransfers.has(window))
            return false;
        this.watch(window, actor);
        this.workspaceTransfers.set(window, { origin: this.visualRect(window, actor), placedIn: null });
        this.stopPlacement(window);
        return true;
    }

    cancelWorkspaceTransfer(window: Meta.Window): void {
        if (this.workspaceTransfers.delete(window))
            this.settleFit(window, this.fitted.get(window));
    }

    /** Set the first visible geometry even if Mutter has yet to map the actor. */
    restoreWorkspaceOrigins(workspace: Meta.Workspace): void {
        for (const [window, transfer] of this.workspaceTransfers) {
            if (transfer.placedIn !== workspace || window.get_workspace() !== workspace)
                continue;
            const actor = this.actorOf(window);
            if (actor)
                this.applyVisualRect(window, actor, transfer.origin);
        }
    }

    /** Hold the last visual geometry while Mutter and the client agree on the new frame. */
    prepare(window: Meta.Window, requested: Rect, moving: boolean, fit?: Rect): void {
        const transfer = this.workspaceTransfers.get(window);
        const workspace = transfer && window.get_workspace();
        if (transfer && workspace && !workspace.active) {
            transfer.placedIn = workspace;
            this.storeFit(window, fit);
            return;
        }
        const oldFit = this.fitted.get(window);
        const fitChanged = oldFit && fit ? !this.sameRect(oldFit, fit) : oldFit !== fit;
        if (!moving && !transfer && !fitChanged)
            return;
        const actor = this.actorOf(window);
        if (!actor)
            return;
        const previous = this.placements.get(window);
        if (!transfer && !fitChanged && previous && this.sameRect(previous.requested, requested))
            return;

        this.watch(window, actor);
        // The preview stretched the window's old content to its tile: the app's redraw at the new size would replace
        // it at once, so the stretched look fades out over it instead.
        if (this.previewed.delete(window) && moving)
            this.holdSnapshot(window, actor);
        const visual = transfer?.origin ?? previous?.visual ?? this.visualRect(window, actor);
        this.workspaceTransfers.delete(window);
        this.stopPlacement(window);
        this.storeFit(window, fit);
        for (const property of TRANSFORM_PROPERTIES)
            actor.remove_transition(property);

        const placement: Placement = { requested, visual, destination: null, timeline: null, waitId: 0 };
        this.placements.set(window, placement);
        this.waitForGeometry(window, actor, placement, GEOMETRY_WAIT_MS);
        this.onGeometryChanged(window, actor);
    }

    /**
     * Glides how a window looks to `target` without changing its geometry, and holds it there until it is placed.
     * Used while GNOME slides between workspaces: a transform redraws the slide, where resizing the window froze it.
     */
    preview(window: Meta.Window, target: Rect): void {
        const actor = this.actorOf(window);
        if (!actor)
            return;
        const placement = this.placements.get(window);
        // Already shown there (the tiler looks again until the slide is over).
        const shown = this.fitted.get(window);
        if (this.previewed.has(window) && shown && this.sameRect(shown, target))
            return;
        this.watch(window, actor);
        const origin = this.workspaceTransfers.get(window)?.origin ?? placement?.visual ?? this.visualRect(window, actor);
        // From here on the glide starts where the preview left the window, not where it was before the move.
        this.workspaceTransfers.delete(window);
        this.stopPlacement(window);
        for (const property of TRANSFORM_PROPERTIES)
            actor.remove_transition(property);
        this.fitted.set(window, target);
        this.previewed.add(window);
        const frame = this.allocatedFrame(window, actor);
        const preview: Placement = { requested: frame, visual: origin, destination: null, timeline: null, waitId: 0 };
        this.placements.set(window, preview);
        this.applyVisualRect(window, actor, origin);
        this.animate(window, actor, preview, frame);
    }

    fittedTile(window: Meta.Window): Rect | undefined {
        return this.fitted.get(window);
    }

    /** Opens a fitted window from the center of its visual tile. */
    revealFit(window: Meta.Window, fit: Rect, startScale: number): void {
        const actor = this.actorOf(window);
        if (!actor)
            return;
        this.settleFit(window, fit);
        if (startScale === 1)
            return;

        const requested = this.allocatedFrame(window, actor);
        const width = fit.width * startScale;
        const height = fit.height * startScale;
        const visual = { x: fit.x + (fit.width - width) / 2, y: fit.y + (fit.height - height) / 2, width, height };
        const placement: Placement = { requested, visual, destination: null, timeline: null, waitId: 0 };
        this.placements.set(window, placement);
        this.applyVisualRect(window, actor, visual);
        this.animate(window, actor, placement, requested);
    }

    settleFit(window: Meta.Window, fit?: Rect): void {
        if (!fit) {
            this.reset(window);
            return;
        }
        const actor = this.actorOf(window);
        if (!actor)
            return;
        this.stopPlacement(window);
        this.watch(window, actor);
        this.fitted.set(window, fit);
        this.applyVisualRect(window, actor, fit);
        this.fadeSnapshot(window);
    }

    private storeFit(window: Meta.Window, fit?: Rect): void {
        if (fit)
            this.fitted.set(window, fit);
        else
            this.fitted.delete(window);
    }

    /** Snaps a window to its real geometry, dropping a transform owned by the tiler. */
    reset(window: Meta.Window): void {
        this.stopPlacement(window);
        // A glide that ends where the window already looks to be resets it at once: the picture of its old content
        // still fades out over the new one, instead of vanishing.
        this.fadeSnapshot(window);
        this.previewed.delete(window);
        this.workspaceTransfers.delete(window);
        this.fitted.delete(window);
        const actor = this.actorOf(window);
        if (!actor || !this.owned.delete(window))
            return;
        actor.set_translation(0, 0, 0);
        actor.set_scale(1, 1);
        actor.set_pivot_point(0, 0);
    }

    forget(window: Meta.Window): void {
        this.stopPlacement(window);
        this.dropSnapshot(window);
        this.previewed.delete(window);
        this.workspaceTransfers.delete(window);
        this.fitted.delete(window);
        this.owned.delete(window);
        if (this.watched.delete(window)) {
            window.disconnectObject(this);
            this.actorOf(window)?.disconnectObject(this);
        }
    }

    private stopPlacement(window: Meta.Window): void {
        const placement = this.placements.get(window);
        if (!placement)
            return;
        this.placements.delete(window);
        if (placement.waitId)
            GLib.source_remove(placement.waitId);
        const timeline = placement.timeline;
        placement.timeline = null;
        timeline?.stop();
    }

    destroy(): void {
        this.injections.clear();
        for (const window of [...this.watched]) {
            this.reset(window);
            this.forget(window);
        }
    }

    /** Shell paints its own clones while switching workspaces, using their own allocation and transform. */
    private syncWorkspaceClone(actor: Meta.WindowActor, clone: Clutter.Clone): void {
        // Preserve Shell's monitor-relative coordinates while following the window's allocation.
        clone.add_constraint(new Clutter.BindConstraint({
            source: actor, coordinate: Clutter.BindCoordinate.X, offset: clone.x - actor.x,
        }));
        clone.add_constraint(new Clutter.BindConstraint({
            source: actor, coordinate: Clutter.BindCoordinate.Y, offset: clone.y - actor.y,
        }));
        clone.add_constraint(new Clutter.BindConstraint({ source: actor, coordinate: Clutter.BindCoordinate.SIZE }));
        for (const property of ['pivot-point', 'translation-x', 'translation-y', 'scale-x', 'scale-y'])
            actor.bind_property(property, clone, property, GObject.BindingFlags.SYNC_CREATE);
    }

    /**
     * Lays a picture of the window, as it looks now, over its content: the window's own content, without the ring or
     * anything else drawn on it, which stays live around it. The picture is a child of the window, right above its
     * content: it moves with the window's transform, stretches with its size, and stays in its place when Mutter
     * restacks the windows (a picture beside the window ended up behind it, when the moved window was raised).
     */
    private holdSnapshot(window: Meta.Window, actor: Meta.WindowActor): void {
        this.dropSnapshot(window);
        const surface = actor.get_first_child();
        if (!surface || actor.width <= 0 || actor.height <= 0)
            return;
        // Still fading in after an earlier change: the picture shows it whole.
        this.showSurface(surface);
        const { translation_x: translationX, translation_y: translationY, scale_x: scaleX, scale_y: scaleY } = actor;
        const extras: Clutter.Actor[] = [];
        for (let child = actor.get_first_child()?.get_next_sibling() ?? null; child; child = child.get_next_sibling()) {
            if (child.visible)
                extras.push(child);
        }
        const override = actor.get_opacity_override();
        let content: Clutter.Content | null = null;
        try {
            // Mutter paints the actor with its transform, clipped to its allocation: paint it untransformed (the
            // picture, inside it, gets the transform back from it).
            for (const child of extras)
                child.visible = false;
            actor.set_translation(0, 0, 0);
            actor.set_scale(1, 1);
            actor.set_opacity_override(255);
            content = actor.paint_to_content(null);
        } catch {
            content = null;
        } finally {
            actor.set_opacity_override(override);
            actor.set_scale(scaleX, scaleY);
            actor.set_translation(translationX, translationY, 0);
            for (const child of extras)
                child.visible = true;
        }
        if (!content)
            return;
        const picture = new Clutter.Actor({ content, reactive: false, x: 0, y: 0, width: actor.width, height: actor.height });
        picture.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
        picture.add_constraint(new Clutter.BindConstraint({ source: actor, coordinate: Clutter.BindCoordinate.SIZE }));
        actor.insert_child_above(picture, surface);
        const snapshot: Snapshot = { actor: picture, surface, fading: false, timeoutId: 0 };
        // An app that never draws the requested size still gets the picture faded away.
        snapshot.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GEOMETRY_WAIT_MS + LATE_GEOMETRY_MS, () => {
            snapshot.timeoutId = 0;
            this.fadeSnapshot(window);
            return GLib.SOURCE_REMOVE;
        });
        this.snapshots.set(window, snapshot);
    }

    /**
     * The app drew its new size: the stretched old content fades out, and then the new one fades in, each in half the
     * animation's time. The ring and the blur behind the window stay throughout.
     */
    private fadeSnapshot(window: Meta.Window): void {
        const snapshot = this.snapshots.get(window);
        if (!snapshot || snapshot.fading)
            return;
        snapshot.fading = true;
        if (snapshot.timeoutId) {
            GLib.source_remove(snapshot.timeoutId);
            snapshot.timeoutId = 0;
        }
        const half = Math.round(this.configuration.current.animationDuration / 2);
        if (!half) {
            this.dropSnapshot(window);
            return;
        }
        const surface = snapshot.surface;
        if (surface) {
            surface.remove_transition('opacity');
            surface.opacity = 0;
        }
        snapshot.actor.ease({
            opacity: 0,
            duration: half,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                // Dropped meanwhile (reset, a new placement): the content was already shown again.
                if (this.snapshots.get(window) !== snapshot)
                    return;
                this.snapshots.delete(window);
                snapshot.actor.destroy();
                surface?.ease({ opacity: 255, duration: half, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            },
        });
    }

    /** Takes the picture away at once, the window's content shown whole. */
    private dropSnapshot(window: Meta.Window): void {
        const snapshot = this.snapshots.get(window);
        if (!snapshot)
            return;
        this.snapshots.delete(window);
        if (snapshot.timeoutId)
            GLib.source_remove(snapshot.timeoutId);
        snapshot.actor.destroy();
        this.showSurface(snapshot.surface);
    }

    private showSurface(surface: Clutter.Actor | null): void {
        if (!surface)
            return;
        surface.remove_transition('opacity');
        surface.opacity = 255;
    }

    private watch(window: Meta.Window, actor: Meta.WindowActor): void {
        if (this.watched.has(window))
            return;
        this.watched.add(window);
        const geometryChanged = (): void => this.onGeometryChanged(window, actor);
        window.connectObject(
            'position-changed', geometryChanged,
            'size-changed', geometryChanged,
            'unmanaging', () => this.forget(window),
            this);
        actor.connectObject('notify::allocation', geometryChanged, this);
    }

    private onGeometryChanged(window: Meta.Window, actor: Meta.WindowActor): void {
        const placement = this.placements.get(window);
        if (!placement) {
            const fit = this.fitted.get(window);
            if (fit && !this.workspaceTransfers.has(window))
                this.applyVisualRect(window, actor, fit);
            return;
        }

        // Mutter can deliver position and size on different frames. The transform always
        // displays the current animation pose, even when the underlying allocation changes.
        this.applyVisualRect(window, actor, placement.visual);
        const frame = this.allocatedFrame(window, actor);
        if (this.sameRect(frame, placement.requested))
            this.fadeSnapshot(window);
        if (!this.sameRect(frame, placement.requested) || (placement.destination && this.sameRect(frame, placement.destination)))
            return;
        this.animate(window, actor, placement, frame);
    }

    private waitForGeometry(window: Meta.Window, actor: Meta.WindowActor, placement: Placement, delay: number,
        acceptConstrained = false): void {
        placement.waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            placement.waitId = 0;
            const frame = this.allocatedFrame(window, actor);
            // Only advance to a temporary frame when all four edges are on the requested path.
            if (acceptConstrained || edgesBetween(placement.visual, frame, placement.requested))
                this.animate(window, actor, placement, frame, acceptConstrained);
            else
                this.waitForGeometry(window, actor, placement, LATE_GEOMETRY_MS, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    private animate(window: Meta.Window, actor: Meta.WindowActor, placement: Placement, destination: Rect,
        acceptConstrained = false): void {
        if (placement.waitId) {
            GLib.source_remove(placement.waitId);
            placement.waitId = 0;
        }
        const previous = placement.timeline;
        placement.timeline = null;
        previous?.stop();
        const origin = placement.visual;
        placement.destination = destination;
        const visualDestination = this.fitted.get(window) ?? destination;

        // Use Shell's easing duration to honor its animation and accessibility settings.
        actor.save_easing_state();
        actor.set_easing_duration(this.configuration.current.animationDuration);
        const duration = actor.get_easing_duration();
        actor.restore_easing_state();
        if (!duration) {
            this.settleFit(window, this.fitted.get(window));
            return;
        }
        if (origin.x === visualDestination.x && origin.y === visualDestination.y
            && origin.width === visualDestination.width && origin.height === visualDestination.height) {
            this.finishPlacement(window, actor, placement, destination, acceptConstrained);
            return;
        }

        const timeline = Clutter.Timeline.new_for_actor(global.stage, duration);
        timeline.set_progress_mode(Clutter.AnimationMode.LINEAR);
        placement.timeline = timeline;
        timeline.connect('new-frame', () => {
            const progress = 1 - (1 - timeline.get_progress()) ** RESIZE_EASE_OUT_EXPONENT;
            placement.visual = interpolateRect(origin, visualDestination, progress);
            this.applyVisualRect(window, actor, placement.visual);
        });
        timeline.connect('completed', () => {
            if (this.placements.get(window) !== placement || placement.timeline !== timeline)
                return;
            placement.timeline = null;
            this.finishPlacement(window, actor, placement, destination, acceptConstrained);
        });
        timeline.start();
    }

    private finishPlacement(window: Meta.Window, actor: Meta.WindowActor, placement: Placement, destination: Rect,
        acceptConstrained: boolean): void {
        const frame = this.allocatedFrame(window, actor);
        if (this.sameRect(frame, destination) && (acceptConstrained || this.sameRect(frame, placement.requested))) {
            this.settleFit(window, this.fitted.get(window));
            return;
        }
        // Keep displaying the last pose while a later client frame is still pending.
        this.waitForGeometry(window, actor, placement, LATE_GEOMETRY_MS, true);
    }

    private applyVisualRect(window: Meta.Window, actor: Meta.WindowActor, visual: Rect): void {
        const frame = this.allocatedFrame(window, actor);
        if (frame.width <= 0 || frame.height <= 0 || actor.width <= 0 || actor.height <= 0)
            return;
        actor.set_pivot_point((frame.x - actor.x) / actor.width, (frame.y - actor.y) / actor.height);
        actor.set_translation(visual.x - frame.x, visual.y - frame.y, 0);
        actor.set_scale(visual.width / frame.width, visual.height / frame.height);
        this.owned.add(window);
    }

    /** The actor can still be painting its previous buffer when Meta.Window reports a new frame. */
    private allocatedFrame(window: Meta.Window, actor: Meta.WindowActor): Rect {
        const frame = window.get_frame_rect();
        if (actor.width <= 0 || actor.height <= 0)
            return frame;
        const buffer = window.get_buffer_rect();
        return {
            x: actor.x + frame.x - buffer.x,
            y: actor.y + frame.y - buffer.y,
            width: actor.width + frame.width - buffer.width,
            height: actor.height + frame.height - buffer.height,
        };
    }

    private sameRect(a: Rect, b: Rect): boolean {
        return Math.abs(a.x - b.x) <= GEOMETRY_TOLERANCE && Math.abs(a.y - b.y) <= GEOMETRY_TOLERANCE
            && Math.abs(a.width - b.width) <= GEOMETRY_TOLERANCE && Math.abs(a.height - b.height) <= GEOMETRY_TOLERANCE;
    }

    /** Where the window currently appears on screen, including a running animation. */
    private visualRect(window: Meta.Window, actor: Meta.WindowActor): Rect {
        const frame = this.allocatedFrame(window, actor);
        const [pivotX, pivotY] = actor.get_pivot_point();
        const scaleX = actor.scale_x;
        const scaleY = actor.scale_y;
        return {
            x: frame.x + actor.translation_x + (actor.x + actor.width * pivotX - frame.x) * (1 - scaleX),
            y: frame.y + actor.translation_y + (actor.y + actor.height * pivotY - frame.y) * (1 - scaleY),
            width: frame.width * scaleX,
            height: frame.height * scaleY,
        };
    }

    private actorOf(window: Meta.Window): Meta.WindowActor | null {
        return window.get_compositor_private() as Meta.WindowActor | null;
    }
}

function edgesBetween(origin: Rect, frame: Rect, target: Rect): boolean {
    const between = (start: number, current: number, end: number): boolean =>
        current >= Math.min(start, end) && current <= Math.max(start, end);
    return between(origin.x, frame.x, target.x)
        && between(origin.y, frame.y, target.y)
        && between(origin.x + origin.width, frame.x + frame.width, target.x + target.width)
        && between(origin.y + origin.height, frame.y + frame.height, target.y + target.height);
}

/** Advance every edge together, so an edge shared by both tiles stays in place. */
function interpolateRect(from: Rect, to: Rect, progress: number): Rect {
    return {
        x: from.x + (to.x - from.x) * progress,
        y: from.y + (to.y - from.y) * progress,
        width: from.width + (to.width - from.width) * progress,
        height: from.height + (to.height - from.height) * progress,
    };
}

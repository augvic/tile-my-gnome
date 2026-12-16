import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import { LAYOUT_NAMES } from '../configuration/index.js';
import type { Configuration, LayoutName, TilingConfiguration } from '../configuration/index.js';
import type { Logger } from '../logger/index.js';
import type { WindowFilter } from '../window_filter/index.js';
import type { BoundaryResizer } from './boundary_resizer/index.js';
import type { GapApplier } from './gap_applier/index.js';
import type { Arrangement, Boundary, LayoutParams, Layouts, Rect } from './layouts/index.js';
import type { Direction, NeighborCandidate, NeighborFinder } from './neighbor_finder/index.js';
import type { TileGroup, TileGroupDefaults, TileGroups } from './tile_groups/index.js';
import type { RevealGate, WindowPlacer } from './window_placer/index.js';


export type { Direction } from './neighbor_finder/index.js';
export type { Rect } from './layouts/index.js';

/** Result of cycling a layout, for whoever wants to announce it. */
export interface LayoutChange {
    readonly monitor: number;
    readonly layout: LayoutName;
}

/** A draggable strip covering the gap between tiled windows. */
export interface ResizeHandle {
    readonly group: TileGroup;
    readonly boundary: Boundary;
    /** The gap area (including both borders) the user can grab. */
    readonly rect: Rect;
}

/** Answers, per window, whether its border should be hidden (smart gaps). */
export interface BorderVisibilityPolicy {
    isBorderHidden(window: Meta.Window): boolean;
    isTiled(window: Meta.Window): boolean;
    /** True while a new window is kept invisible until it reaches its tile. */
    isRevealPending(window: Meta.Window): boolean;
}

export type TilerListener = () => void;

const SETTLE_DELAY_MS = 250;
/** Geometry changes this soon after we placed a window are Mutter applying our request. */
const OWN_MOVE_MS = 400;
/** How often to look whether GNOME's slide between workspaces is over (GNOME tells no one). */
const SWITCH_POLL_MS = 30;
/**
 * How long GNOME animates a window into or out of maximized, fullscreen or its own half tiles (windowManager.js
 * WINDOW_ANIMATION_TIME), and a little more for its last frame.
 */
const SHELL_RESIZE_MS = 300;
/** Tolerance (px) before a window counts as having left its tile. */
const DRIFT_TOLERANCE = 2;
/**
 * Maximize requests during a new window's first moments come from Mutter/the app, not the user: until the user next
 * clicks, types or touches, in a window (the display's last user time) or in the Shell (onUserInput).
 */
const NEW_WINDOW_GRACE_MS = 1500;
const FLOAT_WIDTH = 0.6;
const FLOAT_HEIGHT = 0.7;

const MOVE_OPS = new Set<number>([
    Meta.GrabOp.MOVING,
    Meta.GrabOp.KEYBOARD_MOVING,
    Meta.GrabOp.MOVING_UNCONSTRAINED,
]);

/** Mutter's resize grab operations carry one bit per dragged edge. */
const EDGE_WEST = 4096;
const EDGE_EAST = 8192;
const EDGE_SOUTH = 16384;
const EDGE_NORTH = 32768;
/** How far (px) a boundary may be from the dragged edge and still be "that" boundary. */
const EDGE_TOLERANCE = 4;
/** Narrowest grab area for a gap handle, even with tiny gaps (px). */
const HANDLE_MIN_THICKNESS = 12;

/** One dragged edge: which boundary side it is on, where it was and where it is now. */
interface EdgeMove {
    readonly bit: number;
    readonly axis: 'x' | 'y';
    readonly side: 'before' | 'after';
    readonly to: number;
    readonly from: number;
}

/** Geometry of one group as the layout currently sees it. */
interface GroupLayout {
    readonly windows: Meta.Window[];
    readonly workArea: Rect;
    readonly area: Rect;
    readonly arrangement: Arrangement;
    readonly inner: number;
    readonly border: number;
}

const MONITOR_DIRECTION: Record<Direction, Meta.DisplayDirection> = {
    left: Meta.DisplayDirection.LEFT,
    right: Meta.DisplayDirection.RIGHT,
    up: Meta.DisplayDirection.UP,
    down: Meta.DisplayDirection.DOWN,
};

/**
 * Tiler — the tiling engine. Keeps every tileable window in its group,
 * turns each group into rectangles through the chosen layout and the gap
 * rules, and offers the operations the keybindings trigger.
 */
export class Tiler implements BorderVisibilityPolicy {
    private readonly floating = new Set<Meta.Window>();
    private readonly forcedTiled = new Set<Meta.Window>();
    private readonly raisedByUs = new Set<Meta.Window>();
    private readonly grabbed = new Set<Meta.Window>();
    /** New windows, with when they appeared, in the display's time (that of the user's input). */
    private readonly newcomers = new Map<Meta.Window, number>();
    /** Where each tiled window was last put, and when (monotonic µs). */
    private readonly placed = new Map<Meta.Window, { readonly rect: Rect; readonly at: number; reached: boolean }>();
    private readonly dirty = new Set<TileGroup>();
    /** Groups whose next arrangement glides even mid-drag (a Grid switched rows/columns). */
    private readonly glideOnce = new Set<TileGroup>();
    private readonly listeners: TilerListener[] = [];
    private readonly timeoutIds = new Set<number>();
    /** Windows GNOME is animating to a new size of its own, with when that ends (monotonic microseconds). */
    private readonly shellResizing = new Map<Meta.Window, number>();
    /** Pixels at the top of a monitor's work area the top bar covers, drawn lower than the room it takes. */
    private topInset: (monitor: number) => number = () => 0;
    /** True while GNOME slides between workspaces: nothing is arranged until it is done. */
    private switching: () => boolean = () => false;
    /** A look whether the slide between workspaces is over is due. */
    private switchPoll = false;
    /** Tracked windows that are maximized now, to tell when one is unmaximized. */
    private readonly maximized = new Set<Meta.Window>();
    private idleId = 0;
    private lastFocused: Meta.Window | null = null;
    /** The tiled window whose edge the user is dragging with the mouse, if any. */
    private resizing: { readonly window: Meta.Window; readonly operation: number } | null = null;
    /** The group whose gap handle the user is dragging, if any. */
    private handleDrag: TileGroup | null = null;

    constructor(
        private readonly configuration: Configuration,
        private readonly filter: WindowFilter,
        private readonly groups: TileGroups,
        private readonly layouts: Layouts,
        private readonly gaps: GapApplier,
        private readonly placer: WindowPlacer,
        private readonly neighbors: NeighborFinder,
        private readonly resizer: BoundaryResizer,
        private readonly logger: Logger,
    ) {
        this.placer.onRevealed(() => this.notify());
    }

    // ── Lifecycle ────────────────────────────────────────────────────────

    adopt(windows: readonly Meta.Window[]): void {
        this.lastFocused = global.display.get_focus_window();
        for (const window of windows)
            this.trackWindow(window, false);
    }

    /**
     * The user clicked, typed or touched: what new windows do next (being maximized, say) is the user's doing, no
     * longer the app's own as it opens, and is kept.
     */
    onUserInput(): void {
        this.newcomers.clear();
    }

    /**
     * Still opening, its own maximize the app's: no input from the user since it appeared. Mutter hands a window's
     * clicks and keys (its maximize button, Super+Up) to it without the Shell's stage seeing them, but it records when
     * the user last did something, in any window.
     */
    private isNewcomer(window: Meta.Window): boolean {
        const appeared = this.newcomers.get(window);
        return appeared !== undefined && global.display.get_last_user_time() <= appeared;
    }

    /**
     * Holds arrangements back while GNOME slides between workspaces (see WorkspaceSwitch): a window resized under the
     * slide froze it halfway. The workspace slid to only looks arranged meanwhile (previewGroup); the one left behind
     * waits; both are arranged as soon as the slide is over.
     */
    setSwitchGate(switching: () => boolean): void {
        this.switching = switching;
    }

    /** Where the top bar covers the top of the work area; the groups are arranged again when it changes. */
    setTopInset(inset: (monitor: number) => number): void {
        this.topInset = inset;
    }

    onChanged(listener: TilerListener): void {
        this.listeners.push(listener);
    }

    destroy(): void {
        if (this.idleId)
            GLib.source_remove(this.idleId);
        this.idleId = 0;
        for (const id of this.timeoutIds)
            GLib.source_remove(id);
        this.timeoutIds.clear();
        this.switchPoll = false;
        this.shellResizing.clear();
        this.maximized.clear();
        for (const window of this.raisedByUs) {
            if (window.is_above())
                window.unmake_above();
        }
        this.raisedByUs.clear();
        this.floating.clear();
        this.forcedTiled.clear();
        this.grabbed.clear();
        this.newcomers.clear();
        this.dirty.clear();
        this.glideOnce.clear();
        this.groups.clear();
        this.resizing = null;
        this.handleDrag = null;
        this.placed.clear();
        this.placer.destroy();
        this.listeners.length = 0;
    }

    // ── Window lifecycle (called by the shell events adapter) ────────────

    trackWindow(window: Meta.Window, isNew = true): void {
        if (window.is_maximized())
            this.maximized.add(window);
        if (this.groups.has(window) || this.floating.has(window))
            return;
        if (!this.filter.isTileable(window) && !this.forcedTiled.has(window))
            return;
        const group = this.targetGroup(window);
        if (!group)
            return;

        const config = this.config;
        if (config.tilingEnabled)
            this.placer.prepare(window);
        this.groups.insert(window, group, this.insertionIndex(group, config));
        this.scheduleArrange(group);
        this.scheduleArrange(group, SETTLE_DELAY_MS);
        if (isNew) {
            this.newcomers.set(window, global.display.get_current_time_roundtrip());
            this.later(NEW_WINDOW_GRACE_MS, () => this.newcomers.delete(window));
        }

        if (isNew && config.focusNewWindows && !window.minimized)
            window.activate(global.get_current_time());
    }

    /**
     * Called as soon as a window is created, before GNOME shows it: windows
     * likely to be tiled stay invisible until they sit in their tile.
     */
    prepareNewWindow(window: Meta.Window): void {
        const config = this.config;
        if (!config.tilingEnabled || !config.animationsEnabled)
            return;
        if (window.get_window_type() !== Meta.WindowType.NORMAL || window.get_transient_for() !== null || window.minimized)
            return;
        this.placer.hideUntilPlaced(window);
    }

    /** A prepared window that did not end up in the layout appears where it is, once ready. */
    revealIfUntiled(window: Meta.Window): void {
        if (!this.groups.has(window))
            this.placer.revealInPlace(window);
    }

    /** Hidden new windows also wait for this (their border) before showing. */
    setRevealGate(gate: RevealGate): void {
        this.placer.setRevealGate(gate);
    }

    untrackWindow(window: Meta.Window): void {
        this.maximized.delete(window);
        this.shellResizing.delete(window);
        const group = this.groups.remove(window);
        this.floating.delete(window);
        this.forcedTiled.delete(window);
        this.raisedByUs.delete(window);
        this.grabbed.delete(window);
        this.newcomers.delete(window);
        this.placed.delete(window);
        this.placer.forget(window);
        if (this.resizing?.window === window)
            this.resizing = null;
        if (this.lastFocused === window)
            this.lastFocused = null;
        if (group) {
            this.resizer.trim(group);
            this.scheduleArrange(group);
        }
        this.notify();
    }

    /** Workspace, monitor, minimized, maximized or fullscreen changed. */
    syncWindow(window: Meta.Window): void {
        const unmaximized = this.maximized.delete(window) && !window.is_maximized();
        if (window.is_maximized())
            this.maximized.add(window);
        this.syncWindowState(window);
        if (unmaximized)
            this.returnToTile(window);
    }

    /**
     * An unmaximized tiled window goes straight back to its tile, while GNOME is still unmaximizing it: GNOME then
     * animates it once, from the whole screen into its tile. Left to GNOME, it went to the size it had before it was
     * placed (smaller, and elsewhere, when that filled the screen), and only then to its tile, a second move.
     */
    private returnToTile(window: Meta.Window): void {
        if (!this.config.tilingEnabled || this.grabbed.has(window) || window.minimized || window.is_fullscreen() || window.is_maximized())
            return;
        const group = this.groups.groupOf(window);
        const layout = group && this.layoutOf(group);
        const cell = layout?.arrangement.cells[layout.windows.indexOf(window)];
        if (!layout || !cell)
            return;
        const tile = this.gaps.windowRect(cell, layout.inner, layout.border);
        const rect = this.placer.tilePlacement(window, tile, layout.workArea).frame;
        this.placed.set(window, { rect, at: GLib.get_monotonic_time(), reached: false });
        window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
    }

    private syncWindowState(window: Meta.Window): void {
        const current = this.groups.groupOf(window);
        if (!current) {
            this.placer.releaseTile(window);
            this.trackWindow(window, false);
            return;
        }
        if (!this.filter.isTileable(window) && !this.forcedTiled.has(window)) {
            this.groups.remove(window);
            this.placed.delete(window);
            this.placer.releaseTile(window);
            this.scheduleArrange(current);
            return;
        }
        const target = this.targetGroup(window);
        const canAnimateTransfer = this.config.tilingEnabled && target && !this.grabbed.has(window)
            && !window.minimized && !window.is_fullscreen() && !window.is_maximized();
        if (target && target !== current) {
            if (canAnimateTransfer && target.workspace !== current.workspace && this.placer.rememberWorkspaceOrigin(window))
                this.newcomers.delete(window);
            this.groups.insert(window, target, target.windows.length);
            this.scheduleArrange(target);
        }
        if (!target)
            this.groups.remove(window);
        if (!target || !this.config.tilingEnabled || window.minimized || window.is_fullscreen() || window.is_maximized()) {
            this.placed.delete(window);
            this.placer.releaseTile(window);
        }
        this.scheduleArrange(current);
    }

    onFocusChanged(window: Meta.Window | null): void {
        if (window && this.filter.isManageable(window))
            this.lastFocused = window;
    }

    beginGrab(window: Meta.Window, operation: number): void {
        if (!this.groups.has(window))
            return;
        this.grabbed.add(window);
        this.placer.releaseTile(window, false);
        if (this.edgesOf(operation) !== 0)
            this.resizing = { window, operation };
    }

    /**
     * A window moved or resized. While its edge is dragged its neighbors
     * follow live; otherwise, if the *app* moved/resized a tiled window on
     * its own (Electron apps do this right after opening), it goes back to
     * its tile.
     */
    onWindowGeometryChanged(window: Meta.Window): void {
        const resizing = this.resizing;
        const group = this.groups.groupOf(window);
        if (!group)
            return;
        if (resizing?.window === window) {
            if (this.applyEdgeDrag(group, window, resizing.operation))
                this.scheduleArrange(group);
            return;
        }
        if (this.grabbed.has(window) || !this.config.tilingEnabled)
            return;
        if (window.minimized || window.is_maximized() || window.is_fullscreen())
            return;

        const placed = this.placed.get(window);
        if (!placed)
            return;
        const frame = window.get_frame_rect();
        const drift = Math.max(
            Math.abs(frame.x - placed.rect.x), Math.abs(frame.y - placed.rect.y),
            Math.abs(frame.width - placed.rect.width), Math.abs(frame.height - placed.rect.height));
        if (drift <= DRIFT_TOLERANCE) {
            // Mutter finished applying our request: from now on, any change is the app's.
            placed.reached = true;
            return;
        }
        // Until our own request has landed, intermediate geometry is expected.
        if (!placed.reached && GLib.get_monotonic_time() - placed.at < OWN_MOVE_MS * 1000)
            return;
        this.placed.delete(window);
        this.scheduleArrange(group);
    }

    endGrab(window: Meta.Window, operation: number): void {
        const group = this.groups.groupOf(window);
        if (this.resizing?.window === window) {
            if (group)
                this.applyEdgeDrag(group, window, this.resizing.operation);
            this.resizing = null;
        }
        this.grabbed.delete(window);
        if (!group)
            return;

        if (MOVE_OPS.has(operation) && this.config.dragToSwap) {
            const [pointerX, pointerY] = global.get_pointer();
            const target = this.tiledWindowAt(pointerX, pointerY, window);
            if (target) {
                const targetGroup = this.groups.groupOf(target);
                this.groups.swap(window, target);
                if (targetGroup)
                    this.scheduleArrange(targetGroup);
            }
        }
        this.scheduleArrangeWorkspace(group.workspace);
    }

    // ── Arrangement ──────────────────────────────────────────────────────

    arrangeAll(): void {
        for (const group of this.groups.all())
            this.scheduleArrange(group);
    }

    arrangeActiveWorkspace(): void {
        const workspace = global.workspace_manager.get_active_workspace();
        if (this.config.tilingEnabled)
            this.placer.restoreWorkspaceOrigins(workspace);
        this.scheduleArrangeWorkspace(workspace);
    }

    pruneWorkspaces(): void {
        const manager = global.workspace_manager;
        const existing: Meta.Workspace[] = [];
        for (let i = 0; i < manager.get_n_workspaces(); i++) {
            const workspace = manager.get_workspace_by_index(i);
            if (workspace)
                existing.push(workspace);
        }
        this.groups.prune(existing);
        for (const window of this.allWindows())
            this.syncWindow(window);
    }

    applyConfiguration(config: TilingConfiguration, key: string): void {
        switch (key) {
        case 'default-layout':
            for (const group of this.groups.all())
                group.layout = config.defaultLayout;
            break;
        case 'master-ratio':
            for (const group of this.groups.all())
                group.masterRatio = config.masterRatio;
            break;
        case 'dwindle-split-ratio':
            for (const group of this.groups.all())
                group.splits.length = 0;
            break;
        case 'floating-apps':
        case 'float-dialogs':
        case 'tiling-enabled':
            for (const window of this.allWindows()) {
                this.syncWindow(window);
                if (!config.tilingEnabled)
                    this.placer.revealInPlace(window);
            }
            break;
        }
        this.arrangeAll();
    }

    // ── Queries ──────────────────────────────────────────────────────────

    isTiled(window: Meta.Window): boolean {
        return this.groups.has(window);
    }

    isRevealPending(window: Meta.Window): boolean {
        return this.placer.isHidden(window);
    }

    isBorderHidden(window: Meta.Window): boolean {
        const group = this.groups.groupOf(window);
        if (!group || !this.config.smartGaps || !this.config.tilingEnabled)
            return false;
        return this.visibleWindows(group).length === 1;
    }

    /** Gap handles for every resizable line on the active workspace. */
    resizeHandles(): ResizeHandle[] {
        if (!this.config.tilingEnabled)
            return [];
        const handles: ResizeHandle[] = [];
        for (const group of this.groups.forWorkspace(global.workspace_manager.get_active_workspace())) {
            const layout = this.layoutOf(group);
            if (!layout)
                continue;
            const thickness = Math.max(HANDLE_MIN_THICKNESS, layout.inner + 2 * layout.border);
            const inset = Math.floor(layout.inner / 2) + layout.border;
            for (const boundary of layout.arrangement.boundaries) {
                const cells = [...boundary.before, ...boundary.after]
                    .map(index => layout.arrangement.cells[index])
                    .filter((cell): cell is Rect => cell !== undefined);
                if (cells.length === 0)
                    continue;
                if (boundary.axis === 'x') {
                    const top = Math.min(...cells.map(cell => cell.y)) + inset;
                    const bottom = Math.max(...cells.map(cell => cell.y + cell.height)) - inset;
                    handles.push({
                        group, boundary,
                        rect: { x: Math.round(boundary.position - thickness / 2), y: top, width: thickness, height: bottom - top },
                    });
                } else {
                    const left = Math.min(...cells.map(cell => cell.x)) + inset;
                    const right = Math.max(...cells.map(cell => cell.x + cell.width)) - inset;
                    handles.push({
                        group, boundary,
                        rect: { x: left, y: Math.round(boundary.position - thickness / 2), width: right - left, height: thickness },
                    });
                }
            }
        }
        return handles;
    }

    beginHandleDrag(handle: ResizeHandle): void {
        this.handleDrag = handle.group;
    }

    /** Moves the handle's line to `position` (stage coordinate along its axis). */
    dragHandle(handle: ResizeHandle, position: number): void {
        this.moveBoundary(handle.group, handle.boundary, position);
        this.scheduleArrange(handle.group);
    }

    endHandleDrag(): void {
        const group = this.handleDrag;
        this.handleDrag = null;
        if (group)
            this.scheduleArrange(group);
    }

    // ── Operations (called by actions) ───────────────────────────────────

    focusDirection(direction: Direction): void {
        const focused = global.display.get_focus_window();
        const candidates = this.visibleManageableWindows().filter(window => window !== focused);
        if (!focused) {
            candidates[0]?.activate(global.get_current_time());
            return;
        }
        const target = this.neighbors.find(this.frameOf(focused), this.asCandidates(candidates), direction);
        target?.activate(global.get_current_time());
    }

    swapDirection(direction: Direction): void {
        const focused = global.display.get_focus_window();
        if (!focused || !this.groups.has(focused))
            return;

        const tiled = this.groups.forWorkspace(global.workspace_manager.get_active_workspace())
            .flatMap(group => this.visibleWindows(group))
            .filter(window => window !== focused);
        const target = this.neighbors.find(this.frameOf(focused), this.asCandidates(tiled), direction);

        if (target) {
            const before = this.groups.groupOf(focused);
            const after = this.groups.groupOf(target);
            this.groups.swap(focused, target);
            if (before)
                this.scheduleArrange(before);
            if (after)
                this.scheduleArrange(after);
            return;
        }

        const monitor = global.display.get_monitor_neighbor_index(focused.get_monitor(), MONITOR_DIRECTION[direction]);
        if (monitor >= 0)
            focused.move_to_monitor(monitor);
    }

    toggleFloating(): void {
        const window = global.display.get_focus_window();
        if (!window || !this.filter.isManageable(window))
            return;

        const group = this.groups.groupOf(window);
        if (group) {
            this.placer.cancelWorkspaceTransfer(window);
            this.groups.remove(window);
            this.forcedTiled.delete(window);
            this.floating.add(window);
            if (!window.is_above()) {
                window.make_above();
                this.raisedByUs.add(window);
            }
            this.placer.float(window, this.centeredRect(window));
            this.scheduleArrange(group);
        } else {
            this.returnToLayout(window);
        }
        this.notify();
    }

    /**
     * Rearranges the active workspace ("Rearrange layout"): windows taken out
     * of the layout come back and sizes changed with the mouse or keyboard go
     * back to the defaults, within the layout each monitor is using.
     */
    resetActiveWorkspace(): void {
        const workspace = global.workspace_manager.get_active_workspace();
        for (const window of [...this.floating]) {
            if (window.get_workspace() === workspace && !window.minimized)
                this.returnToLayout(window);
        }
        const config = this.config;
        // Each monitor keeps the layout it is using; only its sizes start over.
        for (const group of this.groups.forWorkspace(workspace)) {
            group.masterRatio = config.masterRatio;
            group.splits.length = 0;
            group.weights.length = 0;
            group.grid = null;
            this.scheduleArrange(group);
        }
        this.notify();
    }

    /** Puts a window the user took out of the layout back in. */
    private returnToLayout(window: Meta.Window): void {
        this.floating.delete(window);
        if (this.raisedByUs.delete(window) && window.is_above())
            window.unmake_above();
        if (!this.filter.isTileable(window))
            this.forcedTiled.add(window);
        this.trackWindow(window, false);
    }

    promoteMaster(): void {
        const window = global.display.get_focus_window();
        const group = window ? this.groups.groupOf(window) : undefined;
        if (!window || !group)
            return;
        const index = group.windows.indexOf(window);
        if (index > 0) {
            this.groups.move(window, 0);
        } else {
            const second = group.windows[1];
            if (second)
                this.groups.swap(window, second);
        }
        this.scheduleArrange(group);
    }

    /**
     * Grows (delta > 0) or shrinks the focused tiled window by moving its
     * nearest side-by-side boundary (or, failing that, a stacked one).
     * `delta` is a share of the screen, e.g. 0.05.
     */
    resizeFocused(delta: number): void {
        const window = global.display.get_focus_window();
        const group = window ? this.groups.groupOf(window) : undefined;
        if (!window || !group)
            return;
        const layout = this.layoutOf(group);
        const index = layout ? layout.windows.indexOf(window) : -1;
        if (!layout || index < 0)
            return;

        for (const axis of ['x', 'y'] as const) {
            const span = axis === 'x' ? layout.area.width : layout.area.height;
            const grow = layout.arrangement.boundaries.find(b => b.axis === axis && b.before.includes(index));
            const shrink = layout.arrangement.boundaries.find(b => b.axis === axis && b.after.includes(index));
            const boundary = grow ?? shrink;
            if (!boundary)
                continue;
            const direction = grow ? 1 : -1;
            this.moveBoundary(group, boundary, boundary.position + direction * delta * span);
            this.scheduleArrange(group);
            return;
        }
    }

    cycleLayout(): LayoutChange | null {
        const group = this.currentGroup();
        if (!group)
            return null;
        group.layout = this.layouts.next(group.layout, LAYOUT_NAMES);
        this.scheduleArrange(group);
        return { monitor: group.monitor, layout: group.layout };
    }

    // ── Internals ────────────────────────────────────────────────────────

    private get config(): TilingConfiguration {
        return this.configuration.current;
    }

    private get defaults(): TileGroupDefaults {
        const config = this.config;
        return {
            layout: config.defaultLayout,
            masterRatio: config.masterRatio,
        };
    }

    private targetGroup(window: Meta.Window): TileGroup | null {
        const workspace = window.get_workspace();
        const monitor = window.get_monitor();
        if (!workspace || monitor < 0 || window.is_on_all_workspaces())
            return null;
        return this.groups.get(workspace, monitor, this.defaults);
    }

    private currentGroup(): TileGroup | null {
        const focused = global.display.get_focus_window();
        const focusedGroup = focused ? this.groups.groupOf(focused) : undefined;
        if (focusedGroup)
            return focusedGroup;
        const workspace = global.workspace_manager.get_active_workspace();
        const monitor = focused ? focused.get_monitor() : global.display.get_current_monitor();
        return monitor >= 0 ? this.groups.get(workspace, monitor, this.defaults) : null;
    }

    private insertionIndex(group: TileGroup, config: TilingConfiguration): number {
        if (group.layout === 'master' && config.newWindowIsMaster)
            return 0;
        switch (config.newWindowPosition) {
        case 'start':
            return 0;
        case 'end':
            return group.windows.length;
        case 'after-focused': {
            const index = this.lastFocused ? group.windows.indexOf(this.lastFocused) : -1;
            return index >= 0 ? index + 1 : group.windows.length;
        }
        }
    }

    private visibleWindows(group: TileGroup): Meta.Window[] {
        return group.windows.filter(window => !window.minimized && !window.is_fullscreen() && !window.is_maximized());
    }

    private visibleManageableWindows(): Meta.Window[] {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display
            .sort_windows_by_stacking(workspace.list_windows())
            .reverse()
            .filter(window => !window.minimized && window.showing_on_its_workspace() && this.filter.isManageable(window));
    }

    private tiledWindowAt(x: number, y: number, except: Meta.Window): Meta.Window | null {
        const workspace = except.get_workspace();
        if (!workspace)
            return null;
        const tiled = this.groups.forWorkspace(workspace)
            .flatMap(group => this.visibleWindows(group))
            .filter(window => window !== except);
        const topFirst = global.display.sort_windows_by_stacking(tiled).reverse();
        return topFirst.find(window => {
            const frame = this.frameOf(window);
            return x >= frame.x && x < frame.x + frame.width && y >= frame.y && y < frame.y + frame.height;
        }) ?? null;
    }

    private allWindows(): Meta.Window[] {
        return global.get_window_actors()
            .map(actor => actor.get_meta_window())
            .filter((window): window is Meta.Window => window !== null);
    }

    private frameOf(window: Meta.Window): Rect {
        const frame = this.placer.fittedTile(window) ?? window.get_frame_rect();
        return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
    }

    private asCandidates(windows: readonly Meta.Window[]): NeighborCandidate<Meta.Window>[] {
        return windows.map(window => ({ item: window, rect: this.frameOf(window) }));
    }

    private centeredRect(window: Meta.Window): Rect {
        const area = window.get_work_area_current_monitor();
        const width = Math.round(area.width * FLOAT_WIDTH);
        const height = Math.round(area.height * FLOAT_HEIGHT);
        return {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y + Math.round((area.height - height) / 2),
            width,
            height,
        };
    }

    private scheduleArrangeWorkspace(workspace: Meta.Workspace): void {
        for (const group of this.groups.forWorkspace(workspace))
            this.scheduleArrange(group);
    }

    private later(delayMs: number, callback: () => void): void {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this.timeoutIds.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this.timeoutIds.add(id);
    }

    /** Coalesces arrangement requests: many events, one pass per group. */
    private scheduleArrange(group: TileGroup, delayMs = 0): void {
        if (delayMs > 0) {
            this.later(delayMs, () => this.scheduleArrange(group));
            return;
        }
        this.dirty.add(group);
        if (this.idleId)
            return;
        this.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.idleId = 0;
            this.flush();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * GNOME is animating the window to a new size of its own (maximizing, unmaximizing, fullscreen): its group is
     * arranged once that is over. Placing a window stops GNOME's easing of its transform, which then snaps it to its
     * end before the tiler's own glide starts: the window seemed to stall halfway.
     */
    holdForShellResize(window: Meta.Window): void {
        this.shellResizing.set(window, GLib.get_monotonic_time() + SHELL_RESIZE_MS * 1000);
    }

    /** How long, in milliseconds, GNOME still animates one of the group's windows; 0 when none. */
    private shellResizeLeft(group: TileGroup): number {
        const now = GLib.get_monotonic_time();
        let left = 0;
        for (const [window, end] of this.shellResizing) {
            if (end <= now) {
                this.shellResizing.delete(window);
                continue;
            }
            if (group.windows.includes(window))
                left = Math.max(left, Math.ceil((end - now) / 1000));
        }
        return left;
    }

    private flush(): void {
        // Kept, and looked at again shortly, until the slide is over.
        if (this.switching()) {
            const active = global.workspace_manager.get_active_workspace();
            for (const group of this.dirty) {
                if (group.workspace === active)
                    this.previewGroup(group);
            }
            if (!this.switchPoll) {
                this.switchPoll = true;
                this.later(SWITCH_POLL_MS, () => {
                    this.switchPoll = false;
                    const group = this.dirty.values().next().value;
                    if (group)
                        this.scheduleArrange(group);
                });
            }
            return;
        }
        const groups = [...this.dirty];
        this.dirty.clear();
        for (const group of groups) {
            const wait = this.shellResizeLeft(group);
            if (wait > 0) {
                this.scheduleArrange(group, wait);
                continue;
            }
            try {
                this.arrange(group);
            } catch (error) {
                this.logger.error('Failed to arrange windows', error);
            }
        }
        this.notify();
    }

    /** Runs the group's layout without moving anything. */
    private layoutOf(group: TileGroup): GroupLayout | null {
        const config = this.config;
        if (group.monitor >= global.display.get_n_monitors())
            return null;
        const windows = this.visibleWindows(group);
        if (windows.length === 0)
            return null;

        const sole = config.smartGaps && windows.length === 1;
        const inner = sole ? 0 : config.gapsInner;
        const outer = sole ? 0 : config.gapsOuter;
        const border = config.borderEnabled && !sole ? config.borderSize : 0;

        const workArea = group.workspace.get_work_area_for_monitor(group.monitor);
        // The gaps are counted from the top bar as it is drawn, which may be lower than the room it takes.
        const inset = Math.min(this.topInset(group.monitor), workArea.height);
        const area = this.gaps.layoutArea(
            { x: workArea.x, y: workArea.y + inset, width: workArea.width, height: workArea.height - inset }, outer, inner);
        const arrangement = this.layouts.arrange(group.layout, area, windows.length, this.paramsFor(group, config));
        return { windows, workArea, area, arrangement, inner, border };
    }

    private arrange(group: TileGroup): void {
        const config = this.config;
        if (!config.tilingEnabled)
            return;
        for (const window of group.windows) {
            if (this.isNewcomer(window))
                this.placer.prepare(window);
        }
        const layout = this.layoutOf(group);
        if (!layout)
            return;

        // Glide into place while the window is visible. During an edge drag,
        // the layout normally follows the mouse directly.
        // After a Grid switched between rows and columns, the other windows glide to the
        // new alignment once, even while the user keeps dragging.
        const glide = this.glideOnce.delete(group);
        const liveResize = this.handleDrag === group
            || (this.resizing !== null && this.groups.groupOf(this.resizing.window) === group);
        layout.windows.forEach((window, index) => {
            const cell = layout.arrangement.cells[index];
            if (!cell || this.grabbed.has(window))
                return;
            const tile = this.gaps.windowRect(cell, layout.inner, layout.border);
            const placement = this.placer.tilePlacement(window, tile, layout.workArea);
            const rect = placement.frame;
            const previous = this.placed.get(window)?.rect;
            const frame = window.get_frame_rect();
            const moving = !previous || previous.x !== rect.x || previous.y !== rect.y
                || previous.width !== rect.width || previous.height !== rect.height
                || frame.x !== rect.x || frame.y !== rect.y || frame.width !== rect.width || frame.height !== rect.height;
            if (moving) {
                this.placed.set(window, { rect, at: GLib.get_monotonic_time(), reached: false });
                // Changes during OWN_MOVE_MS are ignored as "ours"; look once more afterwards
                // in case the app resized itself meanwhile.
                this.later(OWN_MOVE_MS + 20, () => this.onWindowGeometryChanged(window));
            }
            this.placer.placeTile(window, placement, glide || !liveResize);
        });

        if (group.layout === 'monocle') {
            const focused = global.display.get_focus_window();
            if (focused && layout.windows.includes(focused))
                focused.raise();
        }
    }

    /**
     * Shows a group's windows gliding into their tiles with transforms alone: the moved window and its new neighbors
     * take their places while the slide runs, and arrange places them for real, where they already look to be.
     */
    private previewGroup(group: TileGroup): void {
        if (!this.config.tilingEnabled)
            return;
        const layout = this.layoutOf(group);
        if (!layout)
            return;
        layout.windows.forEach((window, index) => {
            const cell = layout.arrangement.cells[index];
            if (!cell || this.grabbed.has(window))
                return;
            const tile = this.gaps.windowRect(cell, layout.inner, layout.border);
            this.placer.previewTile(window, this.placer.tilePlacement(window, tile, layout.workArea));
        });
    }

    /** Moves one line of a group's layout (see BoundaryResizer). */
    private moveBoundary(group: TileGroup, boundary: Boundary, position: number): void {
        if (this.resizer.moveTo(group, boundary, position))
            this.glideOnce.add(group);
    }

    /** Which edges a grab operation drags (0 for moves). */
    private edgesOf(operation: number): number {
        return operation & (EDGE_WEST | EDGE_EAST | EDGE_SOUTH | EDGE_NORTH);
    }

    /**
     * Turns the dragged window's current edges into new positions for the
     * boundaries they sit on. Returns whether anything changed.
     */
    private applyEdgeDrag(group: TileGroup, window: Meta.Window, operation: number): boolean {
        const layout = this.layoutOf(group);
        const index = layout ? layout.windows.indexOf(window) : -1;
        const cell = layout?.arrangement.cells[index];
        if (!layout || index < 0 || !cell)
            return false;

        // Where the window's cell edges are now, given where the user dragged its frame.
        const dragged = this.gaps.cellRect(this.frameOf(window), layout.inner, layout.border);
        const edges = this.edgesOf(operation);
        const moves: readonly EdgeMove[] = [
            { bit: EDGE_EAST, axis: 'x', side: 'before', to: dragged.x + dragged.width, from: cell.x + cell.width },
            { bit: EDGE_WEST, axis: 'x', side: 'after', to: dragged.x, from: cell.x },
            { bit: EDGE_SOUTH, axis: 'y', side: 'before', to: dragged.y + dragged.height, from: cell.y + cell.height },
            { bit: EDGE_NORTH, axis: 'y', side: 'after', to: dragged.y, from: cell.y },
        ];

        let changed = false;
        for (const move of moves) {
            if ((edges & move.bit) === 0)
                continue;
            const boundary = this.closestBoundary(layout.arrangement.boundaries, index, move);
            if (boundary) {
                this.moveBoundary(group, boundary, move.to);
                changed = true;
            }
        }
        return changed;
    }

    private closestBoundary(boundaries: readonly Boundary[], index: number, move: EdgeMove): Boundary | null {
        let best: Boundary | null = null;
        for (const boundary of boundaries) {
            if (boundary.axis !== move.axis || !boundary[move.side].includes(index))
                continue;
            const distance = Math.abs(boundary.position - move.from);
            if (distance <= EDGE_TOLERANCE && (!best || distance < Math.abs(best.position - move.from)))
                best = boundary;
        }
        return best;
    }

    private paramsFor(group: TileGroup, config: TilingConfiguration): LayoutParams {
        return {
            masterRatio: group.masterRatio,
            splits: group.splits,
            defaultSplit: config.dwindleSplitRatio,
            weights: group.weights,
            masterCount: config.masterCount,
            masterOrientation: config.masterOrientation,
            splitWidthMultiplier: config.dwindleSplitWidthMultiplier,
            grid: group.grid,
        };
    }

    private notify(): void {
        for (const listener of this.listeners) {
            try {
                listener();
            } catch (error) {
                this.logger.error('Tiler listener failed', error);
            }
        }
    }
}

export { BoundaryResizer } from './boundary_resizer/index.js';
export { GapApplier } from './gap_applier/index.js';
export { Columns, Dwindle, Grid, Layouts, Master, Monocle, WeightedSplit } from './layouts/index.js';
export { NeighborFinder } from './neighbor_finder/index.js';
export { TileGroups } from './tile_groups/index.js';
export { WindowAnimator, WindowPlacer, WindowReveal } from './window_placer/index.js';
export type { RevealGate } from './window_placer/index.js';

import { Extension, InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    CloseWindow, CycleLayout, FocusDirection, PromoteMaster, ResizeRatio,
    Retile, SwapDirection, ToggleFloating, ToggleTiling,
} from './actions/index.js';
import { BorderPainter } from './border_painter/index.js';
import { Configuration } from './configuration/index.js';
import { GradientParser } from './gradient_parser/index.js';
import { Keybindings } from './keybindings/index.js';
import { LayoutIndicator } from './layout_indicator/index.js';
import { PanelIndicator } from './panel_indicator/index.js';
import { Logger } from './logger/index.js';
import { ResizeHandles } from './resize_handles/index.js';
import { ShellEvents } from './shell_events/index.js';
import { TopBarInset } from './top_bar_inset/index.js';
import { Translator, useTranslator } from './translator/index.js';
import { WindowCapture } from './window_capture/index.js';
import {
    BoundaryResizer, Columns, Dwindle, GapApplier, Grid, Layouts, Master, Monocle,
    NeighborFinder, TileGroups, Tiler, WeightedSplit, WindowAnimator, WindowPlacer, WindowReveal,
} from './tiler/index.js';
import { CornerDetector, GradientAnimator, WindowDecorations } from './window_decorations/index.js';
import { WindowFilter } from './window_filter/index.js';
import { WorkspaceSwitch } from './workspace_switch/index.js';

/** Everything `enable()` builds, kept so `disable()` can take it apart in reverse. */
interface Runtime {
    readonly configuration: Configuration;
    readonly tiler: Tiler;
    readonly decorations: WindowDecorations;
    readonly indicator: LayoutIndicator;
    readonly events: ShellEvents;
    readonly handles: ResizeHandles;
    readonly panel: PanelIndicator;
    readonly keybindings: Keybindings;
    readonly topBarInset: TopBarInset;
}

/**
 * Composition root of the shell runtime: the one place where every
 * component is constructed and wired, in dependency order.
 */
export default class TileMyGnomeExtension extends Extension {
    private runtime: Runtime | null = null;

    override enable(): void {
        // Texts follow the user's language (locale/<lang>/LC_MESSAGES/tile-my-gnome.mo).
        this.initTranslations();
        // Configuration
        const logger = new Logger('tile-my-gnome');
        const settings = this.getSettings();
        const configuration = new Configuration(settings, new GradientParser(), logger);
        const translator = new Translator(`${this.path}/locale`, 'tile-my-gnome');
        translator.setLanguage(configuration.current.language);
        useTranslator(translator);

        // Infrastructure
        const filter = new WindowFilter(configuration);
        const indicator = new LayoutIndicator();
        const capture = new WindowCapture();
        const reveal = new WindowReveal(configuration, capture, new InjectionManager());
        const animator = new WindowAnimator(configuration, new InjectionManager());

        // Domain
        const weightedSplit = new WeightedSplit();
        const tiler = new Tiler(
            configuration,
            filter,
            new TileGroups(),
            new Layouts(new Dwindle(), new Master(weightedSplit), new Grid(), new Columns(weightedSplit), new Monocle()),
            new GapApplier(),
            new WindowPlacer(animator, reveal),
            new NeighborFinder(),
            new BoundaryResizer(),
            logger);
        const decorations = new WindowDecorations(
            configuration, filter, tiler, new BorderPainter(), new CornerDetector(capture), new GradientAnimator(), logger);

        // Actions
        const actions = {
            closeWindow: new CloseWindow(),
            focusDirection: new FocusDirection(tiler),
            swapDirection: new SwapDirection(tiler),
            toggleFloating: new ToggleFloating(tiler),
            cycleLayout: new CycleLayout(tiler, indicator),
            promoteMaster: new PromoteMaster(tiler),
            resizeRatio: new ResizeRatio(tiler, configuration),
            toggleTiling: new ToggleTiling(configuration),
            retile: new Retile(tiler),
        };

        // Adapters
        const events = new ShellEvents(tiler, decorations, logger);
        const keybindings = new Keybindings(settings, actions, logger);
        const handles = new ResizeHandles(tiler, logger);
        const panel = new PanelIndicator(configuration, this, `${this.path}/icons/tile-my-gnome-symbolic.svg`, this.uuid);

        const topBarInset = new TopBarInset();
        const workspaceSwitch = new WorkspaceSwitch();

        // Wiring
        tiler.setRevealGate(decorations);
        tiler.setTopInset(monitor => topBarInset.for(monitor));
        tiler.setSwitchGate(() => workspaceSwitch.inProgress);
        tiler.onChanged(() => {
            decorations.refreshAll();
            handles.refresh();
        });
        configuration.onChanged((config, key) => {
            tiler.applyConfiguration(config, key);
            decorations.applyConfiguration(config, key);
            if (key === 'tiling-enabled' || key === 'show-panel-icon')
                panel.sync(config);
            if (key === 'language') {
                translator.setLanguage(config.language);
                panel.refreshTexts();
            }
        });
        reveal.enable();
        animator.enable(window => tiler.isTiled(window));
        panel.sync();
        events.start();
        topBarInset.start(() => tiler.arrangeAll());
        keybindings.register();

        this.runtime = { configuration, tiler, decorations, indicator, events, handles, panel, keybindings, topBarInset };
    }

    override disable(): void {
        const runtime = this.runtime;
        if (!runtime)
            return;
        runtime.keybindings.destroy();
        runtime.panel.destroy();
        runtime.topBarInset.stop();
        runtime.events.stop();
        runtime.handles.destroy();
        runtime.decorations.destroy();
        runtime.tiler.destroy();
        runtime.indicator.destroy();
        runtime.configuration.destroy();
        useTranslator(null);
        this.runtime = null;
    }
}

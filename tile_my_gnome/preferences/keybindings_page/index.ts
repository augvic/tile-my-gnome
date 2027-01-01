import Adw from 'gi://Adw';
import type Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { _ } from '../../translator/index.js';

import type { ConflictFinder } from './conflict_finder/index.js';
import type { ShortcutCapture } from './shortcut_capture/index.js';

interface ShortcutEntry {
    readonly key: string;
    readonly title: string;
}

interface ShortcutSection {
    readonly title: string;
    readonly entries: readonly ShortcutEntry[];
}

/** Built on demand, so the titles are translated in the user's language. */
function sections(): ShortcutSection[] {
    return [
        {
            title: _('Focus'),
            entries: [
                { key: 'focus-left', title: _('Focus left') },
                { key: 'focus-right', title: _('Focus right') },
                { key: 'focus-up', title: _('Focus up') },
                { key: 'focus-down', title: _('Focus down') },
            ],
        },
        {
            title: _('Move'),
            entries: [
                { key: 'swap-left', title: _('Swap with the window on the left') },
                { key: 'swap-right', title: _('Swap with the window on the right') },
                { key: 'swap-up', title: _('Swap with the window above') },
                { key: 'swap-down', title: _('Swap with the window below') },
                { key: 'promote-master', title: _('Promote to master / first slot') },
            ],
        },
        {
            title: _('Layout'),
            entries: [
                { key: 'cycle-layout', title: _('Next layout') },
                { key: 'grow-ratio', title: _('Grow focused window') },
                { key: 'shrink-ratio', title: _('Shrink focused window') },
                { key: 'close-window', title: _('Close focused window') },
                { key: 'toggle-floating', title: _('Take the focused window out of tiling / back in') },
                { key: 'toggle-tiling', title: _('Turn tiling on/off') },
                { key: 'retile', title: _('Rearrange layout (floating windows back in, default sizes)') },
            ],
        },
    ];
}

/** KeybindingsPage — one row per shortcut: click to record, button to reset. */
export class KeybindingsPage {
    constructor(
        private readonly settings: Gio.Settings,
        private readonly capture: ShortcutCapture,
        private readonly conflicts: ConflictFinder,
    ) {}

    build(): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({ title: _('Shortcuts'), icon_name: 'input-keyboard-symbolic' });
        for (const section of sections()) {
            const group = new Adw.PreferencesGroup({ title: section.title });
            for (const entry of section.entries)
                group.add(this.row(entry));
            page.add(group);
        }
        return page;
    }

    private row(entry: ShortcutEntry): Adw.ActionRow {
        const row = new Adw.ActionRow({ title: entry.title, activatable: true });
        const label = new Gtk.ShortcutLabel({ disabled_text: _('Disabled'), valign: Gtk.Align.CENTER });
        const warning = new Gtk.Image({
            icon_name: 'dialog-warning-symbolic',
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        warning.add_css_class('warning');
        const sync = (): void => {
            const accelerator = this.settings.get_strv(entry.key)[0] ?? '';
            label.set_accelerator(accelerator);
            const owner = this.conflicts.find(accelerator);
            warning.set_visible(owner !== null);
            row.set_subtitle(owner ? _('Already used by “%s”').replace('%s', owner) : '');
        };
        sync();

        const reset = new Gtk.Button({ icon_name: 'edit-undo-symbolic', valign: Gtk.Align.CENTER, tooltip_text: _('Restore default') });
        reset.add_css_class('flat');
        reset.connect('clicked', () => this.settings.reset(entry.key));

        row.add_suffix(warning);
        row.add_suffix(label);
        row.add_suffix(reset);
        row.connect('activated', () => this.capture.open(row, entry.key, entry.title));

        const id = this.settings.connect(`changed::${entry.key}`, sync);
        row.connect('destroy', () => this.settings.disconnect(id));
        return row;
    }
}

export { ConflictFinder } from './conflict_finder/index.js';
export { ShortcutCapture } from './shortcut_capture/index.js';

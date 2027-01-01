import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

/** Widest the chosen option gets beside a row's title before it wraps (in characters). */
const SELECTED_WIDTH_CHARS = 16;
/** Widest an option gets in the open drop-down before it wraps (in characters). */
const LIST_WIDTH_CHARS = 40;
/** How long a row shown or hidden by a switch takes to slide and fade, in milliseconds. */
const REVEAL_MS = 250;

export interface SpinRange {
    readonly min: number;
    readonly max: number;
    readonly step: number;
    readonly digits: number;
}

export interface ComboOption {
    readonly value: string;
    readonly label: string;
}

/**
 * RowFactory — builds the preference rows that are bound one-to-one to a
 * settings key, so every page declares *what* it shows, never *how*.
 */
export class RowFactory {
    constructor(private readonly settings: Gio.Settings) {}

    group(title: string, rows: readonly Gtk.Widget[]): Adw.PreferencesGroup {
        const group = new Adw.PreferencesGroup({ title });
        for (const row of rows)
            group.add(row);
        return group;
    }

    switchRow(key: string, title: string): Adw.SwitchRow {
        const row = new Adw.SwitchRow({ title });
        this.settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /** `unit` ("ms", "px"…) is shown right after the number. */
    spinRow(key: string, title: string, range: SpinRange, unit = ''): Adw.SpinRow {
        const row = Adw.SpinRow.new_with_range(range.min, range.max, range.step);
        row.set_title(title);
        row.set_digits(range.digits);
        if (unit)
            RowFactory.showUnit(row, unit);
        this.settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    comboRow(key: string, title: string, options: readonly ComboOption[]): Adw.ComboRow {
        const row = new Adw.ComboRow({
            title,
            model: Gtk.StringList.new(options.map(option => option.label)),
        });
        // libadwaita's own item labels stop at 20 characters and end in "…",
        // which cuts most option names in some languages: show them whole.
        row.set_factory(this.selectedItemFactory());
        row.set_list_factory(this.listItemFactory(row));
        const sync = (): void => {
            const index = options.findIndex(option => option.value === this.settings.get_string(key));
            if (index >= 0 && row.get_selected() !== index)
                row.set_selected(index);
        };
        sync();
        row.connect('notify::selected', () => {
            const option = options[row.get_selected()];
            if (option && option.value !== this.settings.get_string(key))
                this.settings.set_string(key, option.value);
        });
        const id = this.settings.connect(`changed::${key}`, sync);
        row.connect('destroy', () => this.settings.disconnect(id));
        return row;
    }

    /**
     * Shows `unit` between the number and the −/+ buttons of `row`. It is a
     * label of its own, not part of the text, so typing a number still works.
     */
    static showUnit(row: Adw.SpinRow, unit: string): void {
        const text = RowFactory.findText(row);
        const spinButton = text?.get_parent();
        if (!text || !spinButton)
            return;
        const label = new Gtk.Label({ label: unit, margin_start: 4, margin_end: 8, valign: Gtk.Align.CENTER });
        label.add_css_class('dim-label');
        // The spin button only releases the children it created itself, so the
        // label is in it only while the row is in a window.
        spinButton.connect('notify::root', () => {
            if (!spinButton.get_root())
                label.unparent();
            else if (!label.get_parent())
                label.insert_after(spinButton, text);
        });
    }

    private static findText(widget: Gtk.Widget): Gtk.Text | null {
        for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
            const text = child instanceof Gtk.Text ? child : RowFactory.findText(child);
            if (text)
                return text;
        }
        return null;
    }

    /**
     * Shows `row` only while the boolean `key` is `shownWhen`, sliding it open
     * and fading it in (and back out) when the key changes. The row stays in
     * its group's list: it is wrapped in a list row that leaves the list once
     * hidden, so no empty line or extra separator is left behind.
     */
    shownWhen(key: string, shownWhen: boolean, row: Adw.PreferencesRow): Gtk.ListBoxRow {
        const revealer = new Gtk.Revealer({
            child: row,
            transition_type: Gtk.RevealerTransitionType.SLIDE_DOWN,
            transition_duration: REVEAL_MS,
        });
        const holder = new Gtk.ListBoxRow({ child: revealer, activatable: false, selectable: false, focusable: false });
        let fade: Adw.TimedAnimation | null = null;
        const sync = (): void => {
            const shown = this.settings.get_boolean(key) === shownWhen;
            // In the list first, so the revealer is on screen and slides open.
            if (shown)
                holder.set_visible(true);
            revealer.set_reveal_child(shown);
            // Already closed (as when built hidden): nothing to wait for.
            if (!shown && !revealer.get_child_revealed())
                holder.set_visible(false);
            fade?.pause();
            fade = new Adw.TimedAnimation({
                widget: revealer,
                value_from: revealer.get_opacity(),
                value_to: shown ? 1 : 0,
                duration: REVEAL_MS,
                easing: Adw.Easing.EASE_OUT_CUBIC,
                target: Adw.PropertyAnimationTarget.new(revealer, 'opacity'),
            });
            fade.play();
        };
        // Out of the list once fully closed (at once when not on screen).
        revealer.connect('notify::child-revealed', () => {
            if (!revealer.get_child_revealed() && !revealer.get_reveal_child())
                holder.set_visible(false);
        });
        sync();
        const id = this.settings.connect(`changed::${key}`, sync);
        holder.connect('destroy', () => this.settings.disconnect(id));
        return holder;
    }

    /** The chosen option, beside the row's title: wraps onto more lines instead of being cut. */
    private selectedItemFactory(): Gtk.SignalListItemFactory {
        const factory = new Gtk.SignalListItemFactory();
        factory.connect('setup', (_factory, object) => {
            const item = object as Gtk.ListItem;
            item.set_child(new Gtk.Label({
                xalign: 1,
                justify: Gtk.Justification.RIGHT,
                wrap: true,
                wrap_mode: Pango.WrapMode.WORD,
                valign: Gtk.Align.CENTER,
            }));
        });
        factory.connect('bind', (_factory, object) => {
            const item = object as Gtk.ListItem;
            const label = item.get_child() as Gtk.Label;
            const text = RowFactory.text(item);
            label.set_label(text);
            // A fixed width: the row measures its height for the lines at this
            // width, so the label must never be squeezed narrower (into more
            // lines than the row has room for) when the window is narrow.
            const chars = Math.min(text.length, SELECTED_WIDTH_CHARS);
            label.set_width_chars(chars);
            label.set_max_width_chars(chars);
        });
        return factory;
    }

    /** The options in the drop-down: full text, and a check mark on the chosen one. */
    private listItemFactory(row: Adw.ComboRow): Gtk.SignalListItemFactory {
        const factory = new Gtk.SignalListItemFactory();
        const handlers = new Map<Gtk.ListItem, number>();
        factory.connect('setup', (_factory, object) => {
            const item = object as Gtk.ListItem;
            const box = new Gtk.Box({ spacing: 12 });
            box.append(new Gtk.Label({
                xalign: 0,
                hexpand: true,
                wrap: true,
                wrap_mode: Pango.WrapMode.WORD,
                max_width_chars: LIST_WIDTH_CHARS,
            }));
            box.append(new Gtk.Image({ icon_name: 'object-select-symbolic' }));
            item.set_child(box);
        });
        factory.connect('bind', (_factory, object) => {
            const item = object as Gtk.ListItem;
            const box = item.get_child() as Gtk.Box;
            (box.get_first_child() as Gtk.Label).set_label(RowFactory.text(item));
            const check = box.get_last_child() as Gtk.Image;
            const sync = (): void => check.set_opacity(row.get_selected_item() === item.get_item() ? 1 : 0);
            sync();
            handlers.set(item, row.connect('notify::selected-item', sync));
        });
        factory.connect('unbind', (_factory, object) => {
            const item = object as Gtk.ListItem;
            const id = handlers.get(item);
            if (id !== undefined)
                row.disconnect(id);
            handlers.delete(item);
        });
        return factory;
    }

    private static text(item: Gtk.ListItem): string {
        return (item.get_item() as Gtk.StringObject | null)?.get_string() ?? '';
    }
}

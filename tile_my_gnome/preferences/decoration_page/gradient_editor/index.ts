import type Cairo from 'cairo';
import Adw from 'gi://Adw';
import type Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { _ } from '../../../translator/index.js';

import { BorderPainter } from '../../../border_painter/index.js';
import { InvalidGradientError, MAX_GRADIENT_COLORS } from '../../../gradient_parser/index.js';
import type { Gradient, GradientParser } from '../../../gradient_parser/index.js';
import { RowFactory } from '../../row_factory/index.js';
import type { ColorPicker } from './color_picker/index.js';

const PREVIEW_HEIGHT = 150;

/**
 * GradientEditor — edits one gradient key: a color button per stop, the
 * angle, the raw Hyprland expression, and a live (animated) preview drawn
 * with the same BorderPainter the shell uses.
 */
export class GradientEditor {
    constructor(
        private readonly settings: Gio.Settings,
        private readonly parser: GradientParser,
        private readonly painter: BorderPainter,
        private readonly colorPicker: ColorPicker,
    ) {}

    build(key: string, title: string): Adw.PreferencesGroup {
        const group = new Adw.PreferencesGroup({ title });
        let gradient = this.read(key);
        let updating = false;

        /** `rebuildColors: false` keeps the color buttons (and an open color popover) alive. */
        const save = (next: Gradient, rebuildColors = true): void => {
            gradient = next;
            updating = true;
            this.settings.set_string(key, this.parser.format(next));
            updating = false;
            sync(rebuildColors);
        };

        // Preview
        const preview = new Gtk.DrawingArea({ content_height: PREVIEW_HEIGHT, hexpand: true });
        let angleOffset = 0;
        preview.set_draw_func((_area, context, width, height) => {
            const cr = context as unknown as Cairo.Context;
            this.drawPreview(cr, width, height, gradient, angleOffset);
            cr.$dispose();
        });
        preview.add_tick_callback((_widget, clock) => {
            const animate = this.settings.get_boolean('border-animation') && gradient.colors.length > 1;
            const next = animate ? ((clock.get_frame_time() / 1_000_000) * this.settings.get_double('border-animation-speed')) % 360 : 0;
            if (next !== angleOffset) {
                angleOffset = next;
                preview.queue_draw();
            }
            return true;
        });
        // Sits below the rows of this group; keep it visually apart from them.
        const previewFrame = new Gtk.Frame({ child: preview, margin_top: 18 });
        previewFrame.add_css_class('view');
        group.add(previewFrame);

        // Colors
        const colorsRow = new Adw.ActionRow({ title: _('Colors') });
        const colorsBox = new Gtk.Box({ spacing: 6, valign: Gtk.Align.CENTER });
        colorsRow.add_suffix(colorsBox);
        group.add(colorsRow);

        // Angle
        const angleRow = Adw.SpinRow.new_with_range(0, 359, 1);
        angleRow.set_title(_('Angle'));
        RowFactory.showUnit(angleRow, '°');
        angleRow.connect('notify::value', () => {
            if (!updating && Math.round(angleRow.get_value()) !== Math.round(gradient.angle))
                save({ ...gradient, angle: angleRow.get_value() });
        });
        group.add(angleRow);

        // Raw expression
        const expressionRow = new Adw.EntryRow({ title: _('Expression (Hyprland syntax)'), show_apply_button: true });
        expressionRow.connect('apply', () => {
            try {
                expressionRow.remove_css_class('error');
                save(this.parser.parse(expressionRow.get_text()));
            } catch (error) {
                expressionRow.add_css_class('error');
                this.toast(expressionRow, error instanceof InvalidGradientError ? this.describe(error) : _('Invalid expression.'));
            }
        });
        group.add(expressionRow);

        const rebuildColors = (): void => {
            let child = colorsBox.get_first_child();
            while (child) {
                const next = child.get_next_sibling();
                colorsBox.remove(child);
                child = next;
            }
            gradient.colors.forEach((color, index) => {
                colorsBox.append(this.colorPicker.create(color, _('Color %d').replace('%d', String(index + 1)), picked => {
                    const colors = [...gradient.colors];
                    colors[index] = picked;
                    save({ ...gradient, colors }, false);
                }));
            });
            if (gradient.colors.length > 1)
                colorsBox.append(this.iconButton('list-remove-symbolic', _('Remove the last color'), () =>
                    save({ ...gradient, colors: gradient.colors.slice(0, -1) })));
            if (gradient.colors.length < MAX_GRADIENT_COLORS)
                colorsBox.append(this.iconButton('list-add-symbolic', _('Add color'), () => {
                    const last = gradient.colors[gradient.colors.length - 1] ?? { red: 1, green: 1, blue: 1, alpha: 1 };
                    save({ ...gradient, colors: [...gradient.colors, last] });
                }));
        };

        const sync = (withColors = true): void => {
            updating = true;
            if (withColors)
                rebuildColors();
            angleRow.set_value(Math.round(gradient.angle));
            expressionRow.set_text(this.parser.format(gradient));
            expressionRow.remove_css_class('error');
            updating = false;
            preview.queue_draw();
        };
        sync();

        const ids = [
            this.settings.connect(`changed::${key}`, () => {
                if (updating)
                    return;
                gradient = this.read(key);
                sync();
            }),
            this.settings.connect('changed::border-size', () => preview.queue_draw()),
            this.settings.connect('changed::border-radius', () => preview.queue_draw()),
        ];
        group.connect('destroy', () => ids.forEach(id => this.settings.disconnect(id)));
        return group;
    }

    private drawPreview(cr: Cairo.Context, width: number, height: number, gradient: Gradient, angleOffset: number): void {
        const thickness = this.settings.get_int('border-size');
        const radius = this.settings.get_int('border-radius');
        const ringWidth = Math.min(width - 48, 360);
        const ringHeight = height - 40;
        const x = Math.round((width - ringWidth) / 2);
        const y = 20;

        cr.save();
        cr.translate(x, y);
        const radii = BorderPainter.uniformRadii(radius);
        this.painter.paint(cr, { width: ringWidth, height: ringHeight, thickness, radii, gradient, angleOffset });
        cr.restore();

        // A mock window inside the ring.
        const wx = x + thickness;
        const wy = y + thickness;
        const ww = ringWidth - 2 * thickness;
        const wh = ringHeight - 2 * thickness;
        const r = Math.min(radius, ww / 2, wh / 2);
        this.painter.roundedRectangle(cr, wx, wy, ww, wh, radii);
        cr.setSourceRGBA(0.16, 0.16, 0.18, 1);
        cr.fill();
        cr.setSourceRGBA(0.24, 0.24, 0.27, 1);
        cr.rectangle(wx + r / 2, wy + 14, ww - r, 10);
        cr.fill();
    }

    private read(key: string): Gradient {
        try {
            return this.parser.parse(this.settings.get_string(key));
        } catch {
            return this.parser.parse(this.settings.get_default_value(key)?.unpack() as string);
        }
    }

    /** The parser's reason, in the user's language. */
    private describe(error: InvalidGradientError): string {
        switch (error.reason) {
        case 'no-colors':
            return _('The gradient needs at least one color.');
        case 'too-many-colors':
            return _('A gradient accepts at most %d colors.').replace('%d', String(MAX_GRADIENT_COLORS));
        case 'unknown-token':
            return _('“%s” is neither a color nor an angle.').replace('%s', error.token);
        case 'invalid-hex':
            return _('“%s” is not a valid hexadecimal color.').replace('%s', error.token);
        case 'invalid-color':
            return _('“%s” is not a valid color.').replace('%s', error.token);
        }
    }

    private iconButton(icon: string, tooltip: string, onClick: () => void): Gtk.Button {
        const button = new Gtk.Button({ icon_name: icon, tooltip_text: tooltip, valign: Gtk.Align.CENTER });
        button.add_css_class('flat');
        button.connect('clicked', onClick);
        return button;
    }

    private toast(widget: Gtk.Widget, message: string): void {
        const root = widget.get_root();
        if (root instanceof Adw.PreferencesWindow)
            root.add_toast(new Adw.Toast({ title: message }));
    }


}

export { ColorPicker } from './color_picker/index.js';

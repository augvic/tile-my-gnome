import Adw from 'gi://Adw';
import type Gtk from 'gi://Gtk';

import { _ } from '../../translator/index.js';

import type { RowFactory } from '../row_factory/index.js';
import type { GradientEditor } from './gradient_editor/index.js';

/** DecorationPage — borders, gradients, gradient animation and opacity. */
export class DecorationPage {
    constructor(
        private readonly rows: RowFactory,
        private readonly gradientEditor: GradientEditor,
    ) {}

    build(): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({ title: _('Borders'), icon_name: 'applications-graphics-symbolic' });
        const r = this.rows;

        page.add(r.group(_('Borders'), [
            r.switchRow('border-enabled', _('Show borders')),
            r.spinRow('border-size', _('Thickness'), { min: 1, max: 30, step: 1, digits: 0 }, 'px'),
            r.switchRow('border-radius-auto', _('Detect corners automatically')),
            this.manualRadiusRow(),
            r.switchRow('border-on-floating', _('Borders on floating windows')),
        ]));

        page.add(this.gradientEditor.build('active-border', _('Active border')));
        page.add(this.gradientEditor.build('inactive-border', _('Inactive border')));

        page.add(r.group(_('Animation'), [
            r.switchRow('border-animation', _('Animate gradient')),
            r.spinRow('border-animation-speed', _('Speed'), { min: 1, max: 720, step: 5, digits: 0 }, '°/s'),
        ]));

        page.add(r.group(_('Opacity'), [
            r.spinRow('active-opacity', _('Focused window'), { min: 0.1, max: 1, step: 0.05, digits: 2 }),
            r.spinRow('inactive-opacity', _('Other windows'), { min: 0.1, max: 1, step: 0.05, digits: 2 }),
        ]));
        return page;
    }

    /** Forces every window's corners to one radius: only when automatic detection is off. */
    private manualRadiusRow(): Gtk.ListBoxRow {
        const row = this.rows.spinRow('border-radius', _('Window rounding'), { min: 0, max: 60, step: 1, digits: 0 }, 'px');
        return this.rows.shownWhen('border-radius-auto', false, row);
    }
}

export { ColorPicker, GradientEditor } from './gradient_editor/index.js';

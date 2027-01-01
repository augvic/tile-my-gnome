import Adw from 'gi://Adw';

import { _ } from '../../translator/index.js';

import type { ComboOption, RowFactory } from '../row_factory/index.js';
import type { DefaultsReset } from './defaults_reset/index.js';

/** GeneralPage — tiling on/off, default layout, new-window behavior, gaps and animations. */
export class GeneralPage {
    constructor(
        private readonly rows: RowFactory,
        private readonly defaultsReset: DefaultsReset,
    ) {}

    build(): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({ title: _('General'), icon_name: 'view-grid-symbolic' });
        const r = this.rows;

        page.add(r.group(_('Language'), [
            r.comboRow('language', _('Interface language'), this.languageOptions()),
        ]));

        page.add(r.group(_('Tiling'), [
            r.switchRow('tiling-enabled', _('Arrange windows automatically')),
            r.switchRow('show-panel-icon', _('Top bar icon')),
            r.comboRow('default-layout', _('Default layout'), this.layoutOptions()),
            r.comboRow('new-window-position', _('New window position'), [
                { value: 'after-focused', label: _('After the focused window') },
                { value: 'end', label: _('At the end') },
                { value: 'start', label: _('At the start') },
            ]),
            r.switchRow('focus-new-windows', _('Focus new windows')),
            r.switchRow('drag-to-swap', _('Drag to swap')),
        ]));

        page.add(r.group(_('Gaps'), [
            r.spinRow('gaps-inner', _('Between windows'), { min: 0, max: 200, step: 1, digits: 0 }, 'px'),
            r.spinRow('gaps-outer', _('Screen edges'), { min: 0, max: 200, step: 1, digits: 0 }, 'px'),
            r.switchRow('smart-gaps', _('No gaps and no border when there is a single window')),
        ]));

        page.add(r.group(_('Animations'), [
            r.switchRow('animations-enabled', _('Animate windows')),
            r.spinRow('animation-duration', _('Duration'), { min: 50, max: 1000, step: 10, digits: 0 }, 'ms'),
        ]));
        page.add(r.group('', [this.defaultsReset.build()]));
        return page;
    }

    /** Language names are written in their own language, so everyone can find theirs. */
    private languageOptions(): ComboOption[] {
        return [
            { value: '', label: _('System default') },
            { value: 'en', label: 'English' },
            { value: 'pt_BR', label: 'Português (Brasil)' },
            { value: 'pt', label: 'Português (Portugal)' },
            { value: 'es', label: 'Español' },
            { value: 'fr', label: 'Français' },
            { value: 'it', label: 'Italiano' },
            { value: 'ru', label: 'Русский' },
        ];
    }

    private layoutOptions(): ComboOption[] {
        return [
            // Layout names are never translated.
            { value: 'dwindle', label: 'Dwindle' },
            { value: 'master', label: 'Master' },
            { value: 'grid', label: 'Grid' },
            { value: 'columns', label: 'Columns' },
            { value: 'monocle', label: 'Monocle' },
        ];
    }
}

export { DefaultsReset } from './defaults_reset/index.js';

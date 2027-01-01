import Adw from 'gi://Adw';
import type Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { _ } from '../../translator/index.js';

import type { RowFactory } from '../row_factory/index.js';

const KEY = 'floating-apps';

/** RulesPage — which windows never tile. */
export class RulesPage {
    constructor(
        private readonly settings: Gio.Settings,
        private readonly rows: RowFactory,
    ) {}

    build(): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({ title: _('Rules'), icon_name: 'emblem-system-symbolic' });

        page.add(this.rows.group(_('Floating windows'), [
            this.rows.switchRow('float-dialogs', _('Dialogs always float')),
        ]));

        const apps = new Adw.PreferencesGroup({ title: _('Apps that always float') });
        const add = new Adw.EntryRow({ title: _('App id or WM_CLASS (Alt+F2 → lg → Windows)'), show_apply_button: true });
        add.connect('apply', () => {
            const value = add.get_text().trim();
            const current = this.settings.get_strv(KEY);
            if (value.length > 0 && !current.includes(value))
                this.settings.set_strv(KEY, [...current, value]);
            add.set_text('');
        });
        apps.add(add);

        let listed: Adw.ActionRow[] = [];
        const rebuild = (): void => {
            for (const row of listed)
                apps.remove(row);
            listed = this.settings.get_strv(KEY).map(app => {
                const row = new Adw.ActionRow({ title: app });
                const remove = new Gtk.Button({ icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, tooltip_text: _('Remove') });
                remove.add_css_class('flat');
                remove.connect('clicked', () =>
                    this.settings.set_strv(KEY, this.settings.get_strv(KEY).filter(item => item !== app)));
                row.add_suffix(remove);
                apps.add(row);
                return row;
            });
        };
        rebuild();
        const id = this.settings.connect(`changed::${KEY}`, rebuild);
        apps.connect('destroy', () => this.settings.disconnect(id));
        page.add(apps);
        return page;
    }
}

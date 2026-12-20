import Adw from 'gi://Adw';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class DragMonitorSwitchPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'Drag Monitor Switch',
            icon_name: 'video-display-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: 'Drop zones',
            description: 'Two square buttons labeled 1 and 2 appear just below the drag point.',
        });
        page.add(group);

        const infoRow = new Adw.ActionRow({
            title: 'Maximize on drop',
            subtitle: 'Dropping a window on either button moves it to that display and maximizes it.',
        });
        group.add(infoRow);

        const desktopGroup = new Adw.PreferencesGroup({
            title: 'Desktop shortcut',
            description: 'When both displays are on, double-tap empty desktop space to open Obsidian on the bottom monitor.',
        });
        page.add(desktopGroup);

        const desktopRow = new Adw.ActionRow({
            title: 'Open Obsidian',
            subtitle: 'Works with a double tap or a double click on the desktop. The window opens on the bottom display.',
        });
        desktopGroup.add(desktopRow);
    }
}

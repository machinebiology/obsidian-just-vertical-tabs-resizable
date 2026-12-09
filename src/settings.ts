import { App, PluginSettingTab } from 'obsidian';
import type { SettingDefinitionItem } from 'obsidian';
import JustVerticalTabsPlugin from './main';

export type TabBarSide = 'left' | 'right';
export type SidebarTogglePlacement = 'default' | 'header' | 'bottom';

export interface JustVerticalTabsSettings {
  side: TabBarSide;
  sidebarTogglePlacement: SidebarTogglePlacement;
  showTabIcons: boolean;
  /** Starting state for tab bars that have no remembered collapse state. */
  collapseNewTabBars: boolean;
  /** Remembered collapse state for each tab bar, keyed by Obsidian's tab-group ID. */
  collapsedTabBars: Record<string, boolean>;
  showCollapseTabBarButton: boolean;
  /** Width of the expanded vertical tab bar, in pixels. */
  tabBarWidth: number;
  /** Opacity, in percent, of tab titles and the active tab's background while the pointer is away from the tab bar. */
  dimmedTabOpacity: number;
}

export const MIN_TAB_BAR_WIDTH = 100;
export const MAX_TAB_BAR_WIDTH = 480;
export const MIN_DIMMED_TAB_OPACITY = 0;
export const MAX_DIMMED_TAB_OPACITY = 100;

export const DEFAULT_SETTINGS: JustVerticalTabsSettings = {
  side: 'right',
  sidebarTogglePlacement: 'header',
  showTabIcons: true,
  collapseNewTabBars: false,
  collapsedTabBars: {},
  showCollapseTabBarButton: true,
  tabBarWidth: 160,
  dimmedTabOpacity: 50,
};

export class JustVerticalTabsSettingTab extends PluginSettingTab {
  plugin: JustVerticalTabsPlugin;

  constructor(app: App, plugin: JustVerticalTabsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: 'Tab bar side',
        desc: 'Choose whether the vertical tab bar appears on the left or right side of the editor pane.',
        control: {
          type: 'dropdown',
          key: 'side',
          defaultValue: DEFAULT_SETTINGS.side,
          options: { left: 'Left', right: 'Right' },
        },
      },
      {
        name: 'Right sidebar toggle placement',
        desc: "Use Obsidian's native toggle, or a stationary button in the note header after more options or at the bottom of the vertical tab bar.",
        control: {
          type: 'dropdown',
          key: 'sidebarTogglePlacement',
          defaultValue: DEFAULT_SETTINGS.sidebarTogglePlacement,
          options: {
            default: 'Default',
            header: 'Note header',
            bottom: 'Bottom of vertical tabs',
          },
        },
      },
      {
        name: 'Tab bar width',
        desc: 'Width of the expanded vertical tab bar. You can also drag the inner edge of the tab bar; double-click the edge to reset.',
        control: {
          type: 'slider',
          key: 'tabBarWidth',
          defaultValue: DEFAULT_SETTINGS.tabBarWidth,
          min: MIN_TAB_BAR_WIDTH,
          max: MAX_TAB_BAR_WIDTH,
          step: 10,
          displayFormat: (value) => `${value}px`,
        },
      },
      {
        name: 'Dimmed tab opacity',
        desc: "Opacity of tab titles and the active tab's highlight while the mouse is outside the tab bar. Tab icons stay at full opacity. Moving the mouse over a tab bar restores its tabs to full opacity. Set to 100% to turn dimming off.",
        control: {
          type: 'slider',
          key: 'dimmedTabOpacity',
          defaultValue: DEFAULT_SETTINGS.dimmedTabOpacity,
          min: MIN_DIMMED_TAB_OPACITY,
          max: MAX_DIMMED_TAB_OPACITY,
          step: 5,
          displayFormat: (value) => `${value}%`,
        },
      },
      {
        name: 'Show tab icons',
        desc: 'Show or hide the file-type icons displayed to the left of tab titles.',
        control: { type: 'toggle', key: 'showTabIcons' },
      },
      {
        name: 'Collapse new tab bars',
        desc: "Start new tab bars collapsed, so each tab shows only its icon, or title initials when tab icons are hidden. Each tab bar's own collapse button changes just that tab bar, and the plugin remembers its state. The command palette can also collapse or expand the active tab bar, or all of them.",
        control: { type: 'toggle', key: 'collapseNewTabBars' },
      },
      {
        name: 'Show collapse button',
        desc: 'Show or hide the tab bar collapse/expand button, independently of the right sidebar toggle placement.',
        control: { type: 'toggle', key: 'showCollapseTabBarButton' },
      },
    ];
  }

  /**
   * Routes every write through `plugin.saveSettings()` so `applySettings()`
   * (body classes, toggle placement, collapsed-label sync) runs after each
   * change. The default implementation only calls `saveData()`.
   */
  async setControlValue(key: string, value: unknown): Promise<void> {
    if (key === 'side' && typeof value === 'string') {
      await this.plugin.updateSide(value);
      return;
    }

    if (key === 'sidebarTogglePlacement' && typeof value === 'string') {
      this.plugin.settings.sidebarTogglePlacement =
        this.plugin.normalizeSidebarTogglePlacementValue(value);
      await this.plugin.saveSettings();
      return;
    }

    if (key === 'tabBarWidth' && typeof value === 'number') {
      await this.plugin.updateTabBarWidth(value);
      return;
    }

    if (key === 'dimmedTabOpacity' && typeof value === 'number') {
      await this.plugin.updateDimmedTabOpacity(value);
      return;
    }

    if (key === 'showTabIcons' && typeof value === 'boolean') {
      this.plugin.settings.showTabIcons = value;
      await this.plugin.saveSettings();
      return;
    }

    if (key === 'collapseNewTabBars' && typeof value === 'boolean') {
      this.plugin.settings.collapseNewTabBars = value;
      await this.plugin.saveSettings();
      return;
    }

    if (key === 'showCollapseTabBarButton' && typeof value === 'boolean') {
      this.plugin.settings.showCollapseTabBarButton = value;
      await this.plugin.saveSettings();
      return;
    }

    throw new Error(`Unexpected settings control: ${key}`);
  }
}

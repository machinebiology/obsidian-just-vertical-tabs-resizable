import { Platform, Plugin, debounce, setIcon, setTooltip, type Debouncer } from 'obsidian';
import {
  DEFAULT_SETTINGS,
  JustVerticalTabsSettingTab,
  MAX_DIMMED_TAB_OPACITY,
  MAX_TAB_BAR_WIDTH,
  MIN_DIMMED_TAB_OPACITY,
  MIN_TAB_BAR_WIDTH,
  type JustVerticalTabsSettings,
  type SidebarTogglePlacement,
  type TabBarSide,
} from './settings';

const TAB_HEADER_CONTAINER_SELECTOR = '.mod-root .workspace-tab-header-container';
const TAB_HEADER_INNER_SELECTOR = '.mod-root .workspace-tab-header-inner';
const VIEW_ACTIONS_SELECTOR = '.view-actions';
const COLLAPSE_BUTTON_SELECTOR = '.jvt-collapse-tab-bar-button';
const RESIZE_HANDLE_CLASS = 'jvt-resize-handle';
/** Empty strip at the top of a tab bar that drags the window, like a native tab strip. */
const WINDOW_DRAG_REGION_CLASS = 'jvt-window-drag-region';
/** Marks a collapsed tab bar (on its tab header container). */
const COLLAPSED_CLASS = 'jvt-collapsed';
const RESIZING_BODY_CLASS = 'jvt-is-resizing';
const TAB_WIDTH_PROPERTY = '--jvt-tab-width';
const DIMMED_TAB_OPACITY_PROPERTY = '--jvt-dimmed-tab-opacity';

/** Throttle interval for dragover position tracking (ms). */
const DRAG_THROTTLE_MS = 16;

type LoadedSettings = Partial<JustVerticalTabsSettings> & {
  sidebarTogglePlacement?: SidebarTogglePlacement | 'bottom';
  moveToggleToHeader?: boolean;
  /** Pre-1.4 global collapse setting; now the starting state for new tab bars. */
  collapseTabBar?: boolean;
};

type DragPosition = {
  x: number;
  y: number;
};

type ResizeDrag = {
  handle: HTMLElement;
  pointerId: number;
  startX: number;
  startWidth: number;
};

type DragLikeEvent = {
  clientX: number;
  clientY: number;
};

type TabInsertLocation = {
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  index: number;
  droppedIndex: number | null;
};

type TabLeafLike = {
  tabHeaderEl: HTMLElement;
};

type TabGroupLike = {
  /** Obsidian's internal tab-group ID, saved with the workspace layout. */
  id?: unknown;
  children: TabLeafLike[];
  tabHeaderContainerEl: HTMLElement;
  getTabInsertLocation: (clientX: number) => TabInsertLocation;
};

type WorkspaceLike = {
  activeLeaf?: {
    parent?: unknown;
  } | null;
  rootSplit?: unknown;
  /** Holds one child per popout window; each popout window holds its own splits and tab groups. */
  floatingSplit?: unknown;
  getDropDirection: (
    event: DragLikeEvent,
    rect: DOMRect,
    directions: string[] | null | undefined,
    target: unknown
  ) => string;
};

export default class JustVerticalTabsPlugin extends Plugin {
  settings: JustVerticalTabsSettings = DEFAULT_SETTINGS;
  tabLabelObserver: MutationObserver | null = null;
  /** The tab header containers currently observed by tabLabelObserver. */
  tabLabelObserverTargets: HTMLElement[] = [];
  lastDragPosition: DragPosition | null = null;
  /** Timestamp of the last accepted dragover position update (for throttling). */
  lastDragUpdateTime = 0;
  patchedTabGroupPrototype: Record<string, unknown> | null = null;
  originalGetTabInsertLocation: ((this: TabGroupLike, clientX: number) => TabInsertLocation) | null = null;
  patchedWorkspacePrototype: Record<string, unknown> | null = null;
  originalGetDropDirection:
    | ((
      this: WorkspaceLike,
      event: DragLikeEvent,
      rect: DOMRect,
      directions: string[] | null | undefined,
      target: unknown
    ) => string)
    | null = null;
  /** Cached vertical-mode state, updated on settings change. */
  isVerticalActive = false;
  /**
   * Bound handler for collapse button clicks, stored for cleanup. A plain click
   * toggles this tab bar. Ctrl-click (Cmd-click on macOS, where Ctrl-click opens
   * the context menu instead) applies this button's action to every tab bar.
   */
  private readonly collapseButtonClickHandler = (event: MouseEvent): void => {
    const container = (event.currentTarget as HTMLElement | null)?.parentElement;
    const group = this.getTabGroups().find((candidate) => candidate.tabHeaderContainerEl === container);
    if (!group) {
      return;
    }

    if (event.ctrlKey || event.metaKey) {
      void this.setAllTabGroupsCollapsed(!this.isTabGroupCollapsed(group));
    } else {
      void this.toggleTabGroupCollapsed(group);
    }
  };

  /** Collapse state for tab groups without an ID; lasts only for this session. */
  private readonly sessionCollapsedState = new WeakMap<TabGroupLike, boolean>();

  /** Separate from Obsidian's toggles, which the workspace reparents and animates. */
  private sidebarToggleButton: HTMLButtonElement | null = null;
  private leftSidebarToggleButton: HTMLButtonElement | null = null;

  /** One resize handle per vertical tab bar, in the main window and in popout windows. */
  private readonly resizeHandles = new Set<HTMLElement>();
  /** The resize drag in progress, if any. */
  private resizeDrag: ResizeDrag | null = null;
  /** Windows whose drag events are already tracked for vertical tab reordering. */
  private readonly dragTrackedWindows = new WeakSet<Window>();

  /** Debounced collapsed-label sync (16 ms, leading). */
  private readonly debouncedCollapsedLabelSync: Debouncer<[], void> = debounce(
    () => this.syncCollapsedLabels(),
    16,
    true,
  );

  /** Debounced layout-change handler to coalesce rapid-fire events (50 ms). */
  private readonly debouncedLayoutChange: Debouncer<[], void> = debounce(
    () => this.handleLayoutChange(),
    50,
    true,
  );

  async onload(): Promise<void> {
    await this.loadSettings();

    this.isVerticalActive = true;
    this.applySettings();

    this.addSettingTab(new JustVerticalTabsSettingTab(this.app, this));

    this.addCommand({
      id: 'toggle-collapse-tab-bar',
      name: 'Toggle collapsed tab bar',
      checkCallback: (checking) => {
        const group = this.getActiveTabGroup();
        if (!group) {
          return false;
        }
        if (!checking) {
          void this.toggleTabGroupCollapsed(group);
        }
        return true;
      },
    });

    this.addCommand({
      id: 'collapse-all-tab-bars',
      name: 'Collapse all tab bars',
      callback: async () => this.setAllTabGroupsCollapsed(true),
    });

    this.addCommand({
      id: 'expand-all-tab-bars',
      name: 'Expand all tab bars',
      callback: async () => this.setAllTabGroupsCollapsed(false),
    });

    this.ensureTabLabelObserver();
    this.registerDragTracking(window);
    this.patchWorkspaceDragBehavior();
    this.debouncedCollapsedLabelSync();

    this.app.workspace.onLayoutReady(() => {
      if (!this.isVerticalActive) {
        return;
      }

      // Sidebar state changes also come from hotkeys and other plugins.
      // Header visibility is a body-class change, not a workspace layout event.
      const body = this.app.workspace.containerEl.ownerDocument.body;
      let showViewHeader = body.classList.contains('show-view-header');
      const observer = new MutationObserver(() => {
        this.updateSidebarToggleButton();
        this.updateLeftSidebarToggleButton();
        const headerShown = body.classList.contains('show-view-header');
        if (headerShown !== showViewHeader) {
          showViewHeader = headerShown;
          this.applyTogglePlacement();
        }
      });
      observer.observe(this.app.workspace.containerEl, {
        attributes: true,
        attributeFilter: ['class'],
      });
      observer.observe(body, { attributes: true, attributeFilter: ['class'] });
      this.register(() => observer.disconnect());
      this.handleLayoutChange();
      this.forgetClosedTabGroups();
    });

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => this.applyTogglePlacement())
    );
    this.registerEvent(
      this.app.workspace.on('css-change', () => this.applyTogglePlacement())
    );
    this.register(() => this.removeSidebarToggleButton());
    this.register(() => this.removeLeftSidebarToggleButton());

    // A popout window has its own document, so it needs the body classes,
    // settings, and drag tracking that the main window gets.
    this.registerEvent(
      this.app.workspace.on('window-open', (_workspaceWindow, popoutWindow) => {
        this.registerDragTracking(popoutWindow);
        this.handleLayoutChange();
      })
    );

    this.registerEvent(
      this.app.workspace.on('layout-change', () => {
        this.debouncedLayoutChange();
      })
    );

    // Cancel all debouncers on unload.
    this.register(() => this.debouncedCollapsedLabelSync.cancel());
    this.register(() => this.debouncedLayoutChange.cancel());
  }

  onunload(): void {
    this.disconnectTabLabelObserver();
    this.restoreWorkspaceDragBehavior();
    this.lastDragPosition = null;
    this.isVerticalActive = false;

    this.removeCollapseButtons();
    this.endResizeDrag(false);
    this.removeResizeHandles();
    this.removeWindowDragRegions();
    for (const container of this.queryAllWindows(`.${COLLAPSED_CLASS}`)) {
      container.classList.remove(COLLAPSED_CLASS);
    }
    for (const body of this.getWindowBodies()) {
      body.style.removeProperty(TAB_WIDTH_PROPERTY);
      body.style.removeProperty(DIMMED_TAB_OPACITY_PROPERTY);
      body.classList.remove(
        'jvt-active',
        'jvt-collapse-tab-bar',
        'jvt-hide-tab-icons',
        'jvt-side-left',
        'jvt-side-right',
        'jvt-sidebar-toggle-bottom',
        RESIZING_BODY_CLASS
      );
    }
  }

  /**
   * The body of the main window and of every open popout window. Each window
   * has its own document, so body classes and properties must be set on each.
   */
  private getWindowBodies(): HTMLElement[] {
    const bodies = new Set<HTMLElement>([this.app.workspace.containerEl.ownerDocument.body]);
    for (const group of this.getTabGroups()) {
      bodies.add(group.tabHeaderContainerEl.ownerDocument.body);
    }
    return Array.from(bodies);
  }

  /** Find matching elements in the main window and every popout window. */
  private queryAllWindows(selector: string): HTMLElement[] {
    return this.getWindowBodies()
      .flatMap((body) => Array.from(body.querySelectorAll<HTMLElement>(selector)));
  }

  /** Set the plugin's body classes and properties in every window. */
  private applyBodyState(): void {
    for (const body of this.getWindowBodies()) {
      body.classList.add('jvt-active');
      body.classList.remove('jvt-side-left', 'jvt-side-right');
      body.classList.add(`jvt-side-${this.settings.side}`);
      body.classList.toggle('jvt-hide-tab-icons', !this.settings.showTabIcons);
      body.classList.toggle(
        'jvt-sidebar-toggle-bottom',
        this.settings.sidebarTogglePlacement === 'bottom'
      );
      body.classList.toggle(RESIZING_BODY_CLASS, this.resizeDrag !== null);
      body.style.setProperty(TAB_WIDTH_PROPERTY, `${this.settings.tabBarWidth}px`);
      body.style.setProperty(DIMMED_TAB_OPACITY_PROPERTY, `${this.settings.dimmedTabOpacity}%`);
    }
  }

  async loadSettings(): Promise<void> {
    const loadedData = (await this.loadData()) as LoadedSettings | null;
    const { collapseTabBar: legacyCollapseTabBar, ...storedSettings } = loadedData ?? {};
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...storedSettings,
      collapseNewTabBars: typeof storedSettings.collapseNewTabBars === 'boolean'
        ? storedSettings.collapseNewTabBars
        : legacyCollapseTabBar === true,
      collapsedTabBars: this.normalizeCollapsedTabBars(storedSettings.collapsedTabBars),
      side: this.normalizeSide(loadedData?.side),
      tabBarWidth: this.normalizeTabBarWidth(loadedData?.tabBarWidth),
      dimmedTabOpacity: this.normalizeDimmedTabOpacity(loadedData?.dimmedTabOpacity),
      sidebarTogglePlacement: this.normalizeSidebarTogglePlacement(loadedData),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applySettings();
  }

  async updateSide(side: string): Promise<void> {
    this.settings.side = this.normalizeSide(side);
    await this.saveSettings();
  }

  isTabGroupCollapsed(group: TabGroupLike): boolean {
    const id = this.getTabGroupId(group);
    const remembered = id === null
      ? this.sessionCollapsedState.get(group)
      : this.settings.collapsedTabBars[id];
    return remembered ?? this.settings.collapseNewTabBars;
  }

  async toggleTabGroupCollapsed(group: TabGroupLike): Promise<void> {
    this.rememberCollapsed(group, !this.isTabGroupCollapsed(group));
    await this.saveCollapseState();
  }

  async setAllTabGroupsCollapsed(collapsed: boolean): Promise<void> {
    for (const group of this.getTabGroups()) {
      this.rememberCollapsed(group, collapsed);
    }
    await this.saveCollapseState();
  }

  /** Record one tab group's state without mutating the shared settings object. */
  private rememberCollapsed(group: TabGroupLike, collapsed: boolean): void {
    const id = this.getTabGroupId(group);
    if (id === null) {
      this.sessionCollapsedState.set(group, collapsed);
      return;
    }
    this.settings.collapsedTabBars = { ...this.settings.collapsedTabBars, [id]: collapsed };
  }

  /** Update the tab bars immediately, then persist. */
  private async saveCollapseState(): Promise<void> {
    this.applyTogglePlacement();
    await this.saveSettings();
  }

  /**
   * Drop remembered states for tab groups that no longer exist, so the saved
   * settings don't grow as panes are opened and closed. Run once the saved
   * workspace layout has been restored.
   */
  private forgetClosedTabGroups(): void {
    const openIds = new Set(this.getTabGroups().map((group) => this.getTabGroupId(group)));
    const remembered = Object.entries(this.settings.collapsedTabBars);
    const kept = remembered.filter(([id]) => openIds.has(id));
    if (kept.length !== remembered.length) {
      this.settings.collapsedTabBars = Object.fromEntries(kept);
      void this.saveData(this.settings);
    }
  }

  private getTabGroupId(group: TabGroupLike): string | null {
    return typeof group.id === 'string' && group.id !== '' ? group.id : null;
  }

  private normalizeCollapsedTabBars(value: unknown): Record<string, boolean> {
    const normalized: Record<string, boolean> = {};
    if (typeof value === 'object' && value !== null) {
      for (const [id, collapsed] of Object.entries(value)) {
        if (typeof collapsed === 'boolean') {
          normalized[id] = collapsed;
        }
      }
    }
    return normalized;
  }

  async updateTabBarWidth(width: number): Promise<void> {
    this.settings.tabBarWidth = this.normalizeTabBarWidth(width);
    await this.saveSettings();
  }

  private normalizeTabBarWidth(width: unknown): number {
    if (typeof width !== 'number' || !Number.isFinite(width)) {
      return DEFAULT_SETTINGS.tabBarWidth;
    }

    return Math.round(Math.min(MAX_TAB_BAR_WIDTH, Math.max(MIN_TAB_BAR_WIDTH, width)));
  }

  async updateDimmedTabOpacity(opacity: number): Promise<void> {
    this.settings.dimmedTabOpacity = this.normalizeDimmedTabOpacity(opacity);
    await this.saveSettings();
  }

  private normalizeDimmedTabOpacity(opacity: unknown): number {
    if (typeof opacity !== 'number' || !Number.isFinite(opacity)) {
      return DEFAULT_SETTINGS.dimmedTabOpacity;
    }

    return Math.round(Math.min(MAX_DIMMED_TAB_OPACITY, Math.max(MIN_DIMMED_TAB_OPACITY, opacity)));
  }

  private normalizeSide(side: string | undefined): TabBarSide {
    return side === 'left' ? 'left' : 'right';
  }

  private normalizeSidebarTogglePlacement(
    loadedData: LoadedSettings | null | undefined
  ): SidebarTogglePlacement {
    if (loadedData?.sidebarTogglePlacement === 'bottom') {
      return 'bottom';
    }

    if (loadedData?.moveToggleToHeader === true) {
      return 'header';
    }

    if (loadedData?.moveToggleToHeader === false) {
      return 'bottom';
    }

    return this.normalizeSidebarTogglePlacementValue(loadedData?.sidebarTogglePlacement);
  }

  normalizeSidebarTogglePlacementValue(
    placement: string | undefined
  ): SidebarTogglePlacement {
    if (placement === 'header') {
      return 'header';
    }

    if (placement === 'bottom') {
      return 'bottom';
    }

    if (placement === 'default') {
      return 'default';
    }

    // Unknown or missing values fall back to the default placement.
    return DEFAULT_SETTINGS.sidebarTogglePlacement;
  }

  private applySettings(): void {
    if (!this.isVerticalActive) {
      return;
    }

    this.applyBodyState();
    this.applyTogglePlacement();
    this.debouncedCollapsedLabelSync();
  }

  /** Coalesced handler for workspace layout-change events. */
  private handleLayoutChange(): void {
    if (!this.isVerticalActive) {
      return;
    }

    // A popout window may have opened, so make sure its body is set up too.
    this.applyBodyState();
    this.ensureTabLabelObserver();
    this.patchWorkspaceDragBehavior();
    this.applyTogglePlacement();
    this.debouncedCollapsedLabelSync();
  }

  private registerDragTracking(win: Window): void {
    if (this.dragTrackedWindows.has(win)) {
      return;
    }
    this.dragTrackedWindows.add(win);

    const updateDragPosition = (event: DragEvent): void => {
      const now = performance.now();
      if (now - this.lastDragUpdateTime < DRAG_THROTTLE_MS) {
        return;
      }
      this.lastDragUpdateTime = now;
      this.lastDragPosition = {
        x: event.clientX,
        y: event.clientY,
      };
    };

    const clearDragPosition = (): void => {
      this.lastDragPosition = null;
    };

    // Always capture the latest position on drop so insert location is accurate.
    const updateDragPositionOnDrop = (event: DragEvent): void => {
      this.lastDragPosition = {
        x: event.clientX,
        y: event.clientY,
      };
    };

    this.registerDomEvent(win, 'dragover', updateDragPosition, { capture: true });
    this.registerDomEvent(win, 'drop', updateDragPositionOnDrop, { capture: true });
    this.registerDomEvent(win, 'dragend', clearDragPosition, { capture: true });
  }

  private patchWorkspaceDragBehavior(): void {
    this.patchTabGroupPrototype();
    this.patchWorkspacePrototype();
  }

  private restoreWorkspaceDragBehavior(): void {
    this.restoreTabGroupPrototype();
    this.restoreWorkspacePrototype();
  }

  private patchTabGroupPrototype(): void {
    const tabGroup = this.findTabGroup();
    if (!tabGroup) {
      return;
    }

    const prototype = Object.getPrototypeOf(tabGroup) as Record<string, unknown> | null;
    const originalMethod = prototype?.getTabInsertLocation;
    if (!prototype || typeof originalMethod !== 'function') {
      return;
    }

    if (this.patchedTabGroupPrototype === prototype) {
      return;
    }

    this.restoreTabGroupPrototype();

    this.originalGetTabInsertLocation = originalMethod as (this: TabGroupLike, clientX: number) => TabInsertLocation;
    this.patchedTabGroupPrototype = prototype;

    const getPatchedTabInsertLocation = this.getPatchedTabInsertLocation.bind(this);
    prototype.getTabInsertLocation = function getTabInsertLocationPatched(this: TabGroupLike, clientX: number) {
      return getPatchedTabInsertLocation(this, clientX);
    };
  }

  private restoreTabGroupPrototype(): void {
    if (!this.patchedTabGroupPrototype || !this.originalGetTabInsertLocation) {
      return;
    }

    this.patchedTabGroupPrototype.getTabInsertLocation = this.originalGetTabInsertLocation;
    this.patchedTabGroupPrototype = null;
    this.originalGetTabInsertLocation = null;
  }

  private patchWorkspacePrototype(): void {
    const workspace = this.app.workspace as unknown as WorkspaceLike;
    const prototype = Object.getPrototypeOf(workspace) as Record<string, unknown> | null;
    const originalMethod = prototype?.getDropDirection;
    if (!prototype || typeof originalMethod !== 'function') {
      return;
    }

    if (this.patchedWorkspacePrototype === prototype) {
      return;
    }

    this.restoreWorkspacePrototype();

    this.originalGetDropDirection = originalMethod as (
      this: WorkspaceLike,
      event: DragLikeEvent,
      rect: DOMRect,
      directions: string[] | null | undefined,
      target: unknown
    ) => string;
    this.patchedWorkspacePrototype = prototype;

    const getPatchedDropDirection = this.getPatchedDropDirection.bind(this);
    prototype.getDropDirection = function getDropDirectionPatched(
      this: WorkspaceLike,
      event: DragLikeEvent,
      rect: DOMRect,
      directions: string[] | null | undefined,
      target: unknown
    ) {
      return getPatchedDropDirection(this, event, rect, directions, target);
    };
  }

  private restoreWorkspacePrototype(): void {
    if (!this.patchedWorkspacePrototype || !this.originalGetDropDirection) {
      return;
    }

    this.patchedWorkspacePrototype.getDropDirection = this.originalGetDropDirection;
    this.patchedWorkspacePrototype = null;
    this.originalGetDropDirection = null;
  }

  private getPatchedDropDirection(
    workspace: WorkspaceLike,
    event: DragLikeEvent,
    rect: DOMRect,
    directions: string[] | null | undefined,
    target: unknown
  ): string {
    if (
      this.isVerticalTabGroup(target)
      && this.isPointInsideElement(event.clientX, event.clientY, target.tabHeaderContainerEl)
    ) {
      return 'center';
    }

    return this.originalGetDropDirection?.call(workspace, event, rect, directions, target) ?? 'center';
  }

  private getPatchedTabInsertLocation(tabGroup: TabGroupLike, clientX: number): TabInsertLocation {
    if (!this.isVerticalTabGroup(tabGroup) || !this.lastDragPosition || !this.originalGetTabInsertLocation) {
      return this.originalGetTabInsertLocation?.call(tabGroup, clientX) ?? {
        rect: {
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        },
        index: 0,
        droppedIndex: null,
      };
    }

    return this.getVerticalTabInsertLocation(tabGroup, this.lastDragPosition.y);
  }

  private getVerticalTabInsertLocation(tabGroup: TabGroupLike, clientY: number): TabInsertLocation {
    const containerRect = tabGroup.tabHeaderContainerEl.getBoundingClientRect();
    const headers = tabGroup.children
      .map((child) => child.tabHeaderEl)
      .filter((headerEl): headerEl is HTMLElement => headerEl.instanceOf(HTMLElement));

    if (headers.length === 0) {
      return {
        rect: {
          x: containerRect.x,
          y: containerRect.y - 5,
          width: containerRect.width,
          height: 10,
        },
        index: 0,
        droppedIndex: null,
      };
    }

    let insertRect = {
      x: containerRect.x,
      y: containerRect.bottom,
      width: containerRect.width,
      height: 10,
    };
    let insertIndex = headers.length;
    let droppedIndex: number | null = null;

    for (const [index, headerEl] of headers.entries()) {
      const headerRect = headerEl.getBoundingClientRect();
      const midpointY = (headerRect.top + headerRect.bottom) / 2;
      const isLastHeader = index === headers.length - 1;

      if (isLastHeader || clientY <= headerRect.bottom) {
        insertRect = {
          x: headerRect.x,
          y: headerRect.top,
          width: headerRect.width,
          height: 10,
        };
        insertIndex = index;

        const relativeDistance = Math.abs(clientY - midpointY) / Math.max(headerRect.height, 1);
        if (relativeDistance < 0.25) {
          droppedIndex = index;
        }

        if (clientY > midpointY) {
          insertIndex += 1;
          insertRect.y = headerRect.bottom;
        }

        break;
      }
    }

    insertRect.y -= 5;

    return {
      rect: insertRect,
      index: insertIndex,
      droppedIndex,
    };
  }

  private findTabGroup(): TabGroupLike | null {
    const workspace = this.app.workspace as unknown as WorkspaceLike;
    const activeLeafParent = workspace.activeLeaf?.parent;
    if (this.isTabGroupLike(activeLeafParent)) {
      return activeLeafParent;
    }

    return this.findTabGroupInNode(workspace.rootSplit);
  }

  private findTabGroupInNode(node: unknown): TabGroupLike | null {
    if (this.isTabGroupLike(node)) {
      return node;
    }

    const candidate = node as { children?: unknown[] } | null | undefined;
    if (!Array.isArray(candidate?.children)) {
      return null;
    }

    for (const child of candidate.children) {
      const tabGroup = this.findTabGroupInNode(child);
      if (tabGroup) {
        return tabGroup;
      }
    }

    return null;
  }

  /** All tab groups in the main workspace area and in popout windows, in layout order. */
  private getTabGroups(): TabGroupLike[] {
    const groups: TabGroupLike[] = [];
    const visit = (node: unknown): void => {
      if (this.isTabGroupLike(node)) {
        groups.push(node);
        return;
      }
      const candidate = node as { children?: unknown[] } | null | undefined;
      if (Array.isArray(candidate?.children)) {
        candidate.children.forEach(visit);
      }
    };
    const workspace = this.app.workspace as unknown as WorkspaceLike;
    visit(workspace.rootSplit);
    visit(workspace.floatingSplit);
    return groups;
  }

  /** The tab group holding the most recently active note in the main workspace. */
  private getActiveTabGroup(): TabGroupLike | null {
    const { workspace } = this.app;
    const parent: unknown = workspace.getMostRecentLeaf(workspace.rootSplit)?.parent;
    return this.isTabGroupLike(parent) ? parent : null;
  }

  private isTabGroupLike(value: unknown): value is TabGroupLike {
    // Splits also have children but no tab header, so check the header defensively.
    const candidate = value as Partial<TabGroupLike> | null | undefined;
    return !!candidate
      && Array.isArray(candidate.children)
      && candidate.tabHeaderContainerEl?.instanceOf(HTMLElement) === true
      && typeof candidate.getTabInsertLocation === 'function';
  }

  /**
   * Check whether a value is a tab group rendered in vertical mode.
   * Uses the cached `isVerticalActive` flag instead of calling
   * `getComputedStyle` on every drag event.
   */
  private isVerticalTabGroup(value: unknown): value is TabGroupLike {
    return this.isTabGroupLike(value) && this.isVerticalActive;
  }

  private isPointInsideElement(clientX: number, clientY: number, element: HTMLElement): boolean {
    const rect = element.getBoundingClientRect();
    return clientX >= rect.left
      && clientX <= rect.right
      && clientY >= rect.top
      && clientY <= rect.bottom;
  }

  /**
   * Ensure a MutationObserver is watching all tab header containers for
   * label changes. Scoped narrowly to avoid firing on editor content changes.
   * Reconnects if the previously observed elements are no longer in the DOM.
   */
  private ensureTabLabelObserver(): void {
    // Every tab bar can be collapsed independently, so watch all of them.
    const containers = this.queryAllWindows(TAB_HEADER_CONTAINER_SELECTOR);

    // If there's no container yet, clean up any stale observer.
    if (containers.length === 0) {
      this.disconnectTabLabelObserver();
      return;
    }

    // If the observed containers are unchanged, keep the observer.
    if (
      this.tabLabelObserver
      && containers.length === this.tabLabelObserverTargets.length
      && containers.every((container, index) => container === this.tabLabelObserverTargets[index])
    ) {
      return;
    }

    // Containers were added, removed, or replaced, so reconnect.
    this.disconnectTabLabelObserver();

    const observer = new MutationObserver(() => {
      this.debouncedCollapsedLabelSync();
    });

    for (const container of containers) {
      observer.observe(container, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    }

    this.tabLabelObserver = observer;
    this.tabLabelObserverTargets = containers;
  }

  private disconnectTabLabelObserver(): void {
    this.tabLabelObserver?.disconnect();
    this.tabLabelObserver = null;
    this.tabLabelObserverTargets = [];
  }

  /**
   * Sync collapsed labels on all tab headers.
   * Dirty-checks each label to avoid unnecessary DOM writes.
   */
  private syncCollapsedLabels(): void {
    const tabHeaderInners = this.queryAllWindows(TAB_HEADER_INNER_SELECTOR);

    for (const innerEl of tabHeaderInners) {
      const titleEl = innerEl.querySelector<HTMLElement>('.workspace-tab-header-inner-title');
      const rawTitle = titleEl?.textContent ?? innerEl.getAttribute('aria-label') ?? '';
      const newLabel = this.getCollapsedLabel(rawTitle);

      // Only write if the value actually changed.
      if (innerEl.dataset.jvtCollapsedLabel !== newLabel) {
        innerEl.dataset.jvtCollapsedLabel = newLabel;
      }
    }
  }

  private getCollapsedLabel(rawTitle: string): string {
    const normalizedTitle = rawTitle.replace(/\s+/g, ' ').trim();
    if (!normalizedTitle) {
      return '?';
    }

    const words = normalizedTitle.split(' ').filter(Boolean);
    if (words.length >= 2) {
      const initials = words
        .slice(0, 2)
        .map((word) => Array.from(word)[0] ?? '')
        .join('');

      if (initials) {
        return initials.toUpperCase();
      }
    }

    return (Array.from(words[0] ?? normalizedTitle)[0] ?? '?').toUpperCase();
  }

  private applyTogglePlacement(): void {
    if (!this.isVerticalActive) {
      return;
    }

    this.placeLeftSidebarToggleButton();
    this.placeSidebarToggleButton();
    this.syncTabBars();
  }

  /**
   * Bring every vertical tab bar, in every window, up to date: its
   * collapsed state, its resize handle, its window-drag strip, and its
   * collapse button.
   */
  private syncTabBars(): void {
    const groups = this.getTabGroups();
    const containers = groups.map((group) => group.tabHeaderContainerEl);

    for (const handle of Array.from(this.resizeHandles)) {
      const parent = handle.parentElement;
      if (!parent || !containers.includes(parent)) {
        this.removeResizeHandle(handle);
      }
    }

    for (const group of groups) {
      const container = group.tabHeaderContainerEl;
      const collapsed = this.isTabGroupCollapsed(group);
      container.classList.toggle(COLLAPSED_CLASS, collapsed);
      this.ensureResizeHandle(container);
      this.ensureWindowDragRegion(container);

      if (this.settings.showCollapseTabBarButton) {
        this.ensureCollapseButton(container, collapsed);
      } else {
        this.removeCollapseButtonFrom(container);
      }
    }
  }

  private findDirectChild(container: HTMLElement, className: string): HTMLElement | null {
    return Array.from(container.children)
      .find((child): child is HTMLElement => child.classList.contains(className)) ?? null;
  }

  private ensureCollapseButton(container: HTMLElement, collapsed: boolean): void {
    let button = this.findDirectChild(container, 'jvt-collapse-tab-bar-button');
    if (!button) {
      const createdButton = container.createEl('button', {
        cls: 'clickable-icon jvt-collapse-tab-bar-button',
      });
      createdButton.type = 'button';
      createdButton.addEventListener('click', this.collapseButtonClickHandler);
      button = createdButton;
    }

    this.updateCollapseButton(button, collapsed);

    // When the right sidebar toggle is at the bottom of this tab bar, keep the
    // collapse button directly above it.
    const toggle = this.sidebarToggleButton;
    if (toggle?.parentElement === container && button.nextElementSibling !== toggle) {
      container.insertBefore(button, toggle);
    }
  }

  private updateCollapseButton(button: HTMLElement, collapsed: boolean): void {
    const modifier = Platform.isMacOS ? 'Cmd' : 'Ctrl';
    const actionLabel = collapsed
      ? `Expand tab bar\n${modifier}-click to expand all`
      : `Collapse tab bar\n${modifier}-click to collapse all`;

    setTooltip(button, actionLabel, {
      placement: this.settings.side === 'right' ? 'left' : 'right',
    });
    button.setAttribute('aria-expanded', String(!collapsed));
    button.classList.toggle('is-collapsed', collapsed);

    const icon = this.getCollapseButtonIcon(collapsed);
    if (button.dataset.jvtIcon !== icon) {
      setIcon(button, icon);
      button.dataset.jvtIcon = icon;
    }
  }

  private getCollapseButtonIcon(collapsed: boolean): string {
    if (this.settings.side === 'left') {
      return collapsed ? 'chevrons-right' : 'chevrons-left';
    }

    return collapsed ? 'chevrons-left' : 'chevrons-right';
  }

  private removeCollapseButton(button: HTMLElement): void {
    button.removeEventListener('click', this.collapseButtonClickHandler);
    button.remove();
  }

  private removeCollapseButtonFrom(container: HTMLElement): void {
    const button = this.findDirectChild(container, 'jvt-collapse-tab-bar-button');
    if (button) {
      this.removeCollapseButton(button);
    }
  }

  private removeCollapseButtons(): void {
    for (const button of this.queryAllWindows(COLLAPSE_BUTTON_SELECTOR)) {
      this.removeCollapseButton(button);
    }
  }

  private ensureResizeHandle(container: HTMLElement): void {
    if (this.findDirectChild(container, RESIZE_HANDLE_CLASS)) {
      return;
    }

    const handle = container.createDiv({ cls: RESIZE_HANDLE_CLASS });
    handle.addEventListener('pointerdown', this.onResizePointerDown);
    handle.addEventListener('mousedown', this.stopResizeHandleEvent);
    handle.addEventListener('dblclick', this.onResizeDoubleClick);
    this.resizeHandles.add(handle);
  }

  private ensureWindowDragRegion(container: HTMLElement): void {
    const region = this.findDirectChild(container, WINDOW_DRAG_REGION_CLASS)
      ?? container.createDiv({ cls: WINDOW_DRAG_REGION_CLASS });
    if (container.firstElementChild !== region) {
      container.prepend(region);
    }
  }

  private removeWindowDragRegions(): void {
    for (const region of this.queryAllWindows(`.${WINDOW_DRAG_REGION_CLASS}`)) {
      region.remove();
    }
  }

  private removeResizeHandle(handle: HTMLElement): void {
    if (this.resizeDrag?.handle === handle) {
      this.endResizeDrag(true);
    }

    handle.removeEventListener('pointerdown', this.onResizePointerDown);
    handle.removeEventListener('mousedown', this.stopResizeHandleEvent);
    handle.removeEventListener('dblclick', this.onResizeDoubleClick);
    handle.remove();
    this.resizeHandles.delete(handle);
  }

  private removeResizeHandles(): void {
    for (const handle of Array.from(this.resizeHandles)) {
      this.removeResizeHandle(handle);
    }
  }

  /** Keep Obsidian's tab-bar mouse handling (such as tab dragging) away from the handle. */
  private readonly stopResizeHandleEvent = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  private readonly onResizePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.resizeDrag) {
      return;
    }

    // `instanceof HTMLElement` fails for a handle in a popout window, which has its
    // own HTMLElement class, so use Obsidian's cross-window instanceOf check.
    const handle = event.currentTarget as Node | null;
    if (!handle?.instanceOf(HTMLElement) || handle.parentElement?.classList.contains(COLLAPSED_CLASS)) {
      return;
    }

    this.stopResizeHandleEvent(event);
    // Capture keeps move/up events coming to the handle even when the pointer leaves it.
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener('pointermove', this.onResizePointerMove);
    handle.addEventListener('pointerup', this.onResizePointerUp);
    handle.addEventListener('pointercancel', this.onResizePointerUp);
    this.resizeDrag = {
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: this.settings.tabBarWidth,
    };
    for (const body of this.getWindowBodies()) {
      body.classList.add(RESIZING_BODY_CLASS);
    }
  };

  private readonly onResizePointerMove = (event: PointerEvent): void => {
    const drag = this.resizeDrag;
    if (!drag || event.pointerId !== drag.pointerId) {
      return;
    }

    // The handle is on the bar's inner edge, so dragging toward the editor widens it.
    const deltaX = event.clientX - drag.startX;
    const width = this.normalizeTabBarWidth(
      drag.startWidth + (this.settings.side === 'left' ? deltaX : -deltaX)
    );
    if (width === this.settings.tabBarWidth) {
      return;
    }

    // Update the layout live; the setting is saved once, when the drag ends.
    this.settings.tabBarWidth = width;
    for (const body of this.getWindowBodies()) {
      body.style.setProperty(TAB_WIDTH_PROPERTY, `${width}px`);
    }
  };

  private readonly onResizePointerUp = (event: PointerEvent): void => {
    if (event.pointerId === this.resizeDrag?.pointerId) {
      this.endResizeDrag(true);
    }
  };

  private readonly onResizeDoubleClick = (event: MouseEvent): void => {
    this.stopResizeHandleEvent(event);
    const handle = event.currentTarget as HTMLElement | null;
    if (!handle?.parentElement?.classList.contains(COLLAPSED_CLASS)) {
      void this.updateTabBarWidth(DEFAULT_SETTINGS.tabBarWidth);
    }
  };

  /** Finish the current resize drag, optionally saving a changed width. */
  private endResizeDrag(save: boolean): void {
    const drag = this.resizeDrag;
    if (!drag) {
      return;
    }

    this.resizeDrag = null;
    const { handle, pointerId } = drag;
    handle.removeEventListener('pointermove', this.onResizePointerMove);
    handle.removeEventListener('pointerup', this.onResizePointerUp);
    handle.removeEventListener('pointercancel', this.onResizePointerUp);
    if (handle.hasPointerCapture(pointerId)) {
      handle.releasePointerCapture(pointerId);
    }
    for (const body of this.getWindowBodies()) {
      body.classList.remove(RESIZING_BODY_CLASS);
    }

    if (save && this.settings.tabBarWidth !== drag.startWidth) {
      void this.saveSettings();
    }
  }

  /** Place the left control before navigation without moving Obsidian's button. */
  private placeLeftSidebarToggleButton(): void {
    const { workspace } = this.app;
    const header = workspace.getMostRecentLeaf(workspace.rootSplit)?.view.containerEl
      .querySelector<HTMLElement>('.view-header');
    if (!header?.isShown()) {
      this.removeLeftSidebarToggleButton();
      return;
    }

    if (!this.leftSidebarToggleButton) {
      this.leftSidebarToggleButton = header.createEl('button', {
        cls: 'clickable-icon jvt-left-sidebar-toggle',
        attr: { type: 'button' },
      });
      this.registerDomEvent(this.leftSidebarToggleButton, 'mousedown', (event) => event.preventDefault());
      this.registerDomEvent(this.leftSidebarToggleButton, 'click', () => {
        workspace.leftSplit.toggle();
        this.updateLeftSidebarToggleButton();
      });
    }

    const button = this.leftSidebarToggleButton;
    if (header.firstElementChild !== button) {
      header.prepend(button);
    }

    workspace.containerEl.ownerDocument.body.classList.add('jvt-custom-left-sidebar-toggle');
    this.updateLeftSidebarToggleButton();
  }

  private updateLeftSidebarToggleButton(): void {
    const button = this.leftSidebarToggleButton;
    if (!button?.isConnected) {
      return;
    }

    const collapsed = this.app.workspace.leftSplit.collapsed;
    setTooltip(button, collapsed ? 'Expand left sidebar' : 'Collapse left sidebar', { placement: 'bottom' });
    const expanded = String(!collapsed);
    if (button.getAttribute('aria-expanded') !== expanded) {
      button.setAttribute('aria-expanded', expanded);
      setIcon(button, collapsed ? 'panel-left-open' : 'panel-left-close');
    }
  }

  private removeLeftSidebarToggleButton(): void {
    this.leftSidebarToggleButton?.remove();
    this.app.workspace.containerEl.ownerDocument.body.classList.remove('jvt-custom-left-sidebar-toggle');
  }

  /** Leave native controls under Obsidian's ownership, including in default mode. */
  private placeSidebarToggleButton(): void {
    const { workspace } = this.app;
    const placement = this.settings.sidebarTogglePlacement;
    if (placement === 'default') {
      this.removeSidebarToggleButton();
      return;
    }

    const host = placement === 'header'
      ? workspace.getMostRecentLeaf(workspace.rootSplit)?.view.containerEl
        .querySelector<HTMLElement>(VIEW_ACTIONS_SELECTOR)
      : workspace.containerEl.querySelector<HTMLElement>(TAB_HEADER_CONTAINER_SELECTOR);

    // Keep the native control available if there is no visible custom location.
    if (!host?.isShown()) {
      this.removeSidebarToggleButton();
      return;
    }

    if (!this.sidebarToggleButton) {
      this.sidebarToggleButton = host.createEl('button', {
        cls: 'clickable-icon jvt-right-sidebar-toggle',
        attr: { type: 'button' },
      });
      this.registerDomEvent(this.sidebarToggleButton, 'mousedown', (event) => event.preventDefault());
      this.registerDomEvent(this.sidebarToggleButton, 'click', () => {
        workspace.rightSplit.toggle();
        this.updateSidebarToggleButton();
      });
    }

    const button = this.sidebarToggleButton;
    const moreOptions = placement === 'header'
      ? Array.from(host.children).find((child) => child.querySelector('.lucide-more-vertical'))
      : null;
    if (moreOptions) {
      if (button.parentElement !== host || moreOptions.nextElementSibling !== button) {
        host.insertBefore(button, moreOptions.nextSibling);
      }
    } else if (button.parentElement !== host) {
      host.appendChild(button);
    }

    workspace.containerEl.ownerDocument.body.classList.add('jvt-custom-sidebar-toggle');
    this.updateSidebarToggleButton();
  }

  private updateSidebarToggleButton(): void {
    const button = this.sidebarToggleButton;
    if (!button?.isConnected) {
      return;
    }

    const collapsed = this.app.workspace.rightSplit.collapsed;
    if (this.settings.sidebarTogglePlacement === 'header') {
      // setTooltip's bottom placement does not clear an earlier side placement.
      button.removeAttribute('data-tooltip-position');
    }
    setTooltip(button, collapsed ? 'Expand right sidebar' : 'Collapse right sidebar', {
      placement: this.settings.sidebarTogglePlacement === 'header'
        ? 'bottom'
        : this.settings.side === 'right' ? 'left' : 'right',
    });
    const expanded = String(!collapsed);
    if (button.getAttribute('aria-expanded') !== expanded) {
      button.setAttribute('aria-expanded', expanded);
      setIcon(button, collapsed ? 'panel-right-open' : 'panel-right-close');
    }
  }

  private removeSidebarToggleButton(): void {
    // Retain the button/listener for reuse when settings or the active view change.
    this.sidebarToggleButton?.remove();
    this.app.workspace.containerEl.ownerDocument.body.classList.remove('jvt-custom-sidebar-toggle');
  }
}

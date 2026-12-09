# Just Vertical Tabs 

Enables you to have note tabs aligned vertically instead of horizontally. 

![](assets/just-vertical-tabs.png)

## Features 

- Vertical Tabs 
- Orient tab bar on the left, or the right
- An empty strip at the top of tab bars along the top of the window, as tall as a native tab strip, drags the window like a native tab strip does; the rest of the tab bar does not
- Resize the tab bar by dragging its inner edge (double-click the edge to reset), or set the width in settings
- Stable left-sidebar button at the top-left of the active note header, before navigation; the native control remains available when the header is hidden
- Right-sidebar toggle placement options: native, note header, or bottom of the vertical tab bar (custom buttons stay in place when toggled)
- Tab titles and the active tab's highlight are dimmed (to 50% opacity by default, adjustable in settings) until the mouse is over the tab bar; tab icons are never dimmed
- Optional tab icons toggle
- Collapse each tab bar down to icons, or title initials when icons are hidden; split panes collapse independently and remember their state, and a setting chooses whether new tab bars start collapsed
- Commands to toggle the active tab bar, or collapse or expand all of them
- A collapse/expand button on every vertical tab bar (Ctrl-click, or Cmd-click on macOS, to apply it to all tab bars), pinned to the bottom in every placement, directly above the sidebar button when both are at the bottom
- Optional toggle to hide/show the collapse/expand button

## Installation

1. Install and enable [BRAT](https://github.com/TfTHacker/obsidian42-brat) through the Community Plugins
2. Open the Obsidian settings, and navigate to the BRAT settings page
3. Click the "Add beta plugin" button
4. Paste the link to this repository in the Repository field
5. Make sure the "Enable after installing the plugin" box is checked
6. Click the "Add plugin" button

## Development checks

- `npm run lint` and `npm run build`
- Reload the plugin in a running development vault, then run `npm run test:integration -- <vault-name>` (Node 22.6+ and the Obsidian CLI required).
- The integration checks exercise real sidebar animations, both tab-bar sides and widths, the tab-bar width setting, placement settings, header visibility, split changes, and unload cleanup. They temporarily change the UI and reload the plugin, restoring settings and sidebar state afterward; use a development vault with a note open and avoid interacting during the run.

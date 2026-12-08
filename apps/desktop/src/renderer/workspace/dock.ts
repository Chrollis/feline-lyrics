import type { PluginSummary } from '../../preload/api.js';

/** The dock regions the workbench renders, in layout order. */
export const DOCK_LOCATIONS = ['left', 'right', 'bottom'] as const;

export type DockLocation = (typeof DOCK_LOCATIONS)[number];

/** One dock view the shell can show, flattened out of a plugin list row. */
export interface DockView {
  /** Global id, `<plugin id>/<short>`; the list already reports it this way. */
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly entry: string;
  /** Where the manifest wants this view; S6b never moves it. */
  readonly defaultLocation: DockLocation;
  /** The plugin's public method names, so the bridge can vet a view's calls. */
  readonly methods: readonly string[];
}

/** One dock's open tabs and the tab it shows; `null` while the dock is empty. */
export interface DockState {
  readonly open: readonly string[];
  readonly activeId: string | null;
}

export type DockStates = Readonly<Record<DockLocation, DockState>>;

/**
 * The dock views a list refresh makes available. Only an ACTIVE plugin can
 * serve its package over `plugin://`, so other states contribute nothing even
 * if their manifest names dock views.
 */
export function availableDockViews(
  plugins: readonly PluginSummary[],
): readonly DockView[] {
  return plugins.flatMap((plugin) =>
    plugin.state === 'ACTIVE'
      ? plugin.dockViews.map((view) => ({
          id: view.id,
          pluginId: plugin.id,
          title: view.title,
          entry: view.entry,
          defaultLocation: view.defaultLocation,
          methods: plugin.methods,
        }))
      : [],
  );
}

/** Split the available views by their static manifest location. */
export function viewsByLocation(
  views: readonly DockView[],
): Readonly<Record<DockLocation, readonly DockView[]>> {
  return {
    left: views.filter((view) => view.defaultLocation === 'left'),
    right: views.filter((view) => view.defaultLocation === 'right'),
    bottom: views.filter((view) => view.defaultLocation === 'bottom'),
  };
}

/** All three docks start empty; a view opens only when the user asks. */
export function emptyDockStates(): DockStates {
  return {
    left: { open: [], activeId: null },
    right: { open: [], activeId: null },
    bottom: { open: [], activeId: null },
  };
}

function openId(open: readonly string[], id: string): readonly string[] {
  return open.includes(id) ? open : [...open, id];
}

function closeId(open: readonly string[], id: string): readonly string[] {
  return open.filter((candidate) => candidate !== id);
}

function activateId(open: readonly string[], id: string | null): string | null {
  if (id !== null && open.includes(id)) {
    return id;
  }

  return open[0] ?? null;
}

function nextActiveId(
  open: readonly string[],
  closedId: string,
): string | null {
  const index = open.indexOf(closedId);
  const remaining = closeId(open, closedId);

  if (index === -1) {
    return remaining[0] ?? null;
  }

  return remaining[Math.min(index, remaining.length - 1)] ?? null;
}

function withLocation(
  states: DockStates,
  location: DockLocation,
  state: DockState,
): DockStates {
  return {
    left: location === 'left' ? state : states.left,
    right: location === 'right' ? state : states.right,
    bottom: location === 'bottom' ? state : states.bottom,
  };
}

/**
 * Drop tabs whose view is no longer available and repair each dock's active
 * tab. Unlike the stage, an empty dock stays empty: the user opens views from
 * the dock's menu.
 */
export function reconcileDockStates(
  states: DockStates,
  available: readonly DockView[],
): DockStates {
  const byLocation = viewsByLocation(available);
  const next: Record<DockLocation, DockState> = {
    left: states.left,
    right: states.right,
    bottom: states.bottom,
  };

  for (const location of DOCK_LOCATIONS) {
    const known = new Set(byLocation[location].map((view) => view.id));
    const open = states[location].open.filter((id) => known.has(id));

    next[location] = {
      open,
      activeId: activateId(open, states[location].activeId),
    };
  }

  return next;
}

/** Open `view` in its own dock and make it the active tab there. */
export function openDockView(states: DockStates, view: DockView): DockStates {
  const current = states[view.defaultLocation];

  return withLocation(states, view.defaultLocation, {
    open: openId(current.open, view.id),
    activeId: view.id,
  });
}

/** Close one tab; closing the active tab shows the tab that took its slot. */
export function closeDockView(
  states: DockStates,
  location: DockLocation,
  id: string,
): DockStates {
  const current = states[location];

  if (!current.open.includes(id)) {
    return states;
  }

  const open = closeId(current.open, id);
  const activeId =
    current.activeId === id
      ? nextActiveId(current.open, id)
      : activateId(open, current.activeId);

  return withLocation(states, location, { open, activeId });
}

/** Show an already open tab; an unknown id leaves the dock unchanged. */
export function showDockView(
  states: DockStates,
  location: DockLocation,
  id: string,
): DockStates {
  const current = states[location];

  if (!current.open.includes(id)) {
    return states;
  }

  return withLocation(states, location, {
    open: current.open,
    activeId: id,
  });
}

import type { PluginSummary } from '../../preload/api.js';

/** One stage view the shell can show, flattened out of a plugin list row. */
export interface StageView {
  /** Global id, `<plugin id>/<short>`; the list already reports it this way. */
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly entry: string;
  /** The plugin's public method names, so the bridge can vet a view's calls. */
  readonly methods: readonly string[];
}

/**
 * The views a list refresh makes available. Only an ACTIVE plugin can serve its
 * package over `plugin://`, so a plugin that is loading or failed contributes
 * nothing even if its manifest names views.
 */
export function availableStageViews(
  plugins: readonly PluginSummary[],
): readonly StageView[] {
  return plugins.flatMap((plugin) =>
    plugin.state === 'ACTIVE'
      ? plugin.stageViews.map((view) => ({
          id: view.id,
          pluginId: plugin.id,
          title: view.title,
          entry: view.entry,
          methods: plugin.methods,
        }))
      : [],
  );
}

/**
 * Drop tabs whose view is no longer available. An empty tab bar opens the first
 * available view, so a plugin that finishes loading shows up without a click.
 */
export function reconcileOpenViews(
  openIds: readonly string[],
  available: readonly StageView[],
): readonly string[] {
  const known = new Set(available.map((view) => view.id));
  const kept = openIds.filter((id) => known.has(id));

  if (kept.length > 0) {
    return kept;
  }

  const first = available[0];

  return first === undefined ? [] : [first.id];
}

/** Append a tab for `id`; opening an already open view keeps the order. */
export function openView(
  openIds: readonly string[],
  id: string,
): readonly string[] {
  return openIds.includes(id) ? openIds : [...openIds, id];
}

/** Remove the tab for `id`; an unknown id is a no-op. */
export function closeView(
  openIds: readonly string[],
  id: string,
): readonly string[] {
  return openIds.filter((open) => open !== id);
}

/**
 * The tab to activate, or the first open one when `id` is not open (or null):
 * the empty state and stale ids both land on a valid tab.
 */
export function activateView(
  openIds: readonly string[],
  id: string | null,
): string | null {
  if (id !== null && openIds.includes(id)) {
    return id;
  }

  return openIds[0] ?? null;
}

/**
 * The tab to show after closing `closedId`: the one that took its place, else
 * the new last tab, else nothing.
 */
export function nextActive(
  openIds: readonly string[],
  closedId: string,
): string | null {
  const remaining = openIds.filter((id) => id !== closedId);

  if (remaining.length === 0) {
    return null;
  }

  const closedIndex = openIds.indexOf(closedId);

  if (closedIndex < 0) {
    return remaining[0] ?? null;
  }

  return remaining[Math.min(closedIndex, remaining.length - 1)] ?? null;
}

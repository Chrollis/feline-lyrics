/**
 * The shell's authoritative view state and the one transition every caller uses.
 *
 * A bridge answers `view.*` synchronously, so the next request must see the
 * previous transition even when React has not rendered yet. This module keeps
 * an immutable snapshot: `applyViewAction` resolves a request against it and
 * returns both the next snapshot and the wire plan. The App's bridge callback
 * and its tab handlers call the same function, so the state machine has one
 * implementation and no passive-effect copy to race.
 */

import type { IpcResult, PluginSummary } from '../../preload/api.js';
import type { ViewActionPlan, ViewNavigationRequest } from './view-actions.js';
// Node's test runner loads these sources directly and does not map the
// bundler's `.js` specifiers back to `.ts`; naming the file keeps this pure
// module importable from `node --test`.
// @ts-expect-error -- the runtime specifier must name the .ts file.
import * as actions from './view-actions.ts';
// @ts-expect-error -- the runtime specifier must name the .ts file.
import * as docks from '../workspace/dock.ts';
// @ts-expect-error -- the runtime specifier must name the .ts file.
import * as stage from '../workspace/stage.ts';

/** The stage tab bar. */
export interface ShellStageState {
  readonly open: readonly string[];
  readonly activeId: string | null;
}

/** Everything a view action may read or change. */
export interface ShellState {
  readonly plugins: readonly PluginSummary[];
  readonly stage: ShellStageState;
  readonly docks: docks.DockStates;
  readonly failedViews: readonly string[];
  /** Per-view remount generation, keyed by global view id. */
  readonly reloads: Readonly<Record<string, number>>;
}

/** A transition result: the snapshot to commit and the answer for the view. */
export interface ShellTransition {
  readonly state: ShellState;
  readonly plan: ViewActionPlan;
}

/** A UI click names a global view id; the resolver wants the owning plugin. */
export interface ShellViewRef {
  readonly pluginId: string;
  readonly shortId: string;
}

export function emptyShellState(): ShellState {
  return {
    plugins: [],
    stage: { open: [], activeId: null },
    docks: docks.emptyDockStates(),
    failedViews: [],
    reloads: {},
  };
}

/**
 * Replace the plugin list and repair the workbench: unknown tabs disappear,
 * each stage gets a valid active tab, and a failed flag survives only while
 * its view is still offered.
 */
export function applyListRefresh(
  state: ShellState,
  plugins: readonly PluginSummary[],
): ShellState {
  const stageViews = stage.availableStageViews(plugins);
  const dockViews = docks.availableDockViews(plugins);
  const available = new Set(
    [...stageViews, ...dockViews].map((view) => view.id),
  );
  const open = stage.reconcileOpenViews(state.stage.open, stageViews);

  return {
    plugins,
    stage: { open, activeId: stage.activateView(open, state.stage.activeId) },
    docks: docks.reconcileDockStates(state.docks, dockViews),
    failedViews: state.failedViews.filter((id) => available.has(id)),
    reloads: state.reloads,
  };
}

/** Record that one view's pane failed; the plugin itself stays ACTIVE. */
export function markViewFailed(state: ShellState, id: string): ShellState {
  if (state.failedViews.includes(id)) {
    return state;
  }

  return { ...state, failedViews: [...state.failedViews, id] };
}

/**
 * Activate an already open tab from the host UI.
 *
 * A tab click is not a protocol `view.focus`: it only needs the view to be in
 * its open list. A failed view stays open with its error placeholder, so
 * switching away and back shows the placeholder again, and this transition
 * neither clears the failure nor bumps the remount generation. Unknown or
 * closed ids are a no-op.
 */
export function activateShellView(state: ShellState, id: string): ShellState {
  if (state.stage.open.includes(id)) {
    if (state.stage.activeId === id) {
      return state;
    }

    return { ...state, stage: { open: state.stage.open, activeId: id } };
  }

  for (const location of docks.DOCK_LOCATIONS) {
    const current = state.docks[location];

    if (!current.open.includes(id)) {
      continue;
    }

    return current.activeId === id
      ? state
      : { ...state, docks: docks.showDockView(state.docks, location, id) };
  }

  return state;
}

/** The plugin and short id a global view id belongs to, if any. */
export function findShellView(
  state: ShellState,
  id: string,
): ShellViewRef | null {
  for (const plugin of state.plugins) {
    const prefix = `${plugin.id}/`;

    if (!id.startsWith(prefix)) {
      continue;
    }

    const owns =
      plugin.stageViews.some((view) => view.id === id) ||
      plugin.dockViews.some((view) => view.id === id);

    if (owns) {
      return { pluginId: plugin.id, shortId: id.slice(prefix.length) };
    }
  }

  return null;
}

/**
 * Resolve one navigation request and apply it to the snapshot.
 *
 * The plan is computed before any state changes, so a failed view's `open`
 * still sees `failed` and can bump its remount generation. `focus` never
 * writes an id that is not open: the resolver refuses it, and the stage
 * activation falls back to the first open tab as a second line of defence.
 */
export function applyViewAction(
  state: ShellState,
  pluginId: string,
  request: ViewNavigationRequest,
): ShellTransition {
  const plugin = state.plugins.find((candidate) => candidate.id === pluginId);

  if (plugin === undefined) {
    return {
      state,
      plan: {
        ok: false,
        code: 'core/not-ready',
        message: 'The plugin is no longer installed.',
        data: { state: 'DISPOSED' },
      },
    };
  }

  const plan = actions.resolveViewAction(
    plugin,
    { stage: state.stage, docks: state.docks, failed: state.failedViews },
    request,
  );

  if (!plan.ok) {
    return { state, plan };
  }

  const view = plan.view;
  const id = view.id;
  const wasFailed = state.failedViews.includes(id);
  const clearsFailed = plan.action === 'open' || plan.action === 'close';
  const failedViews = clearsFailed
    ? state.failedViews.filter((item) => item !== id)
    : state.failedViews;
  const reloads =
    plan.action === 'open' && wasFailed
      ? { ...state.reloads, [id]: (state.reloads[id] ?? 0) + 1 }
      : state.reloads;

  let nextStage = state.stage;
  let nextDocks = state.docks;

  if (plan.action === 'open') {
    if (view.location === 'stage') {
      const open = stage.openView(state.stage.open, id);

      nextStage = { open, activeId: stage.activateView(open, id) };
    } else {
      nextDocks = docks.openDockView(state.docks, {
        id,
        pluginId: view.pluginId,
        title: view.title,
        entry: view.entry,
        defaultLocation: view.location,
        methods: view.methods,
      });
    }
  } else if (plan.action === 'focus') {
    if (view.location === 'stage') {
      nextStage = {
        open: state.stage.open,
        activeId: stage.activateView(state.stage.open, id),
      };
    } else {
      nextDocks = docks.showDockView(state.docks, view.location, id);
    }
  } else if (view.location === 'stage') {
    const open = stage.closeView(state.stage.open, id);
    const activeId =
      state.stage.activeId === id
        ? stage.nextActive(state.stage.open, id)
        : stage.activateView(open, state.stage.activeId);

    nextStage = { open, activeId };
  } else {
    nextDocks = docks.closeDockView(state.docks, view.location, id);
  }

  return {
    state: {
      ...state,
      stage: nextStage,
      docks: nextDocks,
      failedViews,
      reloads,
    },
    plan,
  };
}

/** The snapshot and the one notice line a view-navigation handler returns. */
export interface ShellViewResult {
  readonly state: ShellState;
  readonly notice: string;
}

/** The notice a rejected view plan shows, or '' when the plan succeeded. */
function viewActionNotice(plan: ViewActionPlan): string {
  return plan.ok ? '' : `${plan.code}: ${plan.message}`;
}

/**
 * Resolve a UI view action (the tab menu's open or close) by global view id.
 *
 * This is the decision App.tsx used to make inline: an id the last list no
 * longer offers leaves the state alone and only sets the notice, while a
 * resolved action commits the transition and turns a rejection into its
 * `code: message` notice. Activation is separate: a tab click calls
 * `activateShellView`, never `view.focus`.
 */
export function runShellView(
  state: ShellState,
  id: string,
  capability: ViewNavigationRequest['capability'],
): ShellViewResult {
  const view = findShellView(state, id);

  if (view === null) {
    return { state, notice: 'The view is no longer available.' };
  }

  const transition = applyViewAction(state, view.pluginId, {
    capability,
    view: view.shortId,
  });

  return { state: transition.state, notice: viewActionNotice(transition.plan) };
}

/**
 * Fold one plugin-list answer into the shell: a successful list repairs the
 * workbench and clears the notice, a failed one keeps the old snapshot and
 * shows its code and message.
 */
export function refreshShellViews(
  state: ShellState,
  result: IpcResult<readonly PluginSummary[]>,
): ShellViewResult {
  if (result.ok) {
    return { state: applyListRefresh(state, result.value), notice: '' };
  }

  return { state, notice: `${result.code}: ${result.message}` };
}

/** The React key of one pane; it changes only when that view remounts. */
export function viewReloadKey(
  reloads: Readonly<Record<string, number>>,
  id: string,
): string {
  return `${id}:${reloads[id] ?? 0}`;
}

/**
 * The one surface App.tsx calls for view navigation, so the decisions it used
 * to hold inline are pure functions the node tests can drive.
 */
export const shellNavigation = {
  activate: activateShellView,
  fail: markViewFailed,
  navigate: applyViewAction,
  refresh: refreshShellViews,
  reloadKey: viewReloadKey,
  run: runShellView,
} as const;

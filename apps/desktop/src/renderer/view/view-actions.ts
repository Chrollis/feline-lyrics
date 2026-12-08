/**
 * Where a `view.*` request would take the shell, decided from the last list.
 *
 * The bridge only knows the iframe; the shell owns which views are open and
 * which are docked where. This module turns a validated short-id request into
 * one concrete plan or one protocol error, so the decision is pure and testable
 * without React.
 */

import type { PluginSummary } from '../../preload/api.js';
import type { DockLocation, DockStates } from '../workspace/dock.js';

/** The navigation capabilities a view may request, in init order. */
export const VIEW_CAPABILITIES = [
  'view.open',
  'view.focus',
  'view.close',
] as const;

export type ViewCapability = (typeof VIEW_CAPABILITIES)[number];

/** A validated `view.*` request: a capability and a short view id. */
export interface ViewNavigationRequest {
  readonly capability: ViewCapability;
  readonly view: string;
}

/** One stage or dock view of the plugin that made the request. */
export interface VisibleView {
  readonly id: string;
  readonly pluginId: string;
  readonly shortId: string;
  readonly title: string;
  readonly entry: string;
  readonly location: 'stage' | DockLocation;
  readonly methods: readonly string[];
}

/** The shell state a request is resolved against. */
export interface ViewActionContext {
  readonly stage: {
    readonly open: readonly string[];
    readonly activeId: string | null;
  };
  readonly docks: DockStates;
  readonly failed: readonly string[];
}

export type ViewActionPlan =
  | {
      readonly ok: true;
      readonly action: 'open' | 'focus' | 'close';
      readonly view: VisibleView;
      readonly result: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly code: 'protocol/bad-request';
      readonly message: string;
      readonly data: { readonly reason: 'unknown-view' | 'not-open' };
    }
  | {
      readonly ok: false;
      readonly code: 'core/not-ready';
      readonly message: string;
      readonly data: { readonly state: string };
    };

function shortIdOf(pluginId: string, id: string): string | null {
  const prefix = `${pluginId}/`;

  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

/** Stage views first, then dock views, each with its short id and location. */
function visibleViews(plugin: PluginSummary): VisibleView[] {
  const views: VisibleView[] = [];

  for (const view of plugin.stageViews) {
    const shortId = shortIdOf(plugin.id, view.id);

    if (shortId !== null) {
      views.push({
        id: view.id,
        pluginId: plugin.id,
        shortId,
        title: view.title,
        entry: view.entry,
        location: 'stage',
        methods: plugin.methods,
      });
    }
  }

  for (const view of plugin.dockViews) {
    const shortId = shortIdOf(plugin.id, view.id);

    if (shortId !== null) {
      views.push({
        id: view.id,
        pluginId: plugin.id,
        shortId,
        title: view.title,
        entry: view.entry,
        location: view.defaultLocation,
        methods: plugin.methods,
      });
    }
  }

  return views;
}

function isOpen(view: VisibleView, context: ViewActionContext): boolean {
  if (view.location === 'stage') {
    return context.stage.open.includes(view.id);
  }

  return context.docks[view.location].open.includes(view.id);
}

function badRequest(
  message: string,
  reason: 'unknown-view' | 'not-open',
): ViewActionPlan {
  return {
    ok: false,
    code: 'protocol/bad-request',
    message,
    data: { reason },
  };
}

/**
 * Resolve one navigation request against one plugin.
 *
 * Only the plugin's own stage and dock views are addressable. Inventory errors
 * are checked before the action, and `view.focus` is the one capability with a
 * state precondition: an open, healthy view.
 */
export function resolveViewAction(
  plugin: PluginSummary,
  context: ViewActionContext,
  request: ViewNavigationRequest,
): ViewActionPlan {
  if (plugin.state !== 'ACTIVE') {
    return {
      ok: false,
      code: 'core/not-ready',
      message: `The plugin is ${plugin.state}, not ACTIVE.`,
      data: { state: plugin.state },
    };
  }

  const view = visibleViews(plugin).find(
    (candidate) => candidate.shortId === request.view,
  );

  if (view === undefined) {
    return badRequest(
      `The plugin has no visible view named ${request.view}.`,
      'unknown-view',
    );
  }

  if (request.capability === 'view.open') {
    return { ok: true, action: 'open', view, result: { viewId: view.id } };
  }

  if (request.capability === 'view.close') {
    return { ok: true, action: 'close', view, result: {} };
  }

  if (!isOpen(view, context) || context.failed.includes(view.id)) {
    return badRequest(`The view ${request.view} is not open.`, 'not-open');
  }

  return { ok: true, action: 'focus', view, result: {} };
}

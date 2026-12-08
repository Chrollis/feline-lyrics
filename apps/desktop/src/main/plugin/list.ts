import { basename } from 'node:path';

import type { PluginSummary } from '../../preload/api.js';

/** A live host row: the app-level flags are added by `mergePluginList`. */
export type HostPluginSummary = Omit<
  PluginSummary,
  'builtin' | 'uninstallable'
>;

/** The discovery failure shape the list needs; kept structural for the tests. */
export interface PluginIssueLike {
  readonly directory: string;
  readonly root: 'builtin' | 'user';
  readonly code: string;
  readonly message: string;
}

/** The ids the app knows as user plugins and as builtins. */
export interface PluginListFlags {
  readonly user?: ReadonlySet<string>;
  readonly builtin?: ReadonlySet<string>;
}

/**
 * Joins the live plugin hosts with the directories discovery refused.
 *
 * A failure keeps the directory's derived id when that id is free. When it
 * collides with a live plugin — the user copy of a builtin id is the usual, but
 * not the only, case — the row gets `<root>:<id>` so the list can show both
 * without the renderer silently dropping one.
 *
 * The flags are app knowledge, not host knowledge: a live row is uninstallable
 * only when its id is a discovered user plugin and not a builtin one, and a
 * failure row never is — there is no package to remove.
 */
export function mergePluginList(
  hosts: readonly HostPluginSummary[],
  issues: readonly PluginIssueLike[],
  flags: PluginListFlags = {},
): PluginSummary[] {
  const user = flags.user ?? new Set<string>();
  const builtin = flags.builtin ?? new Set<string>();
  const taken = new Set(hosts.map((plugin) => plugin.id));
  const failures: PluginSummary[] = issues.map((issue) => {
    const derived = basename(issue.directory);
    const id = taken.has(derived) ? `${issue.root}:${derived}` : derived;

    taken.add(id);

    return {
      id,
      state: 'FAILED' as const,
      methods: [],
      stageViews: [],
      dockViews: [],
      builtin: issue.root === 'builtin',
      directory: issue.directory,
      uninstallable: false,
      message: `${issue.code}: ${issue.message}`,
    };
  });

  return [
    ...hosts.map((plugin) => ({
      ...plugin,
      builtin: builtin.has(plugin.id),
      uninstallable: user.has(plugin.id) && !builtin.has(plugin.id),
      stageViews: plugin.stageViews.map((view) => ({
        ...view,
        id: `${plugin.id}/${view.id}`,
      })),
      dockViews: plugin.dockViews.map((view) => ({
        ...view,
        id: `${plugin.id}/${view.id}`,
      })),
    })),
    ...failures,
  ];
}

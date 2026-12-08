import type { PluginManifest } from '@felyrics/plugin-manifest';

import type { PluginSummary } from '../preload/api.js';
import type { UserPluginUninstallRuntime } from './plugin-uninstall-runtime.js';

/**
 * The live dependencies an uninstall composes. Every field is required so a
 * dropped closure fails typecheck instead of silently skipping a step.
 */
export interface UninstallRuntimeSources {
  /** The discovered user plugin; throws for a builtin or an unknown id. */
  readonly find: (id: string) => PluginManifest;
  readonly removeFiles: (id: string) => Promise<void>;
  readonly removeBackend: (id: string) => Promise<void>;
  readonly removeHost: (id: string) => void;
  readonly forgetDiscovered: (id: string) => void;
  readonly jobIds: { delete(id: string): unknown };
  readonly list: () => Promise<readonly PluginSummary[]> | readonly PluginSummary[];
}

/** What the IPC handler has: the parser, the runtime, the controller and the sources. */
export interface UninstallRequestDependencies {
  /** `pluginIdFromRequest`; injected so this module stays import-free for tests. */
  readonly parse: (request: unknown) => string;
  /** `uninstallUserPlugin`; the runtime ordering, injected for the same reason. */
  readonly run: (
    id: string,
    runtime: UserPluginUninstallRuntime<PluginSummary>,
  ) => Promise<readonly PluginSummary[]>;
  readonly sources: UninstallRuntimeSources;
  readonly uninstall: (
    id: string,
    run: (
      disable: (id: string) => Promise<void>,
    ) => Promise<readonly PluginSummary[]>,
  ) => Promise<readonly PluginSummary[]>;
}

/**
 * Joins the sources to the one callback the controller hands back. `disable`
 * is provided by the controller so it runs inside the per-id slot, after any
 * enable already in flight; the adapter must not call it itself.
 */
export function createUninstallRuntime(
  sources: UninstallRuntimeSources,
  disable: (id: string) => Promise<void>,
): UserPluginUninstallRuntime<PluginSummary> {
  return {
    find: sources.find,
    disable,
    removeFiles: sources.removeFiles,
    removeBackend: sources.removeBackend,
    removeHost: sources.removeHost,
    forgetDiscovered: sources.forgetDiscovered,
    jobIds: sources.jobIds,
    list: sources.list,
  };
}

/**
 * The `plugin:uninstall` handler body.
 *
 * The id is parsed before the controller is touched, so a missing or malformed
 * request runs no queue slot and removes nothing. The controller then orders
 * the run against an enable in flight and hands back the disable callback the
 * runtime calls after `find`.
 */
export async function uninstallUserPluginRequest(
  request: unknown,
  deps: UninstallRequestDependencies,
): Promise<readonly PluginSummary[]> {
  const id = deps.parse(request);

  return deps.uninstall(id, (disable) =>
    deps.run(id, createUninstallRuntime(deps.sources, disable)),
  );
}

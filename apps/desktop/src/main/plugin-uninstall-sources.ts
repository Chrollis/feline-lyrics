import type { DiscoveredPlugin } from '@felyrics/plugin-discovery';
import type { PluginManifest } from '@felyrics/plugin-manifest';
import type { PluginHosts } from '@felyrics/plugin-lifecycle';

import type { PluginSummary } from '../preload/api.js';
import type { HostPaths } from './host-paths.js';
import type { UninstallRuntimeSources } from './plugin-uninstall-adapter.js';

/** The live state and functions an uninstall sources table is built from. */
export interface UninstallSourceDependencies {
  /** The current host paths, read per call so a settings change is honoured. */
  readonly hostPaths: () => HostPaths;
  readonly removePluginFiles: (
    id: string,
    roots: Pick<HostPaths, 'userPluginsRoot' | 'pluginEnvsRoot' | 'cacheDir'>,
  ) => Promise<void>;
  /** The host table, or null before startup finishes and after shutdown. */
  readonly hosts: () => Pick<PluginHosts, 'remove'> | null;
  /** The discovery table as it stands now. */
  readonly discovered: () => readonly DiscoveredPlugin[];
  /** Replaces the discovery table with the filtered one. */
  readonly setDiscovered: (next: DiscoveredPlugin[]) => void;
  readonly find: (id: string) => PluginManifest;
  readonly removeBackend: (id: string) => Promise<void>;
  readonly jobIds: { delete(id: string): unknown };
  readonly list: () => Promise<readonly PluginSummary[]> | readonly PluginSummary[];
}

/**
 * The live uninstall sources, with the three bodies the adapter only forwards.
 *
 * `removeFiles` re-reads the host paths so it removes from the roots in force
 * when the uninstall runs, not when the factory was built. `removeHost` skips a
 * missing host table: uninstall can run before startup finished or after
 * shutdown, when there is no handle to drop. `forgetDiscovered` drops exactly
 * the matching user row, so a builtin row or another user plugin keeps its
 * discovery entry.
 */
export function createUninstallSources(
  deps: UninstallSourceDependencies,
): UninstallRuntimeSources {
  return {
    find: deps.find,
    removeFiles: (target) => deps.removePluginFiles(target, deps.hostPaths()),
    removeBackend: deps.removeBackend,
    removeHost: (target) => {
      const hosts = deps.hosts();

      if (hosts !== null) {
        hosts.remove(target);
      }
    },
    forgetDiscovered: (target) => {
      deps.setDiscovered(
        deps
          .discovered()
          .filter(
            (plugin) => !(plugin.root === 'user' && plugin.manifest.id === target),
          ),
      );
    },
    jobIds: deps.jobIds,
    list: deps.list,
  };
}

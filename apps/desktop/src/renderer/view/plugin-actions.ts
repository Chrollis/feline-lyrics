import type { PluginSummary } from '../../preload/api.js';

/** What the plugin list may offer for one row. */
export interface PluginActions {
  readonly canEnable: boolean;
  readonly canDisable: boolean;
  readonly canUninstall: boolean;
}

/** The row fields the actions depend on; the rest of a summary is irrelevant. */
export type PluginActionRow = Pick<
  PluginSummary,
  'state' | 'builtin' | 'uninstallable'
>;

/**
 * The buttons one plugin row owns.
 *
 * A FAILED row offers no Enable/Disable: there is no host to start or stop. A
 * discovery failure also carries a message saying why; a live row that failed
 * after loading has none. Uninstall follows the main-process
 * `uninstallable` flag, never the row's own state: a discovery failure has no
 * package and clears it, while a live user plugin keeps it even after a load
 * failure, where removing the broken install is the useful action. A builtin
 * row is enabled by the app at startup and can never be uninstalled, so it
 * offers nothing either. A live user row offers Disable while it is active and
 * Enable otherwise.
 */
export function pluginActions(plugin: PluginActionRow): PluginActions {
  const failed = plugin.state === 'FAILED';
  const builtin = plugin.builtin === true;
  const canDisable = !failed && !builtin && plugin.state === 'ACTIVE';

  return {
    canEnable: !failed && !builtin && !canDisable,
    canDisable,
    canUninstall: plugin.uninstallable,
  };
}

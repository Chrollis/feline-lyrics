import type { PluginManifest } from '@felyrics/plugin-manifest';

/** What an uninstall has to touch besides the three directories. */
export interface UserPluginUninstallRuntime<T> {
  /** The discovered user plugin; throws for a builtin or an unknown id. */
  readonly find: (id: string) => PluginManifest;
  /** Disables the host and stops the backend; ordered by the controller. */
  readonly disable: (id: string) => Promise<unknown>;
  /** Removes the environment, the job files and then the package. */
  readonly removeFiles: (id: string) => Promise<void>;
  /** Drops the backend route; it must happen before the host handle goes. */
  readonly removeBackend: (id: string) => Promise<void>;
  readonly removeHost: (id: string) => void;
  readonly forgetDiscovered: (id: string) => void;
  readonly jobIds: { delete(id: string): unknown };
  readonly list: () => Promise<readonly T[]> | readonly T[];
}

/**
 * Uninstalls one user plugin in the order the app depends on.
 *
 * Looking the plugin up first means a builtin or unknown id changes nothing,
 * not even a disabled host. Disabling comes next, so a failure leaves the
 * plugin installed and running as before. The files go third: the package is
 * last inside the injected remover, so a failure there leaves the plugin
 * discovered and disabled, where the same uninstall can retry. Only then do the
 * runtime entries go, the backend route before the host handle, and the list is
 * read last.
 */
export async function uninstallUserPlugin<T>(
  id: string,
  runtime: UserPluginUninstallRuntime<T>,
): Promise<readonly T[]> {
  runtime.find(id);

  await runtime.disable(id);

  await runtime.removeFiles(id);

  await runtime.removeBackend(id);
  runtime.removeHost(id);
  runtime.forgetDiscovered(id);
  runtime.jobIds.delete(id);

  return runtime.list();
}

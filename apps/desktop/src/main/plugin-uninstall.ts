import { rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { BackendError, type HostPaths } from '@felyrics/host';

/**
 * Removing a user plugin has three pieces on disk: the Python environment
 * provisioned for it, the job files its backend wrote, and the package the user
 * installed. Nothing else belongs to the app -- plugin storage is the plugin's
 * data, kept across reinstalls, so an uninstall never names it.
 */
export type PluginFileRoots = Pick<
  HostPaths,
  'userPluginsRoot' | 'pluginEnvsRoot' | 'cacheDir'
>;

export interface PluginFilePaths {
  readonly environment: string;
  readonly jobs: string;
  readonly package: string;
}

/**
 * The seam created for the tests: a fake remove can reject on the second path
 * and prove the package is only attempted after the other two.
 */
export type RemovePluginEntry = (path: string) => Promise<void>;

export interface RemovePluginFilesOptions {
  readonly remove?: RemovePluginEntry;
}

/** A manifest id is one path segment, so it can never step outside a root. */
function assertPluginId(id: string): void {
  if (
    id.length === 0 ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    /[\\/]/.test(id)
  ) {
    throw new BackendError(
      'protocol/bad-request',
      `plugin id ${JSON.stringify(id)} is not a safe path segment`,
    );
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), path);

  if (rel.length === 0 || isAbsolute(rel)) {
    return false;
  }

  return rel.split(/[\\/]/, 1)[0] !== '..';
}

function resolveInside(root: string, path: string): string {
  if (!inside(root, path)) {
    throw new BackendError(
      'protocol/bad-request',
      `plugin path ${path} is outside ${root}`,
    );
  }

  return path;
}

/**
 * The three directories an uninstall removes, in the order it removes them.
 * The environment and the job files are app-owned caches; the package is the
 * user's install, so it goes last and a failure before it leaves the plugin
 * visible in the list.
 */
export function pluginFilePaths(
  id: string,
  roots: PluginFileRoots,
): PluginFilePaths {
  assertPluginId(id);

  return {
    environment: resolveInside(roots.pluginEnvsRoot, resolve(roots.pluginEnvsRoot, id)),
    jobs: resolveInside(roots.cacheDir, resolve(roots.cacheDir, 'jobs', id)),
    package: resolveInside(roots.userPluginsRoot, resolve(roots.userPluginsRoot, id)),
  };
}

const removeTree: RemovePluginEntry = async (path) => {
  await rm(path, { recursive: true, force: true });
};

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Removes the three directories. A directory that is already gone is the
 * expected state on a retry, so it is not an error; anything else stops the
 * removal where it happened, which is why the package is last.
 */
export async function removePluginFiles(
  id: string,
  roots: PluginFileRoots,
  options: RemovePluginFilesOptions = {},
): Promise<void> {
  const paths = pluginFilePaths(id, roots);
  const remove = options.remove ?? removeTree;

  for (const path of [paths.environment, paths.jobs, paths.package]) {
    try {
      await remove(path);
    } catch (error) {
      if (!missing(error)) {
        throw error;
      }
    }
  }
}

export interface PluginUninstallActions<T> {
  /** Disables the hosts and stops the backend; must wait a pending enable. */
  readonly disable: (id: string) => Promise<unknown>;
  readonly removeFiles: (id: string) => Promise<void>;
  /** Drops the runtime entries only once the files are gone. */
  readonly forget: (id: string) => Promise<void> | void;
  readonly list: () => Promise<readonly T[]> | readonly T[];
}

/**
 * The order is the contract: disabling comes first (a failure leaves the
 * plugin installed and running as before), file removal second (a failure
 * leaves it installed but disabled, where a retry starts), and forgetting the
 * runtime entry last, when nothing on disk still refers to it.
 */
export async function uninstallPlugin<T>(
  id: string,
  actions: PluginUninstallActions<T>,
): Promise<readonly T[]> {
  await actions.disable(id);
  await actions.removeFiles(id);
  await actions.forget(id);

  return actions.list();
}

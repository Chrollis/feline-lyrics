import { app } from 'electron';
import { resolve } from 'node:path';

import {
  assertWritableRoots,
  defaultSettings,
  ensureSettingsFile,
  loadSettings,
  resolveActiveBackend,
  resolveActivePlugin,
  resolveSettingsPath,
  ToolchainError,
  type Settings,
  type SettingsInputs,
  type ToolchainPaths,
} from '@felyrics/toolchain';

import { BackendPool } from './backend-pool.js';
import {
  configureBackends as configure,
  type BackendPlugins,
  type BackendService,
} from './backend-registry.js';
import {
  resolveHostPaths,
  type HostPathInputs,
  type HostPaths,
} from './host-paths.js';
import { createProcessJob } from './process-job.js';

/** The resolved layout, replaced after every settings load. */
let current: HostPaths | null = null;

function hostPathInputs(): HostPathInputs {
  return {
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userData: app.getPath('userData'),
  };
}

function settingsInputs(): SettingsInputs {
  const inputs = hostPathInputs();

  return {
    packaged: inputs.packaged,
    userData: inputs.userData,
    repoRoot: resolve(inputs.appPath, '..', '..'),
  };
}

/**
 * The file the app reads for settings. Exported so the failure window can name
 * the file it is asking the user to edit.
 */
export function hostSettingsPath(): string {
  return resolveSettingsPath(settingsInputs());
}

/**
 * Reads `settings.json` and caches the layout it describes. Called before
 * provisioning, and again on Retry, so an edited file is picked up without a
 * restart.
 */
export async function loadHostPaths(): Promise<HostPaths> {
  const inputs = hostPathInputs();
  const settingsInputsValue = settingsInputs();
  const file = hostSettingsPath();
  await ensureSettingsFile(file);
  const settings = await loadSettings(file);
  const defaults = defaultSettings(settingsInputsValue);
  const merged: Required<Settings> = {
    backendRoot: settings.backendRoot ?? defaults.backendRoot,
    cacheDir: settings.cacheDir ?? defaults.cacheDir,
    tempDir: settings.tempDir ?? defaults.tempDir,
    userPluginsRoot: settings.userPluginsRoot ?? defaults.userPluginsRoot,
  };

  assertWritableRoots(merged, file, inputs.userData);
  current = resolveHostPaths(inputs, merged);

  return current;
}

/**
 * Where the four directories live for this process. Development points at the
 * repository so the CLI and the app see the same backend; a packaged app keeps
 * its writable state under userData. Before the first settings load these are
 * the build-kind defaults.
 *
 * Exported because the plugin hosts and the `app://job` handler have to serve
 * exactly the directories the backend was started with, and a second copy of
 * these rules would drift.
 */
export function hostPaths(): HostPaths {
  if (current !== null) {
    return current;
  }

  return resolveHostPaths(hostPathInputs());
}

/** The two directories the toolchain half still needs. */
export function resolvePaths(): ToolchainPaths {
  const host = hostPaths();

  return {
    cacheDir: host.cacheDir,
    backendRoot: host.backendRoot,
  };
}

async function createPool(plugins: BackendPlugins): Promise<BackendService> {
  const active = await resolveActiveBackend(plugins.host.backendRoot);

  if (active === null) {
    throw new ToolchainError(
      'backend/not-provisioned',
      `no active backend manifest at ${plugins.host.backendRoot}`,
    );
  }

  return new BackendPool({
    cacheDir: plugins.host.cacheDir,
    cwd: active.backendRoot,
    builtinPython: active.venvPython,
    builtin: plugins.builtin,
    user: plugins.user,
    userPython: async (id) => {
      const pluginRoot = resolve(plugins.host.pluginEnvsRoot, id);
      const active = await resolveActivePlugin(pluginRoot);

      if (active === null) {
        throw new ToolchainError(
          'backend/not-provisioned',
          `no active environment manifest for plugin ${id}`,
        );
      }

      return active.venvPython;
    },
    // On Windows every backend gets a job; its tree dies with the handle even
    // when this process cannot run `taskkill`. Other platforms rely on the
    // process group the service creates for itself.
    ...(process.platform === 'win32' ? { createJob: createProcessJob } : {}),
  });
}

/**
 * Hands the discovered plugins to the pool. Called after discovery, before the
 * first request. The previous pool is closed first: a retry must not leave the
 * processes it started behind.
 */
export async function configureBackends(
  plugins: BackendPlugins,
): Promise<void> {
  await configure(plugins, createPool);
}

export {
  addUserBackend,
  callBackend,
  pingBackend,
  removeUserBackend,
  shutdownBackend,
  stopPluginBackend,
} from './backend-registry.js';
export type { BackendPlugins, BackendService } from './backend-registry.js';

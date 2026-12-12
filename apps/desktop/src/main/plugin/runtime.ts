import { dialog, utilityProcess } from 'electron';
import { join } from 'node:path';

import { BackendError, PluginHosts } from '@felyrics/plugin-lifecycle';
import {
  discoverPlugins,
  type DiscoveredPlugin,
  type DiscoveryIssue,
  type PluginManifest,
} from '@felyrics/plugin-manifest';
import {
  createUtilityChannel,
  type PluginTransport,
} from '@felyrics/plugin-transport';
import {
  provisionPluginEnvironment,
  tempRoleRoot,
  withTempDir,
  type ResolvedMirrorConfig,
} from '@felyrics/toolchain';

import type { PluginSummary } from '../../preload/api.js';
import {
  addUserBackend,
  callBackend,
  configureBackends,
  hostPaths,
  removeUserBackend,
  resolvePaths,
  stopPluginBackend,
} from '../backend/backend.js';
import type { PluginPackage } from '../protocol/plugin-protocol.js';
import { restartBuiltinHosts, shutdownHosts } from './boot.js';
import { UserPluginController, readPluginProject } from './enable.js';
import { parsePluginCall, pluginIdFromRequest } from './ipc.js';
import { installPickedPlugin } from './install-runtime.js';
import { installPluginDirectory } from './install.js';
import { mergePluginList } from './list.js';
import { removePluginFiles } from './uninstall.js';
import { uninstallUserPluginRequest as uninstallUserPluginRequestAdapter } from './uninstall-adapter.js';
import { uninstallUserPlugin as uninstallUserPluginRuntime } from './uninstall-runtime.js';
import { createUninstallSources } from './uninstall-sources.js';

/** What the plugin runtime needs from the process that owns it. */
export interface PluginRuntimeOptions {
  /** The plugin host entry, built beside the main file as `out/main/utility.js`. */
  readonly utilityEntry: string;
  /** The budget a plugin backend call gets when the caller passes none. */
  readonly backendTimeoutMs: number;
  /** The native picker a plugin may ask for, answered in the main process. */
  readonly pickFile: (
    kind: 'audio' | 'video' | 'any',
  ) => Promise<string | null>;
  /** The mirror configuration loaded by the completed startup. */
  readonly mirrors: () => ResolvedMirrorConfig | null;
}

/**
 * The plugin subsystem the rest of the app holds: the host table, the discovery
 * table and the user-plugin controller stay private to this closure, so no
 * module can replace them behind the app's back.
 */
export interface PluginRuntime {
  /** The live ids `app://job/...` may name; the app roots share this set. */
  readonly jobIds: ReadonlySet<string>;
  /** Discovers the plugins, then starts every builtin. */
  start(pythonVersion: string): Promise<void>;
  /** Stops every host on the way out; may be called before startup ran. */
  shutdown(): Promise<void>;
  /** The quit deadline's last resort: closes utility children without waiting. */
  forceClose(): void;
  list(): readonly PluginSummary[];
  /** The packages `plugin://` may serve right now. */
  packages(): readonly PluginPackage[];
  /** One public method call, validated before it reaches the lifecycle. */
  request(request: unknown): Promise<unknown>;
  install(): Promise<readonly PluginSummary[]>;
  enable(request: unknown): Promise<readonly PluginSummary[]>;
  disable(request: unknown): Promise<readonly PluginSummary[]>;
  uninstall(request: unknown): Promise<readonly PluginSummary[]>;
  /** The per-id controller, exposed for the operations that compose it. */
  userPlugins(): UserPluginController;
}

/**
 * Owns the plugin runtime: discovery, the host table, the backend routes and
 * the user plugin operations. `index.ts` assembles it and keeps only the
 * process-level wiring, as it does for the shell windows.
 */
export function createPluginRuntime(
  options: PluginRuntimeOptions,
): PluginRuntime {
  let pluginHosts: PluginHosts | null = null;
  let pluginFailures: readonly DiscoveryIssue[] = [];
  let discoveredPlugins: readonly DiscoveredPlugin[] = [];
  const builtinIds = new Set<string>();

  /**
   * The ids a `app://job/<plugin>/<job>/<file>` URL may name. Discovery fills it
   * before the main window opens, so a stale URL cannot address a cache
   * directory whose plugin the app no longer has.
   */
  const jobIds = new Set<string>();

  /**
   * Discovers the plugins under the builtin and user roots, then starts every
   * builtin. A user plugin is provisioned later through the renderer's
   * `plugin:enable`; v1 has no host field, so the utility face is the only face
   * and a manifest that declares `felyrics.host` or `felyrics.workers` is refused
   * as invalid. Discovery has already proved each manifest it returns.
   */
  async function start(pythonVersion: string): Promise<void> {
    const discovery = await discoverPlugins(
      [
        { path: hostPaths().builtinPluginsRoot, kind: 'builtin' },
        { path: hostPaths().userPluginsRoot, kind: 'user' },
      ],
      { pythonVersion },
    );

    pluginFailures = discovery.issues;
    discoveredPlugins = discovery.plugins;
    builtinIds.clear();

    for (const plugin of discovery.plugins) {
      jobIds.add(plugin.manifest.id);

      if (plugin.root === 'builtin') {
        builtinIds.add(plugin.manifest.id);
      }
    }

    for (const issue of discovery.issues) {
      console.error('[plugin]', issue.directory, issue.code, issue.message);
    }

    await configureBackends({
      host: hostPaths(),
      // A builtin plugin without a python half contributes no process to the
      // group; a user plugin gets a process only when its environment exists.
      builtin: discovery.plugins
        .filter(
          (plugin) =>
            plugin.root === 'builtin' && plugin.manifest.python !== undefined,
        )
        .map((plugin) => ({
          id: plugin.manifest.id,
          directory: plugin.manifest.directory,
        })),
      user: discovery.plugins
        .filter((plugin) => plugin.root === 'user')
        .map((plugin) => ({
          id: plugin.manifest.id,
          directory: plugin.manifest.directory,
        })),
    });

    pluginHosts = await restartBuiltinHosts(
      pluginHosts ?? undefined,
      discovery.plugins,
      () =>
        new PluginHosts(
          discovery.plugins.map((plugin) => plugin.manifest),
          {
            createChannel: (manifest): PluginTransport =>
              createUtilityChannel({
                fork: () =>
                  utilityProcess.fork(options.utilityEntry, [], {
                    serviceName: manifest.id,
                  }),
              }),
            // The plugin never touches a window: the picker is a host service,
            // answered in the main process where the dialog lives.
            host: {
              pickFile: (pickerOptions) => options.pickFile(pickerOptions.kind),
              // One Python process holds every builtin plugin's backend for now,
              // so the host is the only party that can route a call to it.
              backend: {
                call: (name, params, callOptions) =>
                  callBackend(
                    name,
                    params as Record<string, unknown>,
                    callOptions?.timeoutMs ?? options.backendTimeoutMs,
                  ),
              },
            },
          },
        ),
    );
  }

  /** Hosts plus the directories discovery could not turn into a plugin. */
  function list(): readonly PluginSummary[] {
    return mergePluginList(pluginHosts?.list() ?? [], pluginFailures, {
      user: new Set(
        discoveredPlugins
          .filter((plugin) => plugin.root === 'user')
          .map((plugin) => plugin.manifest.id),
      ),
      builtin: builtinIds,
    });
  }

  /**
   * The packages `plugin://` may serve: discovery knows the absolute directory,
   * and only an ACTIVE host makes its files readable. The list is rebuilt per
   * request so a plugin that stops being active stops being served.
   */
  function packages(): readonly PluginPackage[] {
    const active = new Set(
      (pluginHosts?.list() ?? [])
        .filter((plugin) => plugin.state === 'ACTIVE')
        .map((plugin) => plugin.id),
    );

    return discoveredPlugins
      .filter((plugin) => active.has(plugin.manifest.id))
      .map((plugin) => ({
        id: plugin.manifest.id,
        directory: plugin.manifest.directory,
      }));
  }

  /** One public method call, validated before it reaches the lifecycle. */
  async function request(request: unknown): Promise<unknown> {
    if (pluginHosts === null) {
      throw new BackendError(
        'core/not-ready',
        'the plugin hosts are not enabled',
      );
    }

    const { name, params, timeoutMs } = parsePluginCall(request);

    return pluginHosts.request(
      name,
      params as Record<string, unknown>,
      timeoutMs,
    );
  }

  function findUserPlugin(id: string): DiscoveredPlugin {
    const plugin = discoveredPlugins.find(
      (candidate) => candidate.root === 'user' && candidate.manifest.id === id,
    );

    if (plugin === undefined) {
      throw new BackendError(
        'core/not-ready',
        `no user plugin ${id} is installed`,
      );
    }

    return plugin;
  }

  function findUserManifest(id: string): PluginManifest {
    return findUserPlugin(id).manifest;
  }

  /**
   * Installs a plugin package the user picked and makes it visible as PENDING.
   * The runtime still only runs it after an explicit `enabled`.
   */
  async function install(): Promise<readonly PluginSummary[]> {
    const picked = await dialog.showOpenDialog({
      title: 'Choose a plugin directory',
      properties: ['openDirectory'],
    });

    if (picked.canceled || picked.filePaths[0] === undefined) {
      return list();
    }

    return installPickedPlugin(picked.filePaths[0], {
      pluginsRoot: hostPaths().userPluginsRoot,
      install: installPluginDirectory,
      discovered: () => discoveredPlugins,
      addDiscovered: (manifest) => {
        discoveredPlugins = [...discoveredPlugins, { manifest, root: 'user' }];
      },
      jobIds,
      hosts: () => pluginHosts,
      addUserBackend,
      list,
    });
  }

  async function provisionUserPlugin(
    id: string,
    manifest: PluginManifest,
  ): Promise<void> {
    if (manifest.python === undefined) {
      return;
    }

    const python = manifest.python;
    const hosts = pluginHosts;
    const mirrors = options.mirrors();

    if (hosts === null || mirrors === null) {
      throw new BackendError(
        'core/not-ready',
        'the plugin hosts are not enabled',
      );
    }

    const host = hostPaths();
    const backendDirectory = join(manifest.directory, 'backend');
    const project = await readPluginProject(id, backendDirectory);

    await withTempDir(
      'plugin-env-',
      (tempDir) =>
        provisionPluginEnvironment({
          paths: resolvePaths(),
          envRoot: host.pluginEnvsRoot,
          id,
          projectDir: project.projectDir,
          importPaths: [host.hostBackendRoot, backendDirectory],
          tempDir,
          packageSources: mirrors.packages,
          module: python.module,
          attribute: python.attribute,
        }),
      tempRoleRoot(host.tempDir, 'app'),
    );
  }

  const userPlugins = new UserPluginController(findUserManifest, {
    provision: provisionUserPlugin,
    enableHost: async (id) => {
      const hosts = pluginHosts;

      if (hosts === null) {
        throw new BackendError(
          'core/not-ready',
          'the plugin hosts are not enabled',
        );
      }

      await hosts.enable(id);
    },
    disableHost: async (id) => {
      if (pluginHosts !== null) {
        await pluginHosts.disable(id);
      }
    },
    stopBackend: stopPluginBackend,
    list,
  });

  async function enable(request: unknown): Promise<readonly PluginSummary[]> {
    return userPlugins.enable(pluginIdFromRequest(request));
  }

  async function disable(request: unknown): Promise<readonly PluginSummary[]> {
    return userPlugins.disable(pluginIdFromRequest(request));
  }

  /**
   * Uninstalls one user plugin. The adapter parses the request and the
   * controller orders it against an enable in flight; the runtime finds the
   * plugin (refusing a builtin or unknown id), disables it, removes the
   * environment, the job files and the package, and only then forgets the
   * backend route, the host handle and the discovery entry. The package is
   * removed last, so a failure leaves a plugin the same call can retry.
   */
  async function uninstall(
    request: unknown,
  ): Promise<readonly PluginSummary[]> {
    return uninstallUserPluginRequestAdapter(request, {
      parse: pluginIdFromRequest,
      run: uninstallUserPluginRuntime,
      sources: createUninstallSources({
        hostPaths,
        removePluginFiles,
        hosts: () => pluginHosts,
        discovered: () => discoveredPlugins,
        setDiscovered: (next) => {
          discoveredPlugins = next;
        },
        find: findUserManifest,
        removeBackend: removeUserBackend,
        jobIds,
        list,
      }),
      uninstall: (id, run) => userPlugins.uninstall(id, run),
    });
  }

  /**
   * Closes plugin hosts on the way out. The table stays reachable until the
   * stops finish so the quit deadline can force-close a host that is still
   * busy; it is cleared in `finally` even when one of them fails.
   */
  async function shutdown(): Promise<void> {
    const hosts = pluginHosts;

    if (hosts === null) {
      return;
    }

    try {
      await shutdownHosts(hosts);
    } finally {
      if (pluginHosts === hosts) {
        pluginHosts = null;
      }
    }
  }

  function forceClose(): void {
    pluginHosts?.forceClose();
  }

  return {
    jobIds,
    start,
    shutdown,
    forceClose,
    list,
    packages,
    request,
    install,
    enable,
    disable,
    uninstall,
    userPlugins: () => userPlugins,
  };
}

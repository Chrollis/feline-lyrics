import {
  BackendError,
  startService,
  type ServiceClient,
  type ServiceJob,
  type ServiceOptions,
} from '@felyrics/plugin-lifecycle';

/**
 * One backend process for the builtin plugins, and one for each user plugin.
 *
 * The split is the isolation boundary the plugin contract promises: a user
 * plugin's import of a package cannot disturb the builtin group, and stopping
 * one plugin is closing one process. The builtin group is a group on purpose --
 * those plugins ship together, share one venv, and are enabled and stopped as a
 * unit.
 */
export interface PooledPlugin {
  readonly id: string;
  readonly directory: string;
}

export interface BackendPoolOptions {
  readonly cacheDir: string;
  /** The builtin backend root; the host module and the venv live under it. */
  readonly cwd: string;
  /** The interpreter of the builtin group. */
  readonly builtinPython: string;
  readonly builtin: readonly PooledPlugin[];
  readonly user: readonly PooledPlugin[];
  /** The interpreter of one user plugin's environment, provisioned earlier. */
  readonly userPython: (id: string) => string | Promise<string>;
  /** The OS container for one backend tree; the desktop app supplies a job. */
  readonly createJob?: () => ServiceJob;
  /** How long a close lets a backend exit before it is killed. */
  readonly closeTimeoutMs?: number;
  /** A test seam; the default is the real spawn. */
  readonly start?: (options: ServiceOptions) => ServiceClient;
}

function hostArgs(
  cacheDir: string,
  plugins: readonly PooledPlugin[],
): string[] {
  const args = ['-m', 'felyrics_host', '--cache', cacheDir];

  for (const plugin of plugins) {
    args.push('--plugin', plugin.id, '--plugin-dir', plugin.directory);
  }

  return args;
}

export class BackendPool {
  readonly #options: BackendPoolOptions;
  readonly #start: (options: ServiceOptions) => ServiceClient;
  readonly #builtinIds: Set<string>;
  readonly #userById: Map<string, PooledPlugin>;

  #builtin: ServiceClient | null = null;
  #builtinPending: Promise<ServiceClient> | null = null;
  readonly #user = new Map<string, ServiceClient>();
  readonly #userPending = new Map<string, Promise<ServiceClient>>();
  #closed = false;

  constructor(options: BackendPoolOptions) {
    this.#options = options;
    this.#start = options.start ?? startService;
    this.#builtinIds = new Set(options.builtin.map((plugin) => plugin.id));
    this.#userById = new Map(
      options.user.map((plugin) => [plugin.id, plugin] as const),
    );
  }

  /**
   * Routes one backend call by the plugin id in its name. The lifecycle layer
   * already sent `${pluginId}/${shortName}`, so the id is the routing key and
   * the method that follows is what the backend sees.
   */
  async call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const slash = method.indexOf('/');

    if (slash <= 0 || slash === method.length - 1) {
      throw new BackendError(
        'protocol/unknown-method',
        `"${method}" is not a plugin method name`,
      );
    }

    const id = method.slice(0, slash);
    const service = await this.#serviceFor(id);

    return service.request<T>(method, params, { timeoutMs });
  }

  async ping(timeoutMs = 5_000): Promise<unknown> {
    const service = await this.#builtinService();

    return service.request('ping', {}, { timeoutMs });
  }

  async #serviceFor(id: string): Promise<ServiceClient> {
    if (this.#builtinIds.has(id)) {
      return this.#builtinService();
    }

    if (this.#userById.has(id)) {
      return this.#userService(id);
    }

    throw new BackendError(
      'core/not-ready',
      `no backend process is configured for ${id}`,
    );
  }

  #builtinService(): Promise<ServiceClient> {
    if (this.#builtin) {
      return Promise.resolve(this.#builtin);
    }

    this.#builtinPending ??= Promise.resolve()
      .then(() =>
        this.#start(
          this.#serviceOptions(
            this.#options.builtinPython,
            this.#options.builtin,
            'builtin',
          ),
        ),
      )
      .then(async (service) => {
        if (this.#closed) {
          await service.close();
          throw new BackendError(
            'core/not-ready',
            'the backend pool is closed',
          );
        }

        this.#builtin = service;

        return service;
      })
      .finally(() => {
        this.#builtinPending = null;
      });

    return this.#builtinPending;
  }

  #userService(id: string): Promise<ServiceClient> {
    const running = this.#user.get(id);

    if (running) {
      return Promise.resolve(running);
    }

    const pending = this.#userPending.get(id);

    if (pending) {
      return pending;
    }

    const plugin = this.#userById.get(id)!;
    const launching = Promise.resolve()
      .then(async () =>
        this.#start(
          this.#serviceOptions(
            await this.#options.userPython(id),
            [plugin],
            id,
          ),
        ),
      )
      .then(async (service) => {
        if (this.#closed) {
          await service.close();
          throw new BackendError(
            'core/not-ready',
            'the backend pool is closed',
          );
        }

        this.#user.set(id, service);

        return service;
      })
      .finally(() => {
        this.#userPending.delete(id);
      });

    this.#userPending.set(id, launching);

    return launching;
  }

  #serviceOptions(
    pythonExe: string,
    plugins: readonly PooledPlugin[],
    label: string,
  ): ServiceOptions {
    return {
      pythonExe,
      args: hostArgs(this.#options.cacheDir, plugins),
      cwd: this.#options.cwd,
      ...(this.#options.createJob === undefined
        ? {}
        : { createJob: this.#options.createJob }),
      ...(this.#options.closeTimeoutMs === undefined
        ? {}
        : { closeTimeoutMs: this.#options.closeTimeoutMs }),
      onStderr: (line) => {
        console.error(`[backend:${label}]`, line);
      },
      onProtocolError: (line, error) => {
        console.error(`[backend:${label}]`, line, error.message);
      },
      onStopError: (error) => {
        console.error(`[backend:${label}] stop failed`, error);
      },
    };
  }

  /**
   * Adds a plugin installed while the app runs. The pool is the routing table
   * for the backend processes, so a plugin that only reached `PluginHosts`
   * would activate its TS face and then fail at its first backend call.
   */
  addUser(plugin: PooledPlugin): void {
    if (this.#builtinIds.has(plugin.id) || this.#userById.has(plugin.id)) {
      throw new BackendError(
        'core/duplicate-id',
        `${plugin.id} already has a backend entry`,
      );
    }

    this.#userById.set(plugin.id, plugin);
  }

  /** Stops one user plugin's process; the next call spawns it again. */
  async stop(id: string): Promise<void> {
    const pending = this.#userPending.get(id);

    if (pending) {
      // A stop that races a start must wait for it, or the process appears in
      // the map after the stop returns and nothing ever closes it.
      await pending.catch(() => undefined);
    }

    const service = this.#user.get(id);

    this.#user.delete(id);

    if (service) {
      await service.close();
    }
  }

  /**
   * Forgets one user plugin once it is uninstalled: waits a start in flight so
   * the process cannot appear after the route is gone, closes the process, and
   * removes both the route and the plugin's directory entry.
   *
   * A builtin plugin is refused: its process is the shared builtin group, and
   * closing it would stop every builtin plugin rather than one user plugin.
   */
  async removeUser(id: string): Promise<void> {
    if (this.#builtinIds.has(id)) {
      throw new BackendError(
        'core/not-ready',
        `${id} is a builtin plugin and has no user backend route`,
      );
    }

    const pending = this.#userPending.get(id);

    if (pending) {
      await pending.catch(() => undefined);
    }

    const service = this.#user.get(id);

    this.#user.delete(id);
    this.#userById.delete(id);

    if (service) {
      await service.close();
    }
  }

  /** Closes every process; the pool is not reused after close. */
  async close(): Promise<number | null> {
    this.#closed = true;

    const pending = [
      this.#builtinPending,
      ...this.#userPending.values(),
    ].filter((entry): entry is Promise<ServiceClient> => entry !== null);

    await Promise.all(pending.map((entry) => entry.catch(() => undefined)));

    const clients = [
      ...(this.#builtin === null ? [] : [this.#builtin]),
      ...this.#user.values(),
    ];

    this.#builtin = null;
    this.#user.clear();

    // Every close runs at the same time: each one is bounded by its own
    // service, and making three Python processes wait for each other would
    // turn one slow backend into a quit that takes three timeouts.
    const results = await Promise.allSettled(
      clients.map((client) => client.close()),
    );

    let code: number | null = null;

    for (const result of results) {
      if (result.status === 'fulfilled') {
        code = result.value ?? code;
      } else {
        // One backend that fails to close must not keep the others open.
        console.error('[backend] close failed', result.reason);
      }
    }

    return code;
  }
}

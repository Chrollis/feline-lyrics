import { BackendError } from '@felyrics/plugin-lifecycle';
import type { PluginManifest } from '@felyrics/plugin-manifest';
import { readRequirements } from '@felyrics/toolchain';

import type { PluginSummary } from '../../preload/api.js';

/**
 * What enabling a user plugin has to do before its host may activate it.
 *
 * A plugin without a python backend has no environment to build, so the venv
 * step is skipped rather than failing on a missing requirements file.
 */
export interface UserEnablePlan {
  readonly provision: boolean;
}

export function planUserEnable(manifest: PluginManifest): UserEnablePlan {
  return { provision: manifest.python !== undefined };
}

/**
 * Reads a user plugin's requirements, naming the missing file as a manifest
 * error. `readRequirements` throws ENOENT, which the IPC layer would flatten
 * into `ipc/unexpected`; the builtin path already treats a missing file as
 * `core/manifest-invalid`, and the two must read the same to the user.
 */
export function readPluginRequirements(
  id: string,
  backendDirectory: string,
  read: (directory: string) => readonly string[] = readRequirements,
): readonly string[] {
  try {
    return read(backendDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new BackendError(
        'core/manifest-invalid',
        `${id}: backend/requirements.txt is missing`,
      );
    }

    throw error;
  }
}

/**
 * Runs `run` once per id; a second call while the first is in flight gets the
 * same promise. `uv venv --clear` writes one directory per id, so two enables
 * racing would have the second clear the environment the first is building.
 */
export function oncePerId<T>(
  pending: Map<string, Promise<T>>,
  id: string,
  run: () => Promise<T>,
): Promise<T> {
  const running = pending.get(id);

  if (running !== undefined) {
    return running;
  }

  const task = run().finally(() => {
    if (pending.get(id) === task) {
      pending.delete(id);
    }
  });

  pending.set(id, task);

  return task;
}

/** What the controller needs from the app: no Electron, no globals. */
export interface UserPluginActions {
  provision(id: string, plugin: PluginManifest): Promise<void>;
  enableHost(id: string): Promise<void>;
  disableHost(id: string): Promise<void>;
  stopBackend(id: string): Promise<void>;
  list(): Promise<readonly PluginSummary[]> | readonly PluginSummary[];
}

/**
 * Enabling a user plugin is two operations with one failure story: build its
 * environment first (so a missing dependency is reported before any plugin code
 * runs), then let the host table activate it. The backend process starts on the
 * first method call, so an enabled plugin with no traffic costs no process.
 *
 * One controller per app keeps the per-id in-flight map and one operation chain
 * per id; two windows or a double-clicked button must not build the same venv
 * twice, and an uninstall must not race an enable's provisioning.
 */
export class UserPluginController {
  readonly #pending = new Map<string, Promise<readonly PluginSummary[]>>();
  readonly #tail = new Map<string, Promise<void>>();
  readonly #uninstalled = new Set<string>();
  readonly #find: (id: string) => PluginManifest;
  readonly #actions: UserPluginActions;

  constructor(
    find: (id: string) => PluginManifest,
    actions: UserPluginActions,
  ) {
    this.#find = find;
    this.#actions = actions;
  }

  enable(id: string): Promise<readonly PluginSummary[]> {
    return oncePerId(this.#pending, id, () =>
      this.#run(id, async () => {
        const manifest = this.#find(id);

        if (planUserEnable(manifest).provision) {
          await this.#actions.provision(id, manifest);
        }

        await this.#actions.enableHost(id);

        return this.#actions.list();
      }),
    );
  }

  /** Disable first, then close the process: a closed process cannot answer. */
  disable(id: string): Promise<readonly PluginSummary[]> {
    return this.#run(id, async () => {
      this.#find(id);
      await this.#stop(id);

      return this.#actions.list();
    });
  }

  /**
   * Serializes one uninstall against every other operation for the id.
   *
   * The callback composes the disk and runtime work; `disable` is handed back so
   * it runs inside the same slot, after any enable already in flight. A second
   * uninstall after a successful one answers the current list: the plugin is
   * already gone, which is the state the caller asked for.
   */
  uninstall(
    id: string,
    run: (
      disable: (id: string) => Promise<void>,
    ) => Promise<readonly PluginSummary[]>,
  ): Promise<readonly PluginSummary[]> {
    return this.#run(id, async () => {
      if (this.#uninstalled.has(id) && !this.#installed(id)) {
        return this.#actions.list();
      }

      this.#find(id);
      const result = await run((target) => this.#stop(target));

      this.#uninstalled.add(id);

      return result;
    });
  }

  async #stop(id: string): Promise<void> {
    await this.#actions.disableHost(id);
    await this.#actions.stopBackend(id);
  }

  #installed(id: string): boolean {
    try {
      this.#find(id);

      return true;
    } catch {
      return false;
    }
  }

  /**
   * The per-id chain: every operation starts after the previous one settled.
   * `oncePerId` still collapses concurrent enables to the same promise, so this
   * queue is what orders enable against disable and uninstall.
   */
  #run<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#tail.get(id) ?? Promise.resolve();
    const task = previous.then(operation);
    const settled = task.then(
      () => undefined,
      () => undefined,
    );

    this.#tail.set(id, settled);
    void settled.then(() => {
      if (this.#tail.get(id) === settled) {
        this.#tail.delete(id);
      }
    });

    return task;
  }
}

import { join } from 'node:path';

import {
  clearStaleTempEntries,
  clearTempDir,
  ensureOwnedTempRoot,
  mirrorConfigPath,
  tempRoleRoot,
  ToolchainError,
  type ReadyMarker,
  type ResolvedMirrorConfig,
} from '@felyrics/toolchain';

import {
  hostPaths,
  hostSettingsPath,
  loadHostPaths,
  resolvePaths,
} from '../backend/backend.js';
import type { ShellWindows } from '../shell/window.js';
import { loadOrCreateMirrorConfig } from './mirror-config.js';
import { describeFailure, runStartup, type StartupStatus } from './startup.js';
import {
  beginStartup,
  settleStartup,
  withDeadline,
  type StartupAttempt,
} from './startup-attempt.js';
import type { PluginRuntime } from '../plugin/runtime.js';

/**
 * The startup attempt: one run at a time, the latest status kept for a window
 * that asks after the fact, and `start` safe to call from Retry/Rebuild.
 */
export interface Boot {
  start(force?: boolean): Promise<void>;
  latest(): StartupStatus | null;
}

/** Everything the attempt touches outside its own closure, injected once. */
export interface BootOptions {
  readonly windows: ShellWindows;
  readonly plugins: PluginRuntime;
  /** Writes the cache directory the protocol uses once settings are read. */
  setJobsRoot(dir: string): void;
  /** Publishes the resolved mirrors to the plugin runtime. */
  setMirrors(m: ResolvedMirrorConfig | null): void;
  /** Closes the backend pool that outlives the host table. */
  shutdownBackend(): Promise<number | null>;
  readonly fetchImpl: typeof fetch;
  userData(): string;
  /** The log file the progress window's "Open log" opens. */
  openLogPath(): string;
}

/** A dead proxy must not leave the progress window spinning forever. */
const STARTUP_DEADLINE_MS = 10 * 60_000;

/** How long Retry waits for an aborted attempt before refusing to race it. */
const STARTUP_STOP_WAIT_MS = 5_000;

/** Runs the environment check, then opens the real window once it verifies. */
export function createBoot(options: BootOptions): Boot {
  const { windows, plugins } = options;

  let latestStatus: StartupStatus | null = null;
  let starting = false;
  /**
   * The attempt whose work still owns `tempDir` and `backendRoot`. Retry waits
   * for it instead of clearing scratch another provision is still writing.
   */
  let currentAttempt: StartupAttempt<ReadyMarker> | null = null;

  function publishStatus(status: StartupStatus): void {
    latestStatus = status;

    windows.sendStatus(status);
  }

  async function start(force = false): Promise<void> {
    if (starting) {
      return;
    }

    starting = true;

    try {
      // A timed-out attempt keeps running until its abort reaches a boundary. Its
      // scratch and backend root are still in use, so Retry must wait for it to
      // settle before clearing tempDir or starting a second provision.
      const previous = currentAttempt;

      if (previous !== null) {
        const stopped = await settleStartup(previous, STARTUP_STOP_WAIT_MS);

        if (!stopped) {
          publishStatus({
            phase: 'failed',
            code: 'core/timeout',
            title: 'The previous startup attempt is still stopping',
            message:
              'Felyrics is still stopping the previous attempt; retry again in a moment.',
            log: latestStatus?.log ?? [],
          });

          return;
        }

        if (currentAttempt === previous) {
          currentAttempt = null;
        }
      }

      // A retry replaces the host table; stopping the previous hosts first is
      // what keeps the old utility processes from piling up behind the new one.
      await plugins.shutdown();
      // The pool outlives the host table; close it too, or a pool that answered
      // a ping before Retry keeps its Python processes until the app exits.
      await options.shutdownBackend();

      const host = await loadHostPaths().catch((error: unknown) => {
        const failure = describeFailure(error);

        publishStatus({
          phase: 'failed',
          title: 'The settings file is not usable',
          code: failure.code,
          message: failure.message,
          configPath: hostSettingsPath(),
          log: latestStatus?.log ?? [],
        });
        throw error;
      });

      options.setJobsRoot(join(host.cacheDir, 'jobs'));
      const appTempDir = tempRoleRoot(host.tempDir, 'app');

      try {
        await ensureOwnedTempRoot(host.tempDir);
        await clearTempDir(appTempDir);

        const stale = await clearStaleTempEntries(host.tempDir);

        if (stale.length > 0) {
          console.log(`[temp] removed stale: ${stale.join(', ')}`);
        }
      } catch (error) {
        if (error instanceof ToolchainError) {
          const failure = describeFailure(error);

          publishStatus({
            phase: 'failed',
            title: 'The temp directory is not usable',
            code: failure.code,
            message: failure.message,
            configPath: hostSettingsPath(),
            log: latestStatus?.log ?? [],
          });
          throw error;
        }

        // A native EPERM/EBUSY here is residue we could not clear; the next
        // operation recreates whatever it needs.
        console.error(`[temp] could not clear ${appTempDir}`, error);
      }

      const userDataDir = options.userData();
      let mirrors;

      try {
        // Re-read on every attempt: the progress window offers "Open config", and
        // Retry is how the user gets the edited file picked up.
        mirrors = await loadOrCreateMirrorConfig(userDataDir);
        options.setMirrors(mirrors);
      } catch (error) {
        const failure = describeFailure(error);
        publishStatus({
          phase: 'failed',
          title: 'The mirror configuration is not usable',
          code: failure.code,
          message: failure.message,
          configPath: mirrorConfigPath(userDataDir),
          log: latestStatus?.log ?? [],
        });
        throw error;
      }

      const attempt = beginStartup((signal) =>
        runStartup({
          paths: resolvePaths(),
          userDataDir,
          tempDir: appTempDir,
          mirrors,
          fetchImpl: options.fetchImpl,
          hostBackendRoot: hostPaths().hostBackendRoot,
          builtinPluginsRoot: hostPaths().builtinPluginsRoot,
          ...(force ? { force: true } : {}),
          signal,
          onStatus: publishStatus,
        }),
      );

      currentAttempt = attempt;
      void attempt.settled.then(() => {
        if (currentAttempt === attempt) {
          currentAttempt = null;
        }
      });

      const marker = await withDeadline(
        attempt.work,
        () => attempt.controller.abort(),
        STARTUP_DEADLINE_MS,
      ).catch((error: unknown) => {
        if (latestStatus?.phase !== 'failed') {
          const failure = describeFailure(error);
          publishStatus({
            phase: 'failed',
            title: 'The Python environment is not ready',
            code: failure.code,
            message: failure.message,
            log: latestStatus?.log ?? [],
          });
        }

        throw error;
      });

      try {
        await plugins.start(marker.python);
      } catch (error) {
        // A builtin plugin is part of the product: if it cannot start, the app
        // has nothing to offer, so startup fails at the progress window instead
        // of opening a window with dead buttons.
        const failure = describeFailure(error);
        publishStatus({
          phase: 'failed',
          title: 'A builtin plugin could not start',
          code: failure.code,
          message: failure.message,
          log: latestStatus?.log ?? [],
        });
        throw error;
      }

      windows.promote();
    } catch (error) {
      // runStartup already reported the failure; the window stays open with the
      // Retry/Rebuild actions, so this is only for the terminal.
      console.error('[bootstrap]', error);
    } finally {
      starting = false;
    }
  }

  return {
    start,
    latest: () => latestStatus,
  };
}

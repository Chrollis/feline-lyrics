import { existsSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { BackendError } from '@felyrics/plugin-lifecycle';
import { ManifestError } from '@felyrics/plugin-manifest';
import {
  currentPythonAbi,
  currentTarget,
  currentTargetKey,
  doctor,
  readProjectLock,
  readReadyMarker,
  resolveActiveBackend,
  setupBaseEnvironment,
  ToolchainError,
  type ActiveBackendPaths,
  type BaseSetupDependencies,
  type BaseSetupStage,
  type ProvisionStep,
  type ReadyMarker,
  type ResolvedMirrorConfig,
  type ToolchainPaths,
} from '@felyrics/toolchain';

import { planEnvironment } from './environment.js';

export type StartupPhase =
  'checking' | 'installing' | 'verifying' | 'ready' | 'failed';

/** What the progress window renders; one event, one status. */
export interface StartupStatus {
  readonly phase: StartupPhase;
  readonly title: string;
  readonly step?: ProvisionStep;
  /** The last few output lines, newest last. */
  readonly log: readonly string[];
  /** Present when `phase` is failed. */
  readonly code?: string;
  readonly message?: string;
  /** The file this failure is about, when the user can edit it. */
  readonly configPath?: string;
}

/** Kept short: the window shows a tail, and the full log goes to disk. */
const LOG_TAIL = 8;

export interface StartupOptions {
  readonly paths: ToolchainPaths;
  readonly userDataDir: string;
  /** Root for per-run scratch; startup clears leftovers under it. */
  readonly tempDir: string;
  readonly hostBackendRoot: string;
  readonly builtinPluginsRoot: string;
  /** Where the uv/python/package downloads come from, mirrors first. */
  readonly mirrors: ResolvedMirrorConfig;
  /**
   * The network the app downloads with. The main process passes Electron's
   * `net.fetch`, which goes through Chromium and therefore the system proxy;
   * the global Node fetch ignores that proxy and stalls behind it.
   */
  readonly fetchImpl?: typeof fetch;
  /** Rebuild even when the marker matches. */
  readonly force?: boolean;
  /** Set when a timed-out attempt must stop before Retry starts another one. */
  readonly signal?: AbortSignal;
  /** Defaults are production; tests replace the external install/build steps. */
  readonly setupDeps?: StartupSetupDeps;
  readonly onStatus: (status: StartupStatus) => void;
}

export type StartupSetupDeps = BaseSetupDependencies;

/** The line the window shows, and the line a failed install writes to disk. */
export function describeFailure(error: unknown): {
  code: string;
  message: string;
} {
  if (
    error instanceof ManifestError ||
    error instanceof BackendError ||
    error instanceof ToolchainError
  ) {
    return { code: error.code, message: error.message };
  }

  return {
    code: 'core/backend-failed',
    message: error instanceof Error ? error.message : String(error),
  };
}

async function appendLog(
  userDataDir: string,
  lines: readonly string[],
): Promise<void> {
  if (lines.length === 0) {
    return;
  }

  const directory = join(userDataDir, 'logs');

  await mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString();
  await appendFile(
    join(directory, 'provision.log'),
    lines.map((line) => `${stamp} ${line}\n`).join(''),
    'utf8',
  );
}

function progressTitle(
  step: 'uv' | 'python',
  received: number,
  total: number | null,
): string {
  const label = step === 'uv' ? 'Downloading uv' : 'Downloading Python';
  const size = `${(received / (1024 * 1024)).toFixed(1)} MB`;

  return total === null || total <= 0
    ? `${label}: ${size}`
    : `${label}: ${size} / ${(total / (1024 * 1024)).toFixed(1)} MB`;
}

function activeBaseIsReady(
  backend: ActiveBackendPaths | null,
  marker: ReadyMarker | null,
  lockHash: string,
  pythonAbi: string,
  platform: string,
  importPaths: readonly string[],
): boolean {
  if (backend === null || marker === null) {
    return false;
  }

  const imports = [
    ...new Set(importPaths.map((directory) => resolve(directory))),
  ].sort();

  return (
    existsSync(backend.uvExe) &&
    existsSync(backend.venvPython) &&
    marker.lockHash === lockHash &&
    marker.pythonAbi === pythonAbi &&
    marker.platform === platform &&
    marker.imports === imports.join('\n')
  );
}

/**
 * Brings the backend to ready before the main window exists.
 *
 * The marker decides whether anything is installed, but `doctor` runs every
 * time: a marker proves a run finished, not that the venv still imports. The
 * progress window exists for the slow path; a ready backend still gets the
 * verifying step, because that is the step that can fail on a half-deleted venv.
 */
export async function runStartup(
  options: StartupOptions,
): Promise<ReadyMarker> {
  const { onStatus } = options;
  const log: string[] = [];
  const status = (next: StartupStatus): void => {
    onStatus(next);
  };
  const push = (line: string): void => {
    log.push(line);

    if (log.length > LOG_TAIL) {
      log.shift();
    }
  };
  // The window shows live state; the log records the phases.
  const note = (line: string): void => {
    void appendLog(options.userDataDir, [line]).catch(() => {});
  };

  try {
    options.signal?.throwIfAborted();
    status({
      phase: 'checking',
      title: 'Checking the Python environment',
      log,
    });
    note('phase: checking');

    const deps = options.setupDeps ?? {};
    const resolveActive = deps.resolveActive ?? resolveActiveBackend;
    const target = deps.target ?? currentTarget();
    const targetKey = deps.targetKey ?? currentTargetKey();
    const pythonAbi = deps.pythonAbi ?? currentPythonAbi();
    const project = await readProjectLock(options.hostBackendRoot);
    let backend = await resolveActive(options.paths.backendRoot, target);
    let installed = backend === null ? null : await readReadyMarker(backend);
    let environment = await planEnvironment(
      options.hostBackendRoot,
      options.builtinPluginsRoot,
      installed?.python,
    );
    const runDoctor = deps.doctor ?? doctor;
    const doctorReport = async (
      paths: ActiveBackendPaths,
      marker: ReadyMarker | null,
    ) => {
      if (marker?.pythonTool === undefined) {
        return null;
      }

      return runDoctor(paths, {
        requirements: environment.requirements,
        importPaths: environment.importPaths,
        plugins: environment.plugins,
        environment: {
          lockHash: project.lockHash,
          pythonAbi,
          pythonTool: marker.pythonTool,
          platform: targetKey,
        },
        pythonVersion: marker.python,
      });
    };
    const requireDoctor = (
      report: Awaited<ReturnType<typeof doctorReport>>,
    ): void => {
      if (report?.ok === true) {
        return;
      }

      const failed = report?.checks.find((check) => !check.ok);

      throw new BackendError(
        'core/backend-failed',
        failed === undefined
          ? 'the environment did not verify'
          : `${failed.label}: ${failed.detail}`,
      );
    };
    let ready =
      options.force !== true &&
      activeBaseIsReady(
        backend,
        installed,
        project.lockHash,
        pythonAbi,
        targetKey,
        environment.importPaths,
      );

    if (ready && backend !== null) {
      ready = (await doctorReport(backend, installed))?.ok === true;
    }

    const forceBuild = options.force === true || (backend !== null && !ready);

    if (!ready) {
      const stageStatus = (stage: BaseSetupStage): void => {
        const step: ProvisionStep =
          stage === 'uv'
            ? 'uv'
            : stage === 'python'
              ? 'python'
              : stage === 'venv'
                ? 'venv'
                : stage === 'sync'
                  ? 'packages'
                  : stage === 'pth'
                    ? 'pth'
                    : 'marker';
        const title =
          stage === 'uv'
            ? 'Installing uv'
            : stage === 'python'
              ? 'Installing Python'
              : stage === 'venv'
                ? 'Creating the environment'
                : stage === 'sync'
                  ? 'Installing frozen packages'
                  : stage === 'pth'
                    ? 'Wiring import paths'
                    : stage === 'switch'
                      ? 'Switching the active backend'
                      : stage === 'reclaim'
                        ? 'Reclaiming old versions'
                        : 'Writing the ready marker';

        status({ phase: 'installing', title, step, log });
      };

      backend = await setupBaseEnvironment({
        paths: options.paths,
        projectDir: options.hostBackendRoot,
        importPaths: environment.importPaths,
        requirements: environment.requirements,
        plugins: environment.plugins,
        tempDir: options.tempDir,
        mirrors: options.mirrors,
        force: forceBuild,
        dependencies: deps,
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onStage: stageStatus,
        onProgress: (step, received, total) =>
          status({
            phase: 'installing',
            title: progressTitle(step, received, total),
            step,
            log,
          }),
        onOutput: (chunk) => {
          push(chunk.trimEnd());
          status({
            phase: 'installing',
            title: 'Installing frozen packages',
            log,
          });
        },
        onReclaimError: (error) => {
          push(
            `reclamation skipped: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      });

      installed = backend === null ? null : await readReadyMarker(backend);

      if (backend === null || installed === null) {
        throw new ToolchainError(
          'backend/not-provisioned',
          'the active backend environment is not ready',
        );
      }

      environment = await planEnvironment(
        options.hostBackendRoot,
        options.builtinPluginsRoot,
        installed.python,
      );
    }

    if (backend === null) {
      throw new ToolchainError(
        'backend/not-provisioned',
        `no active backend manifest at ${join(options.paths.backendRoot, 'active.json')}`,
      );
    }

    options.signal?.throwIfAborted();

    status({
      phase: 'verifying',
      title: 'Verifying the environment',
      log,
    });
    note('phase: verifying');

    // The install may have picked a newer 3.12 patch than the pinned constant;
    // doctor trusts the marker for the version, not a number in the source.
    const current = await readReadyMarker(backend);
    options.signal?.throwIfAborted();
    if (current?.pythonTool === undefined) {
      throw new ToolchainError(
        'backend/not-provisioned',
        'the active backend marker has no immutable Python tool identity',
      );
    }

    requireDoctor(await doctorReport(backend, current));
    options.signal?.throwIfAborted();

    status({ phase: 'ready', title: 'Ready', log });
    note('phase: ready');

    const verified = await readReadyMarker(backend);

    if (verified === null) {
      throw new BackendError(
        'core/backend-failed',
        'the ready marker disappeared',
      );
    }

    return verified;
  } catch (error) {
    const failure = describeFailure(error);

    push(`${failure.code}: ${failure.message}`);
    await appendLog(options.userDataDir, log);

    if (options.signal?.aborted !== true) {
      status({
        phase: 'failed',
        title: 'The Python environment is not ready',
        code: failure.code,
        message: failure.message,
        log,
      });
    }

    throw error;
  }
}

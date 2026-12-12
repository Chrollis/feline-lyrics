import { join } from 'node:path';

import type { ToolchainPaths } from '../layout/paths.js';
import type { ResolvedMirrorConfig } from '../mirrors.js';
import {
  resolveActiveBackend,
  switchActiveBackend,
  type ActiveBackendPaths,
} from './active.js';
import { withBackendLock, type BackendLockOptions } from './backend-lock.js';
import { doctor, type PluginDoctorSpec } from './doctor.js';
import { installPythonTool } from './download-python.js';
import { readProjectLock } from './environment.js';
import {
  buildEnvironmentCandidate,
  type EnvironmentBuildPhase,
} from './environment-build.js';
import { readReadyMarker, type ReadyMarker } from './ready.js';
import { reclaimBackendVersions } from './retention.js';
import {
  currentTarget,
  currentTargetKey,
  currentPythonAbi,
  type PlatformTarget,
  type TargetKey,
} from './target.js';
import { installUvTool, type RunFrozenSync, type RunUv } from './uv.js';

export type BaseSetupStage =
  'uv' | 'python' | EnvironmentBuildPhase | 'switch' | 'reclaim';

export interface BaseSetupDependencies {
  readonly withLock?: typeof withBackendLock;
  readonly installUv?: typeof installUvTool;
  readonly installPython?: typeof installPythonTool;
  readonly buildEnvironment?: typeof buildEnvironmentCandidate;
  readonly switchActive?: typeof switchActiveBackend;
  readonly resolveActive?: typeof resolveActiveBackend;
  readonly doctor?: typeof doctor;
  readonly reclaim?: typeof reclaimBackendVersions;
  readonly target?: PlatformTarget;
  readonly targetKey?: TargetKey;
  readonly pythonAbi?: string;
  readonly run?: RunUv;
  readonly sync?: RunFrozenSync;
  readonly readUvVersion?: (uvExe: string) => Promise<string>;
  readonly verifyPython?: (
    pythonPath: string,
    version: string,
  ) => Promise<void>;
  readonly lock?: BackendLockOptions;
}

export interface BaseSetupOptions {
  readonly paths: ToolchainPaths;
  readonly projectDir: string;
  readonly importPaths: readonly string[];
  readonly requirements: readonly string[];
  readonly plugins: readonly PluginDoctorSpec[];
  readonly tempDir: string;
  readonly mirrors: ResolvedMirrorConfig;
  readonly force?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly dependencies?: BaseSetupDependencies;
  readonly onStage?: (stage: BaseSetupStage) => void;
  readonly onProgress?: (
    step: 'uv' | 'python',
    received: number,
    total: number | null,
  ) => void;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly onReclaimError?: (error: unknown) => void;
}

function candidate(
  backendRoot: string,
  uv: { readonly id: string; readonly uvExe: string },
  built: {
    readonly id: string;
    readonly root: string;
    readonly venvDir: string;
    readonly venvPython: string;
    readonly sitePackages: string;
    readonly readyMarker: string;
  },
): ActiveBackendPaths {
  return {
    backendRoot,
    activeManifest: {
      v: 1,
      uv: uv.id,
      baseEnvironment: built.id,
    },
    uvExe: uv.uvExe,
    baseEnvironmentRoot: built.root,
    venvDir: built.venvDir,
    venvPython: built.venvPython,
    sitePackages: built.sitePackages,
    readyMarker: built.readyMarker,
  };
}

/**
 * Locks and validates one complete base backend candidate. The active manifest
 * changes only after the candidate passes the same doctor contract used at
 * startup.
 */
export async function setupBaseEnvironment(
  options: BaseSetupOptions,
): Promise<ActiveBackendPaths> {
  const deps = options.dependencies ?? {};
  const withLock = deps.withLock ?? withBackendLock;
  const resolveActive = deps.resolveActive ?? resolveActiveBackend;
  const installUv = deps.installUv ?? installUvTool;
  const installPython = deps.installPython ?? installPythonTool;
  const buildEnvironment = deps.buildEnvironment ?? buildEnvironmentCandidate;
  const switchActive = deps.switchActive ?? switchActiveBackend;
  const runDoctor = deps.doctor ?? doctor;
  const target = deps.target ?? currentTarget();
  const targetKey = deps.targetKey ?? currentTargetKey();
  const pythonAbi = deps.pythonAbi ?? currentPythonAbi();
  const project = await readProjectLock(options.projectDir);
  const validate = async (
    paths: ActiveBackendPaths,
    marker: ReadyMarker | null,
  ) => {
    if (marker?.pythonTool === undefined) {
      return null;
    }

    return runDoctor(paths, {
      requirements: options.requirements,
      importPaths: options.importPaths,
      plugins: options.plugins,
      environment: {
        lockHash: project.lockHash,
        pythonAbi,
        pythonTool: marker.pythonTool,
        platform: targetKey,
      },
      pythonVersion: marker.python,
    });
  };
  const requireValid = (report: Awaited<ReturnType<typeof validate>>): void => {
    if (report?.ok === true) {
      return;
    }

    const failed = report?.checks.find((check) => !check.ok);
    const error = new Error(
      failed === undefined
        ? 'the environment did not verify'
        : `${failed.label}: ${failed.detail}`,
    );
    error.name = 'BaseSetupError';
    throw error;
  };

  return withLock(
    options.paths.backendRoot,
    async () => {
      const current = await resolveActive(options.paths.backendRoot, target);
      const currentMarker =
        current === null ? null : await readReadyMarker(current);

      if (
        options.force !== true &&
        current !== null &&
        (await validate(current, currentMarker))?.ok === true
      ) {
        return current;
      }

      options.signal?.throwIfAborted();
      options.onStage?.('uv');
      const uv = await installUv({
        paths: options.paths,
        target,
        sources: options.mirrors.uv,
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(deps.readUvVersion === undefined
          ? {}
          : { readVersion: deps.readUvVersion }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined
          ? {}
          : {
              onProgress: (received: number, total: number | null) =>
                options.onProgress?.('uv', received, total),
            }),
      });

      options.signal?.throwIfAborted();
      options.onStage?.('python');
      const python = await installPython({
        config: options.mirrors,
        backendRoot: options.paths.backendRoot,
        cacheDir: options.paths.cacheDir,
        targetKey,
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(deps.verifyPython === undefined
          ? {}
          : { verify: deps.verifyPython }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined
          ? {}
          : {
              onProgress: (received: number, total: number | null) =>
                options.onProgress?.('python', received, total),
            }),
      });

      options.signal?.throwIfAborted();
      const built = await buildEnvironment({
        kind: 'base',
        paths: options.paths,
        environmentsRoot: join(options.paths.backendRoot, 'envs', 'base'),
        projectDir: options.projectDir,
        importPaths: options.importPaths,
        pythonAbi,
        platform: targetKey,
        uv,
        python,
        tempDir: options.tempDir,
        target,
        packageSources: options.mirrors.packages,
        force: current !== null || options.force === true,
        ...(deps.run === undefined ? {} : { run: deps.run }),
        ...(deps.sync === undefined ? {} : { sync: deps.sync }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onOutput === undefined
          ? {}
          : { onOutput: options.onOutput }),
        ...(options.onStage === undefined ? {} : { onPhase: options.onStage }),
      });
      const candidatePaths = candidate(options.paths.backendRoot, uv, built);
      requireValid(await validate(candidatePaths, built.marker));

      options.signal?.throwIfAborted();
      options.onStage?.('switch');
      await switchActive(
        options.paths.backendRoot,
        candidatePaths.activeManifest,
        target,
      );
      const switched = await resolveActive(options.paths.backendRoot, target);

      if (switched === null) {
        throw new Error('the active backend manifest was not published');
      }

      options.onStage?.('reclaim');

      try {
        await (deps.reclaim ?? reclaimBackendVersions)(
          options.paths.backendRoot,
          target,
        );
      } catch (error) {
        options.onReclaimError?.(error);
      }

      return switched;
    },
    deps.lock,
  );
}

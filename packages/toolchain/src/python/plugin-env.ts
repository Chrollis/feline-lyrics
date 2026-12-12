import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { execa } from 'execa';

import { buildUvEnv } from '../layout/env.js';
import { cachePaths } from '../layout/paths.js';
import type { ToolchainPaths } from '../layout/paths.js';
import { DEFAULT_MIRRORS } from '../mirrors.js';
import { ToolchainError } from '../errors.js';
import {
  resolveActiveBackend,
  resolveActivePlugin,
  switchActivePlugin,
  type ActivePluginPaths,
} from './active.js';
import { withBackendLock, type BackendLockOptions } from './backend-lock.js';
import {
  buildEnvironmentCandidate,
  type BuiltEnvironment,
  type EnvironmentBuildPhase,
} from './environment-build.js';
import { readProjectLock } from './environment.js';
import { markerMatches, readReadyMarker, type ReadyMarker } from './ready.js';
import { reclaimPluginEnvironment } from './retention.js';
import { PYTHON_BUILD, currentTarget, type PlatformTarget } from './target.js';
import {
  runUv as executeUv,
  type RunFrozenSync,
  type RunUv,
  type InstalledUvTool,
} from './uv.js';
import type { InstalledPythonTool } from './download-python.js';

export interface PluginEnvironmentOptions {
  readonly paths: ToolchainPaths;
  readonly envRoot: string;
  readonly id: string;
  readonly projectDir: string;
  readonly importPaths: readonly string[];
  readonly tempDir: string;
  readonly target?: PlatformTarget;
  readonly run?: RunUv;
  readonly sync?: RunFrozenSync;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly onPhase?: (phase: EnvironmentBuildPhase) => void;
  readonly signal?: AbortSignal;
  readonly lock?: BackendLockOptions;
  readonly force?: boolean;
  readonly packageSources?: readonly string[];
  readonly module: string;
  readonly attribute: string;
  readonly validate?: PluginEnvironmentValidator;
  readonly runPython?: RunPluginPython;
}

export interface PluginPythonResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PluginPythonOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export type RunPluginPython = (
  pythonPath: string,
  args: readonly string[],
  options: PluginPythonOptions,
) => Promise<PluginPythonResult>;

export interface PluginValidationRequest {
  readonly module: string;
  readonly attribute: string;
  readonly uvExe: string;
  readonly env: NodeJS.ProcessEnv;
  readonly runUv?: RunUv;
  readonly runPython?: RunPluginPython;
  readonly signal?: AbortSignal;
}

export type PluginEnvironmentValidator = (
  paths: ActivePluginPaths,
  request: PluginValidationRequest,
) => Promise<void>;

export interface PluginEnvironment {
  readonly root: string;
  readonly paths: ActivePluginPaths;
  readonly python: string;
}

async function runPluginPython(
  pythonPath: string,
  args: readonly string[],
  options: PluginPythonOptions,
): Promise<PluginPythonResult> {
  const result = await execa(pythonPath, [...args], {
    reject: false,
    env: options.env,
    extendEnv: false,
    ...(options.signal ? { cancelSignal: options.signal } : {}),
  });

  return {
    exitCode: result.exitCode ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export async function validatePluginEnvironment(
  paths: ActivePluginPaths,
  request: PluginValidationRequest,
): Promise<void> {
  const runUv = request.runUv ?? executeUv;

  {
    const checked = await runUv(
      request.uvExe,
      ['pip', 'check', '--python', paths.venvPython],
      {
        env: request.env,
        ...(request.signal ? { signal: request.signal } : {}),
      },
    );

    if (checked.status !== 0) {
      throw new ToolchainError(
        'uv/packages-failed',
        'uv pip check failed for the plugin environment',
        {
          command: `uv pip check --python ${paths.venvPython}`,
          reason: checked.stderr.trim().slice(0, 200),
          ...(checked.status === null ? {} : { status: checked.status }),
        },
      );
    }
  }

  const runPython = request.runPython ?? runPluginPython;
  const imported = await runPython(
    paths.venvPython,
    [
      '-c',
      'import importlib, sys; target = getattr(importlib.import_module(sys.argv[1]), sys.argv[2]); raise SystemExit(0 if callable(target) else 1)',
      request.module,
      request.attribute,
    ],
    {
      env: request.env,
      ...(request.signal ? { signal: request.signal } : {}),
    },
  );

  if (imported.exitCode !== 0) {
    throw new ToolchainError(
      'backend/unavailable',
      `the plugin callable ${request.module}:${request.attribute} is not importable`,
      {
        command: `${paths.venvPython} -c import ${request.module}:${request.attribute}`,
        reason: imported.stderr.trim().slice(0, 200),
      },
    );
  }
}

function baseTools(
  backendRoot: string,
  marker: Awaited<ReturnType<typeof readReadyMarker>>,
  uvExe: string,
  uvId: string,
  target: PlatformTarget,
  platform: string,
): { uv: InstalledUvTool; python: InstalledPythonTool } {
  if (
    marker?.uv === undefined ||
    marker.pythonTool === undefined ||
    marker.python === undefined
  ) {
    throw new Error('the active base environment is missing tool identity');
  }

  const pythonRoot = join(backendRoot, 'tools', 'python', marker.pythonTool);
  const pythonPath = platform.startsWith('win32')
    ? join(pythonRoot, 'python', target.venvPythonName)
    : join(pythonRoot, 'python', 'bin', 'python3');
  const tag = marker.pythonTool.split('-').at(-1) ?? '';

  return {
    uv: {
      id: uvId,
      root: dirname(uvExe),
      uvExe,
      version: marker.uv,
    },
    python: {
      id: marker.pythonTool,
      root: pythonRoot,
      release: {
        tag,
        version: marker.python,
        asset: '',
        url: '',
      },
      pythonPath,
    },
  };
}

function pluginSnapshot(
  root: string,
  built: BuiltEnvironment,
): ActivePluginPaths {
  return {
    pluginRoot: root,
    activeManifest: {
      v: 1,
      environment: built.id,
    },
    environmentRoot: built.root,
    venvDir: built.venvDir,
    venvPython: built.venvPython,
    sitePackages: built.sitePackages,
    readyMarker: built.readyMarker,
  };
}

/**
 * Reuses or builds one plugin environment from its frozen backend project and
 * the currently active immutable base tools.
 */
async function provisionPluginEnvironmentLocked(
  options: PluginEnvironmentOptions,
): Promise<PluginEnvironment> {
  const target = options.target ?? currentTarget();
  const base = await resolveActiveBackend(options.paths.backendRoot, target);

  if (base === null) {
    throw new Error('the active base backend is not provisioned');
  }

  const baseMarker = await readReadyMarker(base);

  if (
    baseMarker?.pythonAbi === undefined ||
    baseMarker.platform === undefined
  ) {
    throw new Error('the active base environment is missing platform identity');
  }

  const tools = baseTools(
    base.backendRoot,
    baseMarker,
    base.uvExe,
    base.activeManifest.uv,
    target,
    baseMarker.platform,
  );
  const root = join(resolve(options.envRoot), options.id);
  const project = await readProjectLock(options.projectDir);
  const imports = [
    ...new Set(options.importPaths.map((directory) => resolve(directory))),
  ].sort();
  const expectedMarker: ReadyMarker = {
    uv: tools.uv.version,
    python: tools.python.release.version,
    imports: imports.join('\n'),
    requirements: '',
    lockHash: project.lockHash,
    pythonAbi: baseMarker.pythonAbi,
    pythonTool: tools.python.id,
    baseEnvironment: base.activeManifest.baseEnvironment,
    platform: baseMarker.platform,
  };
  const validationEnv = {
    ...buildUvEnv({
      tempDir: options.tempDir,
      cacheDir: cachePaths(options.paths.cacheDir).uv,
      pythonInstallDir: tools.python.root,
      installMirror: DEFAULT_MIRRORS.python[0]!,
      pythonBuild: PYTHON_BUILD,
      packageIndex: options.packageSources?.[0] ?? DEFAULT_MIRRORS.packages[0]!,
    }),
  };
  const validate = options.validate ?? validatePluginEnvironment;
  const validateSnapshot = async (paths: ActivePluginPaths) =>
    validate(paths, {
      module: options.module,
      attribute: options.attribute,
      uvExe: tools.uv.uvExe,
      env: {
        ...validationEnv,
        VIRTUAL_ENV: paths.venvDir,
      },
      ...(options.run === undefined ? {} : { runUv: options.run }),
      ...(options.runPython === undefined
        ? {}
        : { runPython: options.runPython }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  const current = await resolveActivePlugin(root, target);
  const currentMarker =
    current === null ? null : await readReadyMarker(current);

  if (
    options.force !== true &&
    current !== null &&
    markerMatches(currentMarker, expectedMarker) &&
    existsSync(current.venvPython)
  ) {
    try {
      await validateSnapshot(current);
      return { root, paths: current, python: current.venvPython };
    } catch {
      // A broken active environment is rebuilt below.
    }
  }

  const built = await buildEnvironmentCandidate({
    kind: 'plugin',
    paths: options.paths,
    environmentsRoot: join(root, 'envs'),
    projectDir: options.projectDir,
    importPaths: options.importPaths,
    pythonAbi: baseMarker.pythonAbi,
    platform: baseMarker.platform,
    uv: tools.uv,
    python: tools.python,
    tempDir: options.tempDir,
    baseEnvironmentId: base.activeManifest.baseEnvironment,
    target,
    ...(options.run === undefined ? {} : { run: options.run }),
    ...(options.sync === undefined ? {} : { sync: options.sync }),
    ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
    ...(options.onPhase === undefined ? {} : { onPhase: options.onPhase }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(current !== null || options.force === true ? { force: true } : {}),
    ...(options.packageSources === undefined
      ? {}
      : { packageSources: options.packageSources }),
  });

  const candidate = pluginSnapshot(root, built);
  await validateSnapshot(candidate);

  await switchActivePlugin(root, { v: 1, environment: built.id }, target);

  try {
    await reclaimPluginEnvironment(root, target);
  } catch {
    // Environment retention is best-effort after the active switch succeeds.
  }

  const switched = await resolveActivePlugin(root, target);

  if (switched === null) {
    throw new Error(
      `plugin active manifest was not published for ${options.id}`,
    );
  }

  return { root, paths: switched, python: switched.venvPython };
}

export function provisionPluginEnvironment(
  options: PluginEnvironmentOptions,
): Promise<PluginEnvironment> {
  return withBackendLock(
    options.paths.backendRoot,
    () => provisionPluginEnvironmentLocked(options),
    options.lock,
  );
}

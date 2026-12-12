import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

import { buildUvEnv } from '../layout/env.js';
import { cachePaths, type ToolchainPaths } from '../layout/paths.js';
import { commitStaged } from '../process/staging.js';
import { DEFAULT_MIRRORS } from '../mirrors.js';
import { environmentId, isVersionId, readProjectLock } from './environment.js';
import { writePth } from './pth.js';
import { isReady, writeReadyMarker, type ReadyMarker } from './ready.js';
import {
  PYTHON_SHORT_VERSION,
  PYTHON_VERSION_SLOT,
  PYTHON_BUILD,
  currentTarget,
  type PlatformTarget,
} from './target.js';
import {
  createVenv,
  syncFrozenProject,
  type InstalledUvTool,
  type RunFrozenSync,
  type RunUv,
} from './uv.js';
import type { InstalledPythonTool } from './download-python.js';

export type EnvironmentBuildPhase = 'venv' | 'sync' | 'pth' | 'ready';

export interface BuildEnvironmentOptions {
  readonly kind: 'base' | 'plugin';
  readonly paths: ToolchainPaths;
  readonly environmentsRoot: string;
  readonly projectDir: string;
  readonly importPaths: readonly string[];
  readonly pythonAbi: string;
  readonly platform: string;
  readonly uv: InstalledUvTool;
  readonly python: InstalledPythonTool;
  readonly tempDir: string;
  readonly baseEnvironmentId?: string;
  readonly target?: PlatformTarget;
  readonly run?: RunUv;
  readonly sync?: RunFrozenSync;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly signal?: AbortSignal;
  readonly onPhase?: (phase: EnvironmentBuildPhase) => void;
  /** Builds a fresh generation instead of reusing an existing id directory. */
  readonly force?: boolean;
  readonly packageSources?: readonly string[];
}

export interface BuiltEnvironment {
  readonly id: string;
  readonly root: string;
  readonly venvDir: string;
  readonly venvPython: string;
  readonly sitePackages: string;
  readonly readyMarker: string;
  readonly imports: readonly string[];
  readonly marker: ReadyMarker;
}

function candidatePaths(
  root: string,
  target: PlatformTarget,
): Pick<
  BuiltEnvironment,
  'venvDir' | 'venvPython' | 'sitePackages' | 'readyMarker'
> {
  const venvDir = join(root, 'venv');
  const sitePackages = target.sitePackages.map((part) =>
    part.replace(PYTHON_VERSION_SLOT, PYTHON_SHORT_VERSION),
  );

  return {
    venvDir,
    venvPython: join(venvDir, target.venvBinDir, target.venvPythonName),
    sitePackages: join(venvDir, ...sitePackages),
    readyMarker: join(root, '.ready'),
  };
}

/**
 * Builds one immutable environment candidate from a frozen project lock. The
 * caller supplies the one project lock for the base environment, or the
 * plugin-owned backend lock for a plugin environment.
 */
export async function buildEnvironmentCandidate(
  options: BuildEnvironmentOptions,
): Promise<BuiltEnvironment> {
  const target = options.target ?? currentTarget();

  if (options.kind === 'plugin' && !isVersionId(options.baseEnvironmentId)) {
    throw new Error('plugin environment requires a valid baseEnvironmentId');
  }

  const project = await readProjectLock(options.projectDir);
  const imports = [
    ...new Set(options.importPaths.map((directory) => resolve(directory))),
  ].sort();
  const fingerprintId = environmentId({
    format: 1,
    pythonAbi: options.pythonAbi,
    platform: options.platform,
    lockHash: project.lockHash,
    importPaths: imports,
    ...(options.baseEnvironmentId === undefined
      ? {}
      : { baseEnvironmentId: options.baseEnvironmentId }),
  });
  const environmentsRoot = resolve(options.environmentsRoot);
  let id = fingerprintId;
  let root = join(environmentsRoot, id);

  if (options.force === true && existsSync(root)) {
    id = `${fingerprintId}-r-${randomUUID().slice(0, 8)}`;
    root = join(environmentsRoot, id);
  }
  const paths = candidatePaths(root, target);
  const marker: ReadyMarker = {
    uv: options.uv.version,
    python: options.python.release.version,
    imports: imports.join('\n'),
    requirements: '',
    lockHash: project.lockHash,
    pythonAbi: options.pythonAbi,
    pythonTool: options.python.id,
    platform: options.platform,
    createdAt: Date.now(),
    ...(options.baseEnvironmentId === undefined
      ? {}
      : { baseEnvironment: options.baseEnvironmentId }),
  };

  if (existsSync(root)) {
    const ready = await isReady(
      {
        uvExe: options.uv.uvExe,
        venvPython: paths.venvPython,
        readyMarker: paths.readyMarker,
      },
      marker,
    );

    if (!ready) {
      throw new Error(`environment candidate is incomplete: ${root}`);
    }

    return { id, root, ...paths, imports, marker };
  }

  await commitStaged(root, 'create-directory', async (staging) => {
    const staged = candidatePaths(staging, target);
    const commandEnv = {
      ...buildUvEnv({
        tempDir: options.tempDir,
        cacheDir: cachePaths(options.paths.cacheDir).uv,
        pythonInstallDir: options.python.root,
        installMirror: DEFAULT_MIRRORS.python[0]!,
        pythonBuild: PYTHON_BUILD,
        packageIndex: DEFAULT_MIRRORS.packages[0]!,
      }),
      VIRTUAL_ENV: staged.venvDir,
    };
    const context = {
      paths: options.paths,
      tempDir: options.tempDir,
      uvExe: options.uv.uvExe,
      commandEnv,
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };

    options.onPhase?.('venv');
    await createVenv(context, options.python.pythonPath, staged.venvDir);
    options.onPhase?.('sync');
    await (options.sync ?? syncFrozenProject)({
      uvExe: options.uv.uvExe,
      projectDir: project.projectDir,
      targetPython: staged.venvPython,
      venvDir: staged.venvDir,
      tempDir: options.tempDir,
      env: commandEnv,
      ...(options.packageSources === undefined
        ? {}
        : { indexes: options.packageSources }),
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    options.onPhase?.('pth');
    await writePth(staged, imports);
    options.onPhase?.('ready');
    await writeReadyMarker(staged, marker);
  });

  return { id, root, ...paths, imports, marker };
}

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { commitStaged } from '../process/staging.js';
import {
  parseActiveBackendManifest,
  parseActivePluginManifest,
  type ActiveBackendManifest,
  type ActivePluginManifest,
} from './environment.js';
import { readReadyMarker } from './ready.js';
import {
  PYTHON_SHORT_VERSION,
  PYTHON_VERSION_SLOT,
  currentTarget,
  type PlatformTarget,
} from './target.js';

export interface ActiveBackendPaths {
  readonly backendRoot: string;
  readonly activeManifest: ActiveBackendManifest;
  readonly uvExe: string;
  readonly baseEnvironmentRoot: string;
  readonly venvDir: string;
  readonly venvPython: string;
  readonly sitePackages: string;
  readonly readyMarker: string;
}

export interface ActivePluginPaths {
  readonly pluginRoot: string;
  readonly activeManifest: ActivePluginManifest;
  readonly environmentRoot: string;
  readonly venvDir: string;
  readonly venvPython: string;
  readonly sitePackages: string;
  readonly readyMarker: string;
}

function activeError(path: string, message: string, cause?: unknown): Error {
  const error = new Error(
    `active backend manifest at ${path}: ${message}`,
    cause === undefined ? undefined : { cause },
  );
  error.name = 'ActiveBackendError';
  return error;
}

/**
 * Reads one active-layout snapshot. A missing manifest means the versioned
 * backend has not been installed; malformed or unsafe data is an error, never
 * an invitation to use the old unversioned layout.
 */
export async function resolveActiveBackend(
  root: string,
  target: PlatformTarget = currentTarget(),
): Promise<ActiveBackendPaths | null> {
  const backendRoot = resolve(root);
  const manifestPath = join(backendRoot, 'active.json');
  let text: string;

  try {
    text = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    throw error;
  }

  let value: unknown;

  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw activeError(manifestPath, 'not valid JSON', error);
  }

  let activeManifest: ActiveBackendManifest;

  try {
    activeManifest = Object.freeze(parseActiveBackendManifest(value));
  } catch (error) {
    throw activeError(
      manifestPath,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }

  const uvExe = join(
    backendRoot,
    'tools',
    'uv',
    activeManifest.uv,
    target.uvExeName,
  );
  const baseEnvironmentRoot = join(
    backendRoot,
    'envs',
    'base',
    activeManifest.baseEnvironment,
  );
  const venvDir = join(baseEnvironmentRoot, 'venv');
  const sitePackages = target.sitePackages.map((part) =>
    part.replace(PYTHON_VERSION_SLOT, PYTHON_SHORT_VERSION),
  );

  return Object.freeze({
    backendRoot,
    activeManifest,
    uvExe,
    baseEnvironmentRoot,
    venvDir,
    venvPython: join(venvDir, target.venvBinDir, target.venvPythonName),
    sitePackages: join(venvDir, ...sitePackages),
    readyMarker: join(baseEnvironmentRoot, '.ready'),
  });
}

function candidateError(message: string): Error {
  const error = new Error(message);
  error.name = 'ActiveBackendCandidateError';
  return error;
}

/**
 * Publishes the root active manifest after checking the selected immutable
 * tools exist. The caller holds the backend lock.
 */
export async function switchActiveBackend(
  root: string,
  value: unknown,
  target: PlatformTarget = currentTarget(),
): Promise<ActiveBackendManifest> {
  const manifest = parseActiveBackendManifest(value);
  const backendRoot = resolve(root);
  const uvExe = join(backendRoot, 'tools', 'uv', manifest.uv, target.uvExeName);
  const baseEnvironmentRoot = join(
    backendRoot,
    'envs',
    'base',
    manifest.baseEnvironment,
  );
  const venvDir = join(baseEnvironmentRoot, 'venv');
  const venvPython = join(venvDir, target.venvBinDir, target.venvPythonName);
  const readyMarker = join(baseEnvironmentRoot, '.ready');

  if (!existsSync(uvExe)) {
    throw candidateError(`active uv candidate is missing ${uvExe}`);
  }
  if (!existsSync(venvPython)) {
    throw candidateError(`active base environment is missing ${venvPython}`);
  }
  if ((await readReadyMarker({ readyMarker })) === null) {
    throw candidateError(
      `active base environment is not ready: ${readyMarker}`,
    );
  }

  const activePath = join(backendRoot, 'active.json');
  await commitStaged(activePath, 'replace-file', async (staging) =>
    writeFile(staging, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
  );

  return Object.freeze(manifest);
}

function pluginPaths(
  pluginRoot: string,
  manifest: ActivePluginManifest,
  target: PlatformTarget,
): Omit<ActivePluginPaths, 'activeManifest'> {
  const environmentRoot = join(pluginRoot, 'envs', manifest.environment);
  const venvDir = join(environmentRoot, 'venv');
  const sitePackages = target.sitePackages.map((part) =>
    part.replace(PYTHON_VERSION_SLOT, PYTHON_SHORT_VERSION),
  );

  return {
    pluginRoot,
    environmentRoot,
    venvDir,
    venvPython: join(venvDir, target.venvBinDir, target.venvPythonName),
    sitePackages: join(venvDir, ...sitePackages),
    readyMarker: join(environmentRoot, '.ready'),
  };
}

export async function resolveActivePlugin(
  root: string,
  target: PlatformTarget = currentTarget(),
): Promise<ActivePluginPaths | null> {
  const pluginRoot = resolve(root);
  const manifestPath = join(pluginRoot, 'active.json');
  let text: string;

  try {
    text = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    throw error;
  }

  let value: unknown;

  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw activeError(manifestPath, 'not valid JSON', error);
  }

  let activeManifest: ActivePluginManifest;

  try {
    activeManifest = Object.freeze(parseActivePluginManifest(value));
  } catch (error) {
    throw activeError(
      manifestPath,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }

  return Object.freeze({
    ...pluginPaths(pluginRoot, activeManifest, target),
    activeManifest,
  });
}

export async function switchActivePlugin(
  root: string,
  value: unknown,
  target: PlatformTarget = currentTarget(),
): Promise<ActivePluginManifest> {
  const manifest = parseActivePluginManifest(value);
  const pluginRoot = resolve(root);
  const paths = pluginPaths(pluginRoot, manifest, target);

  if (!existsSync(paths.venvPython)) {
    throw candidateError(
      `active plugin environment is missing ${paths.venvPython}`,
    );
  }
  if ((await readReadyMarker(paths)) === null) {
    throw candidateError(
      `active plugin environment is not ready: ${paths.readyMarker}`,
    );
  }

  await commitStaged(
    join(pluginRoot, 'active.json'),
    'replace-file',
    async (staging) =>
      writeFile(staging, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
  );

  return Object.freeze(manifest);
}

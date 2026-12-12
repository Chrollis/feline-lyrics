import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export const BACKEND_LAYOUT_VERSION = 1;

export interface ActiveBackendManifest {
  readonly v: 1;
  readonly uv: string;
  readonly baseEnvironment: string;
}

export interface ActivePluginManifest {
  readonly v: 1;
  readonly environment: string;
}

export interface EnvironmentFingerprintInput {
  readonly format: 1;
  readonly pythonAbi: string;
  readonly platform: string;
  readonly lockHash: string;
  readonly importPaths: readonly string[];
  readonly baseEnvironmentId?: string;
}

export interface ProjectLock {
  readonly projectDir: string;
  readonly lockHash: string;
}

const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$(?![\s\S])/;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$(?![\s\S])/;
const LOCK_HASH = /^[0-9a-f]{64}$(?![\s\S])/;
const ACTIVE_KEYS = ['v', 'uv', 'baseEnvironment'] as const;
const ACTIVE_PLUGIN_KEYS = ['v', 'environment'] as const;
const FINGERPRINT_KEYS = [
  'format',
  'pythonAbi',
  'platform',
  'lockHash',
  'importPaths',
  'baseEnvironmentId',
] as const;

function invalid(message: string): never {
  const error = new Error(message);
  error.name = 'EnvironmentProtocolError';
  throw error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);

  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      invalid(`${label} has unknown key ${key}`);
    }
  }
}

function safeToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SAFE_TOKEN.test(value)) {
    invalid(`${field} must be a safe ASCII token`);
  }

  return value;
}

async function requiredProjectFile(
  path: string,
  label: string,
): Promise<Buffer> {
  let body: Buffer;

  try {
    body = await readFile(path);
  } catch (error) {
    throw new Error(`project is missing a readable ${label}: ${path}`, {
      cause: error,
    });
  }

  if (body.byteLength === 0) {
    throw new Error(`project ${label} is empty: ${path}`);
  }

  return body;
}

/** Reads the frozen project contract and hashes `uv.lock` as raw bytes. */
export async function readProjectLock(
  projectDir: string,
): Promise<ProjectLock> {
  const root = resolve(projectDir);
  const pyproject = await requiredProjectFile(
    resolve(root, 'pyproject.toml'),
    'pyproject.toml',
  );
  const lock = await requiredProjectFile(resolve(root, 'uv.lock'), 'uv.lock');
  const pyprojectText = pyproject.toString('utf8');
  const lockText = lock.toString('utf8');

  if (!/(^|\n)\s*\[project\]\s*(\n|$)/.test(pyprojectText)) {
    throw new Error(`project pyproject.toml has no [project] table: ${root}`);
  }
  if (!/(^|\n)\s*version\s*=\s*\d+\s*(\n|$)/.test(lockText)) {
    throw new Error(`project uv.lock has no numeric version: ${root}`);
  }

  return Object.freeze({
    projectDir: root,
    lockHash: createHash('sha256').update(lock).digest('hex'),
  });
}

export function isVersionId(value: unknown): value is string {
  return typeof value === 'string' && VERSION_ID.test(value);
}

export function parseActiveBackendManifest(
  value: unknown,
): ActiveBackendManifest {
  if (!isPlainObject(value)) {
    invalid('active backend manifest must be a plain object');
  }

  assertKnownKeys(value, ACTIVE_KEYS, 'active backend manifest');

  if (value.v !== BACKEND_LAYOUT_VERSION) {
    invalid(`active backend manifest v must be ${BACKEND_LAYOUT_VERSION}`);
  }
  if (!isVersionId(value.uv)) {
    invalid('active backend manifest uv must be a valid version id');
  }
  if (!isVersionId(value.baseEnvironment)) {
    invalid(
      'active backend manifest baseEnvironment must be a valid version id',
    );
  }

  return {
    v: BACKEND_LAYOUT_VERSION,
    uv: value.uv,
    baseEnvironment: value.baseEnvironment,
  };
}

export function parseActivePluginManifest(
  value: unknown,
): ActivePluginManifest {
  if (!isPlainObject(value)) {
    invalid('active plugin manifest must be a plain object');
  }

  assertKnownKeys(value, ACTIVE_PLUGIN_KEYS, 'active plugin manifest');

  if (value.v !== BACKEND_LAYOUT_VERSION) {
    invalid(`active plugin manifest v must be ${BACKEND_LAYOUT_VERSION}`);
  }
  if (!isVersionId(value.environment)) {
    invalid('active plugin manifest environment must be a valid version id');
  }

  return {
    v: BACKEND_LAYOUT_VERSION,
    environment: value.environment,
  };
}

export function environmentId(input: EnvironmentFingerprintInput): string {
  if (!isPlainObject(input)) {
    invalid('environment fingerprint must be a plain object');
  }

  assertKnownKeys(input, FINGERPRINT_KEYS, 'environment fingerprint');

  if (input.format !== BACKEND_LAYOUT_VERSION) {
    invalid(`environment fingerprint format must be ${BACKEND_LAYOUT_VERSION}`);
  }

  const pythonAbi = safeToken(input.pythonAbi, 'pythonAbi');
  const platform = safeToken(input.platform, 'platform');

  if (typeof input.lockHash !== 'string' || !LOCK_HASH.test(input.lockHash)) {
    invalid('lockHash must be exactly 64 lowercase hex characters');
  }
  if (!Array.isArray(input.importPaths)) {
    invalid('importPaths must be an array');
  }
  if (
    input.baseEnvironmentId !== undefined &&
    !isVersionId(input.baseEnvironmentId)
  ) {
    invalid('baseEnvironmentId must be a valid version id');
  }

  const importPaths = new Set<string>();

  for (const path of input.importPaths) {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      invalid('importPaths entries must be absolute paths');
    }

    importPaths.add(resolve(path));
  }

  const canonical = JSON.stringify({
    format: BACKEND_LAYOUT_VERSION,
    pythonAbi,
    platform,
    lockHash: input.lockHash,
    importPaths: [...importPaths].sort(),
    baseEnvironmentId: input.baseEnvironmentId ?? null,
  });

  return `env-${createHash('sha256').update(canonical).digest('hex')}`;
}

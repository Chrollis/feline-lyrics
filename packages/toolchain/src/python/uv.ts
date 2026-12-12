import { existsSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { execa } from 'execa';

import { ToolchainError } from '../errors.js';
import { buildUvEnv } from '../layout/env.js';
import {
  backendPaths,
  cachePaths,
  type ToolchainPaths,
} from '../layout/paths.js';
import { DEFAULT_MIRRORS } from '../mirrors.js';
import { stagingSibling } from '../process/staging.js';
import { extractZip } from '../process/zip.js';
import { download } from './download.js';
import { isVersionId } from './environment.js';
import {
  MIN_DOWNLOAD_BYTES,
  PYTHON_BUILD,
  UV_VERSION,
  currentTarget,
  type PlatformTarget,
} from './target.js';

export interface UvRunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly signal?: AbortSignal;
}

export interface UvResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunUv = (
  uvExe: string,
  args: readonly string[],
  options: UvRunOptions,
) => Promise<UvResult>;

/**
 * What every uv command needs. `tempDir` is owned by the caller: it creates the
 * directory and deletes it, the toolchain only points uv at it.
 */
export interface UvContext {
  readonly paths: ToolchainPaths;
  readonly tempDir: string;
  /** The selected immutable uv executable, when one is already resolved. */
  readonly uvExe?: string;
  /** Explicit environment for immutable-candidate commands. */
  readonly commandEnv?: NodeJS.ProcessEnv;
  readonly run?: RunUv;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly signal?: AbortSignal;
}

export interface FrozenSyncOptions {
  readonly uvExe: string;
  readonly projectDir: string;
  readonly targetPython: string;
  readonly venvDir: string;
  readonly tempDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: RunUv;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly signal?: AbortSignal;
  /** Ordered package indexes; omitted means the built-in default only. */
  readonly indexes?: readonly string[];
}

export type RunFrozenSync = (options: FrozenSyncOptions) => Promise<void>;

function contextUvExe(ctx: UvContext): string {
  return ctx.uvExe ?? backendPaths(ctx.paths.backendRoot).uvExe;
}

/**
 * Exported so the streaming contract can be tested without a real uv: hand it
 * another executable and the same arguments.
 */
export async function runUv(
  uvExe: string,
  args: readonly string[],
  options: UvRunOptions,
): Promise<UvResult> {
  // On Windows a missing executable is not reported as a spawn error: the OS
  // runs it and exits with status 1, so `failed` is true but there is no
  // `exitCode === undefined` to detect. The existence check is therefore ours.
  // It stays a plain Error: a missing uv.exe is a broken installation, not a
  // provisioning step we branch on with a `uv/*` code.
  if (!existsSync(uvExe)) {
    throw new Error(`uv executable not found at ${uvExe}`);
  }

  const child = execa(uvExe, [...args], {
    reject: false,
    env: options.env,
    ...(options.signal ? { cancelSignal: options.signal } : {}),
  });

  const decode = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };

  // A chunk boundary can fall inside a multi-byte character. Decoding runs
  // across chunks so a split character is emitted once, not twice broken.
  const forward =
    (stream: 'stdout' | 'stderr') =>
    (chunk: Buffer): void => {
      const text = decode[stream].write(chunk);

      if (text.length > 0) {
        options.onOutput?.(text, stream);
      }
    };

  child.stdout?.on('data', forward('stdout'));
  child.stderr?.on('data', forward('stderr'));

  const result = await child;

  // Whatever the decoder still holds is flushed here; a genuinely truncated
  // sequence becomes U+FFFD, which is the honest output.
  for (const stream of ['stdout', 'stderr'] as const) {
    const rest = decode[stream].end();

    if (rest.length > 0) {
      options.onOutput?.(rest, stream);
    }
  }

  return {
    status: result.exitCode ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/**
 * Runs the verified frozen project command against an already-created venv.
 * `VIRTUAL_ENV` is explicit because `--active` targets the environment named by
 * that variable, not the caller's current project.
 */
export async function syncFrozenProject(
  options: FrozenSyncOptions,
): Promise<void> {
  const run = options.run ?? runUv;
  const indexes =
    options.indexes === undefined ? DEFAULT_MIRRORS.packages : options.indexes;
  const baseEnv = {
    ...(options.env ?? process.env),
    VIRTUAL_ENV: options.venvDir,
    TEMP: options.tempDir,
    TMP: options.tempDir,
    TMPDIR: options.tempDir,
  };
  let last: ToolchainError | undefined;

  if (indexes.length === 0) {
    throw new ToolchainError(
      'uv/packages-failed',
      'no package index is configured',
      { command: 'uv pip install' },
    );
  }

  await mkdir(options.tempDir, { recursive: true });
  const temporary = await mkdtemp(
    join(options.tempDir, `felyrics-uv-${randomUUID().slice(0, 8)}-`),
  );
  const requirements = join(temporary, 'requirements.txt');

  try {
    const exported = await run(
      options.uvExe,
      [
        'export',
        '--frozen',
        '--no-header',
        '--format',
        'requirements.txt',
        '--no-emit-project',
        '--project',
        options.projectDir,
        '-o',
        requirements,
      ],
      {
        env: baseEnv,
        ...(options.onOutput ? { onOutput: options.onOutput } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );

    if (exported.status !== 0) {
      throw failure('uv/packages-failed', 'export --frozen', exported);
    }

    for (const index of indexes) {
      const result = await run(
        options.uvExe,
        [
          'pip',
          'install',
          '--python',
          options.targetPython,
          '--require-hashes',
          '--no-deps',
          '--index-url',
          index,
          '-r',
          requirements,
        ],
        {
          env: { ...baseEnv, UV_DEFAULT_INDEX: index },
          ...(options.onOutput ? { onOutput: options.onOutput } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );

      if (result.status === 0) {
        return;
      }

      last = failure('uv/packages-failed', 'pip install', result);

      if (options.signal?.aborted === true) {
        break;
      }
    }

    throw (
      last ??
      failure('uv/packages-failed', 'pip install', {
        status: null,
        stdout: '',
        stderr: 'no package index is configured',
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

type UvFailureCode =
  'uv/install-failed' | 'uv/venv-failed' | 'uv/packages-failed';

function failure(
  code: UvFailureCode,
  command: string,
  result: UvResult,
): ToolchainError {
  const how =
    result.status === null
      ? 'was killed'
      : `exited with status ${result.status}`;
  const tail = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);

  return new ToolchainError(
    code,
    `uv ${command} ${how}${tail === undefined ? '' : `: ${tail}`}`,
    {
      command: `uv ${command}`,
      ...(result.status === null ? {} : { status: result.status }),
    },
  );
}

function runOptions(
  ctx: UvContext,
  installMirror: string = DEFAULT_MIRRORS.python[0]!,
  packageIndex: string = DEFAULT_MIRRORS.packages[0]!,
): UvRunOptions {
  return {
    env: ctx.commandEnv ?? uvEnv(ctx, installMirror, packageIndex),
    ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
}

export function uvEnv(
  ctx: UvContext,
  installMirror: string = DEFAULT_MIRRORS.python[0]!,
  packageIndex: string = DEFAULT_MIRRORS.packages[0]!,
): NodeJS.ProcessEnv {
  const backend = backendPaths(ctx.paths.backendRoot);

  return buildUvEnv({
    tempDir: ctx.tempDir,
    cacheDir: cachePaths(ctx.paths.cacheDir).uv,
    pythonInstallDir: backend.pythonDir,
    installMirror,
    pythonBuild: PYTHON_BUILD,
    packageIndex,
  });
}

/** Where the uv archive is cached. The version is part of the path. */
export function uvArchivePath(
  cacheDir: string,
  target: PlatformTarget,
): string {
  return join(
    cachePaths(cacheDir).downloads,
    'uv',
    UV_VERSION,
    target.uvFilename,
  );
}

function hasCachedArchive(file: string): boolean {
  try {
    return statSync(file).size >= MIN_DOWNLOAD_BYTES;
  } catch {
    return false;
  }
}

export interface DownloadUvOptions {
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (received: number, total: number | null) => void;
  /**
   * URL templates for the uv zip, tried in order. Omitted means the built-in
   * official source; the app passes the user's `mirrors.json` list.
   */
  readonly sources?: readonly string[];
}

export interface InstallUvToolOptions extends DownloadUvOptions {
  readonly paths: ToolchainPaths;
  readonly target?: PlatformTarget;
  readonly signal?: AbortSignal;
  /** Reads the unpacked binary's version; a seam for tests. */
  readonly readVersion?: (uvExe: string) => Promise<string>;
  /** Replaces the final directory rename; a seam for tests. */
  readonly commitDirectory?: (staging: string, target: string) => Promise<void>;
}

export interface InstalledUvTool {
  readonly id: string;
  readonly root: string;
  readonly uvExe: string;
  readonly version: string;
}

/**
 * Tries one URL per source until one download completes.
 *
 * `download` already retries the same URL through transient failures; this is
 * the layer above it, for sources that answer 404 (a mirror that only keeps the
 * newest tag) or refuse the request outright. Cancellation is not a fallback.
 */
async function fetchFirst(
  urls: readonly string[],
  attempt: (url: string) => Promise<unknown>,
): Promise<void> {
  let last: unknown;

  for (const url of urls) {
    try {
      await attempt(url);

      return;
    } catch (error) {
      if (
        error instanceof ToolchainError &&
        error.code === 'download/cancelled'
      ) {
        throw error;
      }

      last = error;
    }
  }

  if (last instanceof Error) {
    throw last;
  }

  throw new ToolchainError('download/failed', 'no uv source is configured', {});
}

interface UvArchive {
  readonly archive: string;
  readonly refetch: () => Promise<void>;
}

async function ensureUvArchive(
  cacheDir: string,
  target: PlatformTarget,
  options: DownloadUvOptions & { readonly signal?: AbortSignal },
): Promise<UvArchive> {
  const archive = uvArchivePath(cacheDir, target);
  const templates = options.sources ?? DEFAULT_MIRRORS.uv;
  const urls = templates.map((source) =>
    source.replaceAll('{asset}', target.uvFilename),
  );
  const refetch = () =>
    fetchFirst(urls, (url) =>
      download({
        url,
        dest: archive,
        minBytes: MIN_DOWNLOAD_BYTES,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );

  if (!hasCachedArchive(archive)) {
    await refetch();
  }

  return { archive, refetch };
}

async function extractUv(
  archive: string,
  destination: string,
  refetch: () => Promise<void>,
): Promise<void> {
  try {
    await extractZip(archive, destination);
  } catch (error) {
    // The cache is disposable input, so a damaged archive must heal itself
    // instead of failing every later run.
    if (
      !(error instanceof ToolchainError) ||
      error.code !== 'archive/unusable'
    ) {
      throw error;
    }

    await rm(archive, { force: true });
    await refetch();
    await extractZip(archive, destination);
  }
}

/**
 * Downloads and unpacks the uv binary. Both steps are skipped when their result
 * is already there: re-extracting a running uv.exe fails on Windows.
 */
export async function downloadUv(
  ctx: UvContext,
  target: PlatformTarget,
  options: DownloadUvOptions = {},
): Promise<string> {
  if (target.archive !== 'zip') {
    throw new ToolchainError(
      'target/unsupported',
      `cannot unpack ${target.uvFilename}: only zip archives are supported`,
      { target: target.uvFilename },
    );
  }

  const backend = backendPaths(ctx.paths.backendRoot);
  const { archive, refetch } = await ensureUvArchive(
    ctx.paths.cacheDir,
    target,
    {
      ...options,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );

  if (!existsSync(backend.uvExe)) {
    await extractUv(archive, dirname(backend.uvExe), refetch);
  }

  if (!existsSync(backend.uvExe)) {
    throw new ToolchainError(
      'uv/missing-binary',
      `the uv archive ${archive} does not contain uv.exe`,
      { archive, entry: 'uv.exe' },
    );
  }

  return backend.uvExe;
}

async function defaultUvToolVersion(uvExe: string): Promise<string> {
  const result = await execa(uvExe, ['--version'], { reject: false });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = /^uv\s+(\S+)/m.exec(output)?.[1];

  if (result.exitCode !== 0 || version === undefined) {
    throw new ToolchainError(
      'uv/install-failed',
      'the unpacked uv executable did not report its version',
      { command: uvExe, reason: output.trim().slice(0, 200) },
    );
  }

  return version;
}

/**
 * Downloads and validates a uv binary, then publishes it under
 * `tools/uv/<uv-id>`. The archive remains in the shared cache.
 */
export async function installUvTool(
  options: InstallUvToolOptions,
): Promise<InstalledUvTool> {
  const target = options.target ?? currentTarget();

  if (target.archive !== 'zip') {
    throw new ToolchainError(
      'target/unsupported',
      `cannot unpack ${target.uvFilename}: only zip archives are supported`,
      { target: target.uvFilename },
    );
  }

  const toolsRoot = join(resolve(options.paths.backendRoot), 'tools', 'uv');
  const readVersion = options.readVersion ?? defaultUvToolVersion;

  await mkdir(toolsRoot, { recursive: true });
  const pinnedId = `uv-${UV_VERSION}`;
  const pinnedRoot = join(toolsRoot, pinnedId);

  if (existsSync(pinnedRoot)) {
    const uvExe = join(pinnedRoot, target.uvExeName);

    try {
      const version = await readVersion(uvExe);

      if (version === UV_VERSION) {
        return {
          id: pinnedId,
          root: pinnedRoot,
          uvExe,
          version,
        };
      }
    } catch {
      // Do not reuse an invalid pinned directory; the immutable commit below
      // will either validate it or report the conflict.
    }
  }

  const { archive, refetch } = await ensureUvArchive(
    options.paths.cacheDir,
    target,
    options,
  );
  const staging = stagingSibling(join(toolsRoot, 'uv-pending'));

  try {
    await extractUv(archive, staging, refetch);
    const stagedExe = join(staging, target.uvExeName);

    if (!existsSync(stagedExe)) {
      throw new ToolchainError(
        'uv/missing-binary',
        `the uv archive ${archive} does not contain ${target.uvExeName}`,
        { archive, entry: target.uvExeName },
      );
    }

    const version = await readVersion(stagedExe);
    const id = `uv-${version}`;

    if (!isVersionId(id)) {
      throw new ToolchainError(
        'uv/install-failed',
        `the unpacked uv version cannot form a safe tool id: ${version}`,
        { reason: version },
      );
    }

    const root = join(toolsRoot, id);
    const uvExe = join(root, target.uvExeName);

    if (existsSync(root)) {
      await rm(staging, { recursive: true, force: true });
      const existing = await readVersion(uvExe);

      if (existing !== version) {
        throw new ToolchainError(
          'uv/install-failed',
          `the immutable uv directory ${id} reports ${existing}`,
          { reason: `expected ${version}, got ${existing}` },
        );
      }

      return { id, root, uvExe, version };
    }

    await (options.commitDirectory ?? rename)(staging, root);
    return { id, root, uvExe, version };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Rebuilds the venv from scratch with the interpreter the downloader unpacked.
 * `--clear` is deliberate: provisioning is an all-or-nothing operation, and a
 * venv left over from an older layout or an older dependency set must not
 * survive. `--python` takes the absolute path, so uv does not go looking for a
 * managed 3.12 it may have installed earlier under another version.
 */
export async function createVenv(
  ctx: UvContext,
  pythonExecutable: string,
  venvDir: string = backendPaths(ctx.paths.backendRoot).venvDir,
): Promise<void> {
  const run = ctx.run ?? runUv;
  const args = ['venv', venvDir, '--python', pythonExecutable, '--clear'];

  const result = await run(contextUvExe(ctx), args, runOptions(ctx));

  if (result.status !== 0) {
    throw failure('uv/venv-failed', 'venv', result);
  }
}

export interface InstallPackagesOptions {
  /**
   * Package indexes, primary first. Each one is a separate `uv pip install`
   * run: uv resolves against every index it is given at once, which is not a
   * fallback and can mix packages from two mirrors. Omitted means the built-in
   * official index; the app passes the user's list.
   */
  readonly indexes?: readonly string[];
  /**
   * The interpreter to install into. Omitted means the builtin backend's venv;
   * a plugin environment passes its own venv python.
   */
  readonly pythonExecutable?: string;
}

/** Installs exact requirement strings into the venv; an empty list is a no-op. */
export async function installPackages(
  ctx: UvContext,
  requirements: readonly string[],
  options: InstallPackagesOptions = {},
): Promise<void> {
  if (requirements.length === 0) {
    return;
  }

  const backend = backendPaths(ctx.paths.backendRoot);
  const run = ctx.run ?? runUv;
  const indexes = options.indexes ?? DEFAULT_MIRRORS.packages;
  const args = [
    'pip',
    'install',
    '--python',
    options.pythonExecutable ?? backend.venvPython,
    ...requirements,
  ];
  let last: ToolchainError | undefined;

  for (const index of indexes) {
    const result = await run(
      contextUvExe(ctx),
      args,
      runOptions(ctx, undefined, index),
    );

    if (result.status === 0) {
      return;
    }

    last = failure('uv/packages-failed', 'pip install', result);

    if (ctx.signal?.aborted === true) {
      break;
    }
  }

  if (last !== undefined) {
    throw last;
  }

  throw new ToolchainError(
    'uv/packages-failed',
    'no package index is configured',
    { command: 'uv pip install' },
  );
}

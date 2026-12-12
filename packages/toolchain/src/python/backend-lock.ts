import { randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface BackendLockOptions {
  readonly deadlineMs?: number;
  readonly staleAfterMs?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly token?: string;
}

interface LockRecord {
  readonly version: 1;
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
  readonly processStart: number;
}

interface LockHandle {
  readonly directory: string;
  readonly file: FileHandle;
  readonly token: string;
}

interface Settings {
  readonly deadlineMs: number;
  readonly staleAfterMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly isProcessAlive: (pid: number) => boolean;
}

const OWNER_FILE = 'owner.json';
const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_STALE_AFTER_MS = 30_000;
const DEFAULT_BASE_DELAY_MS = 25;
const DEFAULT_MAX_DELAY_MS = 500;

function lockError(message: string): Error {
  const error = new Error(message);
  error.name = 'BackendLockError';
  return error;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function processStart(): number {
  return Date.now() - process.uptime() * 1_000;
}

async function readRecord(path: string): Promise<LockRecord | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));

    if (
      typeof value !== 'object' ||
      value === null ||
      (value as { version?: unknown }).version !== 1 ||
      !Number.isSafeInteger((value as { pid?: unknown }).pid) ||
      (value as { pid: number }).pid <= 0 ||
      typeof (value as { token?: unknown }).token !== 'string' ||
      (value as { token: string }).token.length === 0 ||
      typeof (value as { createdAt?: unknown }).createdAt !== 'number' ||
      typeof (value as { processStart?: unknown }).processStart !== 'number'
    ) {
      return null;
    }

    return value as LockRecord;
  } catch {
    return null;
  }
}

async function statIfExists(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

async function ownerForQuarantine(path: string, isDirectory: boolean) {
  return isDirectory ? readRecord(join(path, OWNER_FILE)) : readRecord(path);
}

async function restoreQuarantine(
  quarantine: string,
  lockPath: string,
): Promise<void> {
  if ((await statIfExists(lockPath)) !== null) {
    return;
  }

  await rename(quarantine, lockPath).catch(() => {});
}

async function recoverStale(
  lockPath: string,
  settings: Settings,
): Promise<'retry' | 'wait'> {
  const observed = await statIfExists(lockPath);

  if (observed === null) {
    return 'retry';
  }
  if (settings.now() - observed.mtimeMs < settings.staleAfterMs) {
    return 'wait';
  }

  const preview = await ownerForQuarantine(
    lockPath,
    observed.isDirectory(),
  );

  if (preview !== null && settings.isProcessAlive(preview.pid)) {
    return 'wait';
  }

  const quarantine = `${lockPath}.stale-${randomUUID()}`;

  try {
    await rename(lockPath, quarantine);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'ENOENT') {
      return 'retry';
    }
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      return 'wait';
    }

    throw error;
  }

  const moved = await statIfExists(quarantine);

  if (moved === null) {
    return 'retry';
  }

  const record = await ownerForQuarantine(quarantine, moved.isDirectory());
  const age = settings.now() - moved.mtimeMs;
  const malformed = record === null;
  const dead =
    record !== null &&
    !settings.isProcessAlive(record.pid) &&
    age >= settings.staleAfterMs;

  if (malformed || dead) {
    await rm(quarantine, { recursive: true, force: true });
    return 'retry';
  }

  // A live owner was moved by a losing recoverer. Put it back when the live
  // path is still free; otherwise the new winner now owns the path.
  await restoreQuarantine(quarantine, lockPath);
  return 'wait';
}

async function tryAcquire(
  directory: string,
  token: string,
  now: () => number,
): Promise<LockHandle | null> {
  try {
    await mkdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return null;
    }

    throw error;
  }

  let file: FileHandle | undefined;

  try {
    file = await open(join(directory, OWNER_FILE), 'wx');
    const record: LockRecord = {
      version: 1,
      pid: process.pid,
      token,
      createdAt: now(),
      processStart: processStart(),
    };
    await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    return { directory, file, token };
  } catch (error) {
    await file?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function acquire(
  directory: string,
  token: string,
  settings: Settings,
): Promise<LockHandle> {
  const started = settings.now();
  let attempt = 0;

  for (;;) {
    const acquired = await tryAcquire(directory, token, settings.now);

    if (acquired !== null) {
      return acquired;
    }

    const recovery = await recoverStale(directory, settings);

    if (recovery === 'retry') {
      continue;
    }

    const elapsed = settings.now() - started;

    if (elapsed >= settings.deadlineMs) {
      throw lockError(
        `timed out waiting for backend lock ${directory} after ${elapsed} ms`,
      );
    }

    const delay = Math.min(
      settings.maxDelayMs,
      settings.baseDelayMs * 2 ** attempt,
    );
    attempt += 1;
    await settings.sleep(Math.min(delay, settings.deadlineMs - elapsed));
  }
}

async function release(handle: LockHandle): Promise<void> {
  const ownerPath = join(handle.directory, OWNER_FILE);
  const current = await readRecord(ownerPath);
  const ours =
    current?.token === handle.token &&
    current.pid === process.pid &&
    Math.abs(current.processStart - processStart()) < 1_000;

  await handle.file.close().catch(() => {});

  if (!ours) {
    return;
  }

  const checked = await readRecord(ownerPath);

  if (checked?.token === handle.token) {
    await rm(handle.directory, { recursive: true, force: true });
  }
}

/**
 * Serializes mutable backend-layout work across processes with an atomically
 * created lock directory and a quarantine-based stale recovery path.
 */
export async function withBackendLock<T>(
  backendRoot: string,
  fn: () => Promise<T>,
  options: BackendLockOptions = {},
): Promise<T> {
  const root = resolve(backendRoot);
  const directory = join(root, 'backend.lock');
  const token = options.token ?? randomUUID();
  const settings: Settings = {
    deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
    staleAfterMs: options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    maxDelayMs: options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    now: options.now ?? Date.now,
    sleep:
      options.sleep ??
      ((ms: number) => new Promise<void>((settle) => setTimeout(settle, ms))),
    isProcessAlive: options.isProcessAlive ?? processAlive,
  };

  await mkdir(root, { recursive: true });
  const handle = await acquire(directory, token, settings);

  try {
    const result = await fn();
    await release(handle);
    return result;
  } catch (error) {
    await release(handle).catch(() => {});
    throw error;
  }
}

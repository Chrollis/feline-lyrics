import { BackendError } from '@felyrics/plugin-lifecycle';
import { ManifestError } from '@felyrics/plugin-manifest';
import { ToolchainError } from '@felyrics/toolchain';

import type { IpcResult } from '../../preload/api.js';

/**
 * The IPC edge: one place that validates what the renderer sends and one place
 * that maps an error into the shape the renderer can read. Both are pure, so
 * they are tested without an Electron process; `index.ts` only wires them to
 * `ipcMain` and the live plugin hosts.
 */
export async function asResult<T>(
  run: () => Promise<T>,
): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const code =
      error instanceof ToolchainError ||
      error instanceof BackendError ||
      error instanceof ManifestError
        ? error.code
        : 'ipc/unexpected';
    const data = error instanceof BackendError ? error.data : undefined;

    return {
      ok: false,
      code,
      message: error instanceof Error ? error.message : String(error),
      ...(data === undefined ? {} : { data }),
    };
  }
}

/**
 * A request the renderer may send. There is no host default timeout: the caller
 * that needs a budget passes one, and a call without `timeoutMs` waits as long
 * as the plugin takes (B §6: the caller owns the budget).
 */
export interface PluginCall {
  readonly name: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export function parsePluginCall(value: unknown): PluginCall {
  if (typeof value !== 'object' || value === null) {
    throw new BackendError('protocol/bad-request', 'request must be an object');
  }

  const { name, params, timeoutMs } = value as {
    name?: unknown;
    params?: unknown;
    timeoutMs?: unknown;
  };

  if (typeof name !== 'string') {
    throw new BackendError('protocol/bad-request', 'name must be a string');
  }

  const answer = params ?? {};

  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    throw new BackendError('protocol/bad-request', 'params must be an object');
  }

  return {
    name,
    params: answer as Record<string, unknown>,
    ...(timeoutMs === undefined ? {} : { timeoutMs: positive(timeoutMs) }),
  };
}

function positive(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    throw new BackendError(
      'protocol/bad-request',
      'timeoutMs must be a positive number',
    );
  }

  return value;
}

/**
 * The `{ id }` envelope the enable, disable and uninstall handlers accept.
 * One non-empty string id or a refusal: the id names a directory on disk, so
 * nothing looser may reach the file remover.
 */
export function pluginIdFromRequest(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const id = (value as { id?: unknown }).id;

    if (typeof id === 'string' && id.length > 0) {
      return id;
    }
  }

  throw new BackendError('protocol/bad-request', 'a plugin id is required');
}

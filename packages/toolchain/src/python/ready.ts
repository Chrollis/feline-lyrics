import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

import type { BackendPaths } from '../layout/paths.js';
import { commitStaged } from '../process/staging.js';

/**
 * What a completed provisioning run leaves behind. Written last, so a partial
 * run never looks ready.
 */
export interface ReadyMarker {
  readonly uv: string;
  readonly python: string;
  /** The directories the `.pth` points at, one absolute path per line. */
  readonly imports: string;
  /**
   * The requirement lines the venv was built from. Editing requirements.txt
   * must invalidate the marker, or `--setup` would keep short-circuiting while
   * the venv stays behind.
   */
  readonly requirements: string;
  readonly lockHash?: string;
  readonly pythonAbi?: string;
  readonly pythonTool?: string;
  readonly baseEnvironment?: string;
  readonly platform?: string;
  readonly createdAt?: number;
}

function isReadyMarker(value: unknown): value is ReadyMarker {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const record = value as Record<string, unknown>;

  return (
    typeof record.uv === 'string' &&
    typeof record.python === 'string' &&
    typeof record.imports === 'string' &&
    typeof record.requirements === 'string' &&
    (record.lockHash === undefined || typeof record.lockHash === 'string') &&
    (record.pythonAbi === undefined || typeof record.pythonAbi === 'string') &&
    (record.pythonTool === undefined ||
      typeof record.pythonTool === 'string') &&
    (record.baseEnvironment === undefined ||
      typeof record.baseEnvironment === 'string') &&
    (record.platform === undefined || typeof record.platform === 'string') &&
    (record.createdAt === undefined || typeof record.createdAt === 'number')
  );
}

/** Reads the marker; a missing or broken file means "not ready", not an error. */
export async function readReadyMarker(
  paths: Pick<BackendPaths, 'readyMarker'>,
): Promise<ReadyMarker | null> {
  let text: string;

  try {
    text = await readFile(paths.readyMarker, 'utf8');
  } catch {
    return null;
  }

  try {
    const value: unknown = JSON.parse(text);
    return isReadyMarker(value) ? value : null;
  } catch {
    return null;
  }
}

export function markerMatches(
  marker: ReadyMarker | null,
  expected: ReadyMarker,
): boolean {
  // An empty `python` means "whatever the last install picked": the release
  // policy can follow the newest 3.12 patch, and a marker written by an older
  // run must still count as ready when only uv/imports/requirements are being
  // compared. `provision` writes the real version; only the pre-check uses ''.
  // `uv` works the same way now that its source follows `latest`.
  const python = expected.python === '' || marker?.python === expected.python;
  const uv = expected.uv === '' || marker?.uv === expected.uv;
  const optional = (field: keyof ReadyMarker): boolean =>
    expected[field] === undefined || marker?.[field] === expected[field];

  return (
    marker !== null &&
    uv &&
    python &&
    marker.imports === expected.imports &&
    marker.requirements === expected.requirements &&
    optional('lockHash') &&
    optional('pythonAbi') &&
    optional('pythonTool') &&
    optional('baseEnvironment') &&
    optional('platform')
  );
}

/**
 * Cheap: the marker says the last run finished, the two paths say nobody
 * deleted the pieces underneath it. Whether the venv actually works is a
 * question for `--doctor`.
 */
export async function isReady(
  paths: Pick<BackendPaths, 'uvExe' | 'venvPython' | 'readyMarker'>,
  expected: ReadyMarker,
): Promise<boolean> {
  if (!existsSync(paths.uvExe) || !existsSync(paths.venvPython)) {
    return false;
  }

  return markerMatches(await readReadyMarker(paths), expected);
}

/**
 * The commit point. The marker is published with one rename after its complete
 * body has been written.
 */
export async function writeReadyMarker(
  paths: Pick<BackendPaths, 'readyMarker'>,
  marker: ReadyMarker,
): Promise<void> {
  await commitStaged(paths.readyMarker, 'replace-file', async (staging) =>
    writeFile(staging, `${JSON.stringify(marker, null, 2)}\n`, 'utf8'),
  );
}

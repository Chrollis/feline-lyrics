import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export type CommitStagedMode = 'replace-file' | 'create-directory';

export function stagingSibling(target: string): string {
  const resolvedTarget = resolve(target);
  const hash = createHash('sha256')
    .update(resolvedTarget)
    .digest('hex')
    .slice(0, 12);

  return join(
    dirname(resolvedTarget),
    `.felyrics-stage-${hash}-${process.pid}-${randomUUID()}`,
  );
}

async function assertMissing(target: string): Promise<void> {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }

    throw error;
  }

  const error = new Error(
    `EEXIST: refusing to replace existing target ${target}`,
  ) as NodeJS.ErrnoException;

  error.code = 'EEXIST';
  error.path = target;
  throw error;
}

/**
 * Builds a sibling staging path and commits it with one rename. The build owns
 * creating and closing the file or directory before this function renames it.
 */
export async function commitStaged<T>(
  target: string,
  mode: CommitStagedMode,
  build: (staging: string) => Promise<T>,
): Promise<T> {
  const resolvedTarget = resolve(target);
  const parent = dirname(resolvedTarget);

  await mkdir(parent, { recursive: true });

  if (mode === 'create-directory') {
    await assertMissing(resolvedTarget);
  }

  const staging = stagingSibling(resolvedTarget);

  try {
    const result = await build(staging);

    if (mode === 'create-directory') {
      await assertMissing(resolvedTarget);
    }

    await rename(staging, resolvedTarget);
    return result;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

import { readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  resolveActiveBackend,
  resolveActivePlugin,
  type ActiveBackendPaths,
  type ActivePluginPaths,
} from './active.js';
import { isVersionId } from './environment.js';
import { readReadyMarker, type ReadyMarker } from './ready.js';
import type { PlatformTarget } from './target.js';

export interface RetentionFailure {
  readonly kind: 'active-state' | 'environment' | 'tool';
  readonly path: string;
  readonly reason: string;
}

export interface RetentionResult {
  readonly safe: boolean;
  readonly removed: readonly string[];
  readonly skipped: readonly RetentionFailure[];
  readonly retained: readonly string[];
}

export interface RetentionOptions {
  readonly remove?: (path: string) => Promise<void>;
}

interface VersionEntry {
  readonly id: string;
  readonly path: string;
  readonly marker: ReadyMarker | null;
  readonly timestamp: number;
}

function failure(
  kind: RetentionFailure['kind'],
  path: string,
  error: unknown,
): RetentionFailure {
  return {
    kind,
    path,
    reason: error instanceof Error ? error.message : String(error),
  };
}

async function versionEntries(
  environmentsRoot: string,
): Promise<VersionEntry[]> {
  let entries;

  try {
    entries = await readdir(environmentsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }

    throw error;
  }

  const result: VersionEntry[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !isVersionId(entry.name)) {
      continue;
    }

    const path = join(environmentsRoot, entry.name);
    const marker = await readReadyMarker({
      readyMarker: join(path, '.ready'),
    });
    const timestamp = marker?.createdAt ?? (await stat(path)).mtimeMs;

    result.push({ id: entry.name, path, marker, timestamp });
  }

  return result;
}

function retentionPlan(
  entries: readonly VersionEntry[],
  activeId: string,
): {
  readonly active: VersionEntry | undefined;
  readonly retained: readonly VersionEntry[];
  readonly remove: readonly VersionEntry[];
} {
  const active = entries.find((entry) => entry.id === activeId);
  const previous = entries
    .filter((entry) => entry.id !== activeId && entry.marker !== null)
    .sort((left, right) => right.timestamp - left.timestamp)[0];
  const retained = [active, previous].filter(
    (entry): entry is VersionEntry => entry !== undefined,
  );
  const retainedIds = new Set(retained.map((entry) => entry.id));
  const remove = entries.filter(
    (entry) =>
      entry.id !== activeId &&
      entry.marker !== null &&
      !retainedIds.has(entry.id),
  );

  return { active, retained, remove };
}

async function reclaimEnvironmentRoot(
  environmentsRoot: string,
  activeId: string,
  options: RetentionOptions,
): Promise<
  RetentionResult & {
    readonly activeValid: boolean;
    readonly toolIdentityComplete: boolean;
  }
> {
  const entries = await versionEntries(environmentsRoot);
  const plan = retentionPlan(entries, activeId);
  const activeValid = plan.active !== undefined && plan.active.marker !== null;

  if (!activeValid) {
    return {
      safe: false,
      removed: [],
      skipped: [
        {
          kind: 'active-state',
          path: join(environmentsRoot, activeId),
          reason: 'active environment or its ready marker is invalid',
        },
      ],
      retained: entries.map((entry) => entry.path),
      activeValid: false,
      toolIdentityComplete: false,
    };
  }

  const remove =
    options.remove ??
    ((path: string) => rm(path, { recursive: true, force: true }));
  const removed: string[] = [];
  const skipped: RetentionFailure[] = [];
  const retained = plan.retained.map((entry) => entry.path);

  for (const entry of plan.remove) {
    try {
      await remove(entry.path);
      removed.push(entry.path);
    } catch (error) {
      skipped.push(failure('environment', entry.path, error));
      retained.push(entry.path);
    }
  }

  return {
    safe: skipped.length === 0,
    removed,
    skipped,
    retained,
    toolIdentityComplete: entries.every((entry) => entry.marker !== null),
    activeValid: true,
  };
}

/** Reclaims inactive plugin environment directories for one plugin root. */
export async function reclaimPluginEnvironment(
  pluginRoot: string,
  target: PlatformTarget,
  options: RetentionOptions = {},
): Promise<RetentionResult> {
  let active: ActivePluginPaths | null;

  try {
    active = await resolveActivePlugin(pluginRoot, target);
  } catch (error) {
    return {
      safe: false,
      removed: [],
      skipped: [failure('active-state', pluginRoot, error)],
      retained: [],
    };
  }

  if (active === null) {
    return {
      safe: false,
      removed: [],
      skipped: [
        {
          kind: 'active-state',
          path: pluginRoot,
          reason: 'active plugin manifest is missing',
        },
      ],
      retained: [],
    };
  }

  const result = await reclaimEnvironmentRoot(
    join(resolve(pluginRoot), 'envs'),
    active.activeManifest.environment,
    options,
  );

  return {
    safe: result.safe,
    removed: result.removed,
    skipped: result.skipped,
    retained: result.retained,
  };
}

async function toolDirectories(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isVersionId(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

/**
 * Reclaims old base environments, plugin environments, and unreferenced tools.
 * Call only after a successful root active switch while holding backend.lock.
 */
export async function reclaimBackendVersions(
  backendRoot: string,
  target: PlatformTarget,
  options: RetentionOptions = {},
): Promise<RetentionResult> {
  const root = resolve(backendRoot);
  let active: ActiveBackendPaths | null;

  try {
    active = await resolveActiveBackend(root, target);
  } catch (error) {
    return {
      safe: false,
      removed: [],
      skipped: [failure('active-state', root, error)],
      retained: [],
    };
  }

  if (active === null) {
    return {
      safe: false,
      removed: [],
      skipped: [
        {
          kind: 'active-state',
          path: root,
          reason: 'active backend manifest is missing',
        },
      ],
      retained: [],
    };
  }

  const base = await reclaimEnvironmentRoot(
    join(root, 'envs', 'base'),
    active.activeManifest.baseEnvironment,
    options,
  );

  if (!base.activeValid) {
    return {
      safe: false,
      removed: [],
      skipped: base.skipped,
      retained: base.retained,
    };
  }

  const removed = [...base.removed];
  const skipped = [...base.skipped];
  const retainedPaths = [...base.retained];
  const retainedMarkers: ReadyMarker[] = [];
  let environmentUnsafe = !base.safe;
  let toolsComplete = base.toolIdentityComplete;

  for (const path of base.retained) {
    const marker = await readReadyMarker({
      readyMarker: join(path, '.ready'),
    });

    if (marker === null) {
      toolsComplete = false;
    } else {
      retainedMarkers.push(marker);
    }
  }

  let pluginIds: string[] = [];

  try {
    pluginIds = (
      await readdir(join(root, 'plugin-envs'), {
        withFileTypes: true,
      })
    )
      .filter((entry) => entry.isDirectory() && isVersionId(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  for (const id of pluginIds) {
    const pluginRoot = join(root, 'plugin-envs', id);

    try {
      const pluginActive: ActivePluginPaths | null = await resolveActivePlugin(
        pluginRoot,
        target,
      );

      if (pluginActive === null) {
        toolsComplete = false;
        environmentUnsafe = true;
        skipped.push({
          kind: 'active-state',
          path: pluginRoot,
          reason: 'active plugin manifest is missing',
        });
        continue;
      }

      const plugin = await reclaimEnvironmentRoot(
        join(pluginRoot, 'envs'),
        pluginActive.activeManifest.environment,
        options,
      );
      removed.push(...plugin.removed);
      skipped.push(...plugin.skipped);
      retainedPaths.push(...plugin.retained);
      environmentUnsafe ||= !plugin.safe;
      toolsComplete &&= plugin.toolIdentityComplete;

      for (const path of plugin.retained) {
        const marker = await readReadyMarker({
          readyMarker: join(path, '.ready'),
        });

        if (marker === null) {
          toolsComplete = false;
        } else {
          retainedMarkers.push(marker);
        }
      }
    } catch (error) {
      toolsComplete = false;
      environmentUnsafe = true;
      skipped.push(failure('active-state', pluginRoot, error));
    }
  }

  if (environmentUnsafe || !toolsComplete) {
    return {
      safe: !environmentUnsafe,
      removed,
      skipped,
      retained: retainedPaths,
    };
  }

  const uvIds = new Set<string>([active.activeManifest.uv]);
  const pythonIds = new Set<string>();

  for (const marker of retainedMarkers) {
    uvIds.add(`uv-${marker.uv}`);

    if (marker.pythonTool !== undefined) {
      pythonIds.add(marker.pythonTool);
    }
  }

  const remove =
    options.remove ??
    ((path: string) => rm(path, { recursive: true, force: true }));

  for (const [kind, keep] of [
    ['uv', uvIds],
    ['python', pythonIds],
  ] as const) {
    const toolsRoot = join(root, 'tools', kind);

    for (const id of await toolDirectories(toolsRoot)) {
      if (keep.has(id)) {
        continue;
      }

      const path = join(toolsRoot, id);

      try {
        await remove(path);
        removed.push(path);
      } catch (error) {
        skipped.push(failure('tool', path, error));
      }
    }
  }

  return { safe: true, removed, skipped, retained: retainedPaths };
}

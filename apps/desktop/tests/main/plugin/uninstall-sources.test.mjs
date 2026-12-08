import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createUninstallSources } from '../../../src/main/plugin/uninstall-sources.ts';

const ID = 'fixtures.echo';

function paths(label) {
  return {
    cacheDir: `${label}/cache`,
    tempDir: `${label}/temp`,
    backendRoot: `${label}/backend`,
    pluginEnvsRoot: `${label}/envs`,
    hostBackendRoot: `${label}/host-backend`,
    builtinPluginsRoot: `${label}/builtin-plugins`,
    userPluginsRoot: `${label}/plugins`,
  };
}

function dependencies(overrides = {}) {
  return {
    hostPaths: () => paths('current'),
    removePluginFiles: async () => {},
    hosts: () => null,
    discovered: () => [],
    setDiscovered: () => {},
    find: () => ({ id: ID }),
    removeBackend: async () => {},
    jobIds: { delete: () => {} },
    list: () => [],
    ...overrides,
  };
}

test('removeFiles reads the host paths when it runs, not when built', async () => {
  const seen = [];
  let current = paths('first');
  const sources = createUninstallSources(
    dependencies({
      hostPaths: () => current,
      removePluginFiles: async (target, roots) => {
        seen.push([target, roots.userPluginsRoot]);
      },
    }),
  );

  await sources.removeFiles(ID);
  current = paths('second');
  await sources.removeFiles(ID);

  assert.deepEqual(seen, [
    [ID, 'first/plugins'],
    [ID, 'second/plugins'],
  ]);
});

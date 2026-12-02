import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createUninstallSources } from '../src/main/plugin-uninstall-sources.ts';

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

function row(id, root) {
  return { manifest: { id }, root };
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

test('removeHost is a no-op when the host table is gone', () => {
  const sources = createUninstallSources(dependencies());

  assert.doesNotThrow(() => sources.removeHost(ID));
});

test('removeHost drops the handle on the live host table', () => {
  const removed = [];
  const sources = createUninstallSources(
    dependencies({
      hosts: () => ({
        remove: (target) => {
          removed.push(target);
        },
      }),
    }),
  );

  sources.removeHost(ID);

  assert.deepEqual(removed, [ID]);
});

test('forgetDiscovered drops only the matching user row', () => {
  const other = row('other.plugin', 'user');
  const builtin = row(ID, 'builtin');
  const target = row(ID, 'user');
  let next;
  const sources = createUninstallSources(
    dependencies({
      discovered: () => [target, other, builtin],
      setDiscovered: (value) => {
        next = value;
      },
    }),
  );

  sources.forgetDiscovered(ID);

  assert.deepEqual(next, [other, builtin]);
  assert.equal(next[0], other, 'other rows keep their identity');
  assert.equal(next[1], builtin, 'a builtin row with the same id is kept');
});

test('the forwarding sources are the injected references', () => {
  const find = () => ({ id: ID });
  const removeBackend = async () => {};
  const jobIds = { delete: () => {} };
  const listed = [{ id: ID }];
  const list = () => listed;
  const sources = createUninstallSources(
    dependencies({ find, removeBackend, jobIds, list }),
  );

  assert.equal(sources.find, find);
  assert.equal(sources.removeBackend, removeBackend);
  assert.equal(sources.jobIds, jobIds);
  assert.equal(sources.list, list);
});

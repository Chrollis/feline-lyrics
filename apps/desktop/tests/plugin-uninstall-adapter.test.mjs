import assert from 'node:assert/strict';
import { test } from 'node:test';

import { uninstallUserPluginRequest } from '../src/main/plugin-uninstall-adapter.ts';
import { asResult, pluginIdFromRequest } from '../src/main/plugin-ipc.ts';
import { uninstallUserPlugin as uninstallUserPluginRuntime } from '../src/main/plugin-uninstall-runtime.ts';

const ID = 'fixtures.echo';

function dependencies(events, list, overrides = {}) {
  const sources = {
    find: (id) => {
      events.push(`find:${id}`);

      return { id };
    },
    removeFiles: async (id) => {
      events.push(`files:${id}`);
    },
    removeBackend: async (id) => {
      events.push(`backend:${id}`);
    },
    removeHost: (id) => {
      events.push(`host:${id}`);
    },
    forgetDiscovered: (id) => {
      events.push(`forget:${id}`);
    },
    jobIds: {
      delete: (id) => {
        events.push(`job:${id}`);
      },
    },
    list: async () => {
      events.push('list');

      return list;
    },
  };

  return {
    parse: pluginIdFromRequest,
    run: uninstallUserPluginRuntime,
    sources: { ...sources, ...(overrides.sources ?? {}) },
    uninstall:
      overrides.uninstall ??
      (async (id, run) => {
        events.push(`uninstall:${id}`);

        return run(async (target) => {
          events.push(`disable:${target}`);
        });
      }),
  };
}

test('a valid request runs every injected source in runtime order', async () => {
  const events = [];
  const listed = [{ id: ID, state: 'ACTIVE' }];

  const result = await uninstallUserPluginRequest(
    { id: ID },
    dependencies(events, listed),
  );

  assert.deepEqual(events, [
    `uninstall:${ID}`,
    `find:${ID}`,
    `disable:${ID}`,
    `files:${ID}`,
    `backend:${ID}`,
    `host:${ID}`,
    `forget:${ID}`,
    `job:${ID}`,
    'list',
  ]);
  assert.equal(result, listed);
});

test('a malformed request is refused before the controller runs', async () => {
  const bad = [
    undefined,
    null,
    'felyrics.media',
    3,
    ['felyrics.media'],
    {},
    { id: '' },
    { id: 3 },
    { id: null },
  ];

  for (const request of bad) {
    let calls = 0;

    await assert.rejects(
      uninstallUserPluginRequest(request, {
        parse: pluginIdFromRequest,
        run: uninstallUserPluginRuntime,
        sources: {},
        uninstall: async () => {
          calls += 1;

          return [];
        },
      }),
      (error) =>
        error.code === 'protocol/bad-request' &&
        error.message === 'a plugin id is required',
      JSON.stringify(request),
    );
    assert.equal(calls, 0, JSON.stringify(request));
  }
});

test('a failing backend removal stops before the handle and the list', async () => {
  const events = [];
  const failure = new Error('the backend route is stuck');
  const deps = dependencies(events, [], {
    sources: {
      removeBackend: async (id) => {
        events.push(`backend:${id}`);
        throw failure;
      },
    },
  });

  await assert.rejects(
    uninstallUserPluginRequest({ id: ID }, deps),
    (error) => error === failure,
  );

  assert.deepEqual(events, [
    `uninstall:${ID}`,
    `find:${ID}`,
    `disable:${ID}`,
    `files:${ID}`,
    `backend:${ID}`,
  ]);
  for (const skipped of ['host', 'forget', 'job', 'list']) {
    assert.equal(
      events.some((event) => event.startsWith(`${skipped}:`) || event === skipped),
      false,
      skipped,
    );
  }
});

test('the IPC edge keeps a malformed request a protocol/bad-request', async () => {
  const result = await asResult(() =>
    uninstallUserPluginRequest(
      {},
      {
        parse: pluginIdFromRequest,
        run: uninstallUserPluginRuntime,
        sources: {},
        uninstall: async () => [],
      },
    ),
  );

  assert.deepEqual(result, {
    ok: false,
    code: 'protocol/bad-request',
    message: 'a plugin id is required',
  });
  assert.equal('data' in result, false, 'the parser carries no error data');
});

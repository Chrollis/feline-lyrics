// The IPC edge is pure: the app's tests can assert the error mapping and the
// request validation without starting Electron. The handlers in `index.ts` are
// three lines around these functions.
//
// Merged from plugin-uninstall-ipc.test.mjs (channel and envelope pins) and
// plugin-uninstall-adapter.test.mjs (parse-before-queue).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { BackendError } from '@felyrics/plugin-lifecycle';

import {
  asResult,
  parsePluginCall,
  pluginIdFromRequest,
} from '../../../src/main/plugin/ipc.ts';
import { uninstallUserPluginRequest } from '../../../src/main/plugin/uninstall-adapter.ts';
import { uninstallUserPlugin as uninstallUserPluginRuntime } from '../../../src/main/plugin/uninstall-runtime.ts';

const preloadUrl = new URL('../../../src/preload/index.ts', import.meta.url);
const mainUrl = new URL('../../../src/main/index.ts', import.meta.url);

async function source(url) {
  return readFile(url, 'utf8');
}

test('asResult keeps a backend code', async () => {
  const answer = await asResult(async () => {
    throw new BackendError('core/not-ready', 'the hosts are not enabled');
  });

  assert.deepEqual(answer, {
    ok: false,
    code: 'core/not-ready',
    message: 'the hosts are not enabled',
  });
});

test('asResult forwards the data an error carried', async () => {
  const answer = await asResult(async () => {
    throw new BackendError('core/internal', 'replaced', {
      originalCode: 'fixtures.echo/boom',
    });
  });

  assert.deepEqual(answer, {
    ok: false,
    code: 'core/internal',
    message: 'replaced',
    data: { originalCode: 'fixtures.echo/boom' },
  });
});

test('asResult turns an unknown failure into ipc/unexpected', async () => {
  const answer = await asResult(async () => {
    throw new Error('the renderer sent nonsense');
  });

  assert.deepEqual(answer, {
    ok: false,
    code: 'ipc/unexpected',
    message: 'the renderer sent nonsense',
  });
});

test('a request carries a name, params and an optional timeout', () => {
  assert.deepEqual(parsePluginCall({ name: 'felyrics.media/probe' }), {
    name: 'felyrics.media/probe',
    params: {},
  });
  assert.deepEqual(
    parsePluginCall({
      name: 'felyrics.media/probe',
      params: { path: 'song.flac' },
      timeoutMs: 5000,
    }),
    {
      name: 'felyrics.media/probe',
      params: { path: 'song.flac' },
      timeoutMs: 5000,
    },
  );
});

test('a malformed request is refused before the host sees it', () => {
  const bad = [
    null,
    'probe',
    {},
    { name: 3 },
    { name: 'probe', params: [] },
    { name: 'probe', params: 'path' },
    { name: 'probe', timeoutMs: 0 },
    { name: 'probe', timeoutMs: -1 },
    { name: 'probe', timeoutMs: Number.NaN },
  ];

  for (const value of bad) {
    assert.throws(
      () => parsePluginCall(value),
      (error) => error.code === 'protocol/bad-request',
      JSON.stringify(value),
    );
  }
});

test('a plugin id request is one non-empty string id', () => {
  assert.equal(pluginIdFromRequest({ id: 'felyrics.media' }), 'felyrics.media');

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

  for (const value of bad) {
    assert.throws(
      () => pluginIdFromRequest(value),
      (error) =>
        error.code === 'protocol/bad-request' &&
        error.message === 'a plugin id is required',
      JSON.stringify(value),
    );
  }
});

/**
 * The uninstall IPC seam is one channel name and one envelope. Electron's
 * `ipcMain`/`contextBridge` cannot be exercised outside the app, so this pins
 * the two registrations as source text: a renamed channel or a dropped `{ id }`
 * envelope fails here instead of only in a manual run.
 */
test('preload sends the uninstall id in an id envelope', async () => {
  const text = await source(preloadUrl);

  assert.ok(
    text.includes("uninstall: (id) => ipcRenderer.invoke('plugin:uninstall', { id })"),
    'preload exposes plugins.uninstall on the plugin:uninstall channel',
  );
});

test('main registers plugin:uninstall on the adapter handler', async () => {
  const text = await source(mainUrl);
  const start = text.indexOf("ipcMain.handle('plugin:uninstall'");

  assert.notEqual(start, -1, 'main registers the plugin:uninstall channel');

  const end = text.indexOf('\n);', start);
  assert.notEqual(end, -1, 'the registration is a closed call');

  const registration = text.slice(start, end);

  assert.ok(
    registration.includes('asResult(() => uninstallUserPluginRequest(request))'),
    'the registration runs the adapter through asResult',
  );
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

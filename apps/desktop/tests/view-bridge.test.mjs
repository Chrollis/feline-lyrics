import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BRIDGE_VERSION,
  initEnvelope,
  isHello,
  isOwnPublicMethod,
  isReady,
  parseViewRequest,
  pluginOrigin,
  requestId,
  responseEnvelope,
  unknownMethodError,
} from '../src/renderer/view-bridge.ts';

const PLUGIN_ID = 'felyrics.media';
const VIEW_ID = 'felyrics.media/player';
const TOKEN = 'a-token';
const METHODS = ['felyrics.media/probe', 'felyrics.media/video-probe'];

test('each plugin id has one origin and the init names the call capability', () => {
  assert.equal(BRIDGE_VERSION, 1);
  assert.equal(pluginOrigin(PLUGIN_ID), 'plugin://felyrics.media');
  assert.deepEqual(initEnvelope(PLUGIN_ID, VIEW_ID, TOKEN), {
    v: 1,
    kind: 'init',
    pluginId: PLUGIN_ID,
    viewId: VIEW_ID,
    token: TOKEN,
    theme: { mode: 'light', tokens: {} },
    capabilities: ['plugin.call'],
  });
});

test('a hello is only the version-one hello envelope', () => {
  assert.equal(isHello({ v: 1, kind: 'hello' }), true);
  assert.equal(isHello({ v: 2, kind: 'hello' }), false);
  assert.equal(isHello({ v: 1, kind: 'init' }), false);
  assert.equal(isHello(null), false);
  assert.equal(isHello([{ v: 1, kind: 'hello' }]), false);
});

test('ready must carry the token this bridge handed out', () => {
  assert.equal(isReady({ v: 1, kind: 'ready', token: TOKEN }, TOKEN), true);
  assert.equal(isReady({ v: 1, kind: 'ready', token: 'other' }, TOKEN), false);
  assert.equal(isReady({ v: 1, kind: 'ready' }, TOKEN), false);
  assert.equal(isReady({ v: 2, kind: 'ready', token: TOKEN }, TOKEN), false);
});

test('a request needs a positive integer id and the plugin.call envelope', () => {
  const request = {
    v: 1,
    kind: 'request',
    id: 7,
    capability: 'plugin.call',
    method: 'probe',
    params: { path: 'song.flac' },
  };

  assert.equal(requestId(request), 7);
  assert.deepEqual(parseViewRequest(request), {
    id: 7,
    capability: 'plugin.call',
    method: 'probe',
    params: { path: 'song.flac' },
  });
});

test('request ids and envelopes outside the contract are not answered', () => {
  const base = {
    v: 1,
    kind: 'request',
    id: 1,
    capability: 'plugin.call',
    method: 'probe',
    params: {},
  };

  for (const id of [0, -1, 1.5, '1', null]) {
    assert.equal(requestId({ ...base, id }), null);
  }

  assert.equal(requestId({ ...base, kind: 'response' }), null);
  assert.equal(requestId({ ...base, v: 2 }), null);
  assert.equal(parseViewRequest({ ...base, capability: 'view.open' }), null);
  assert.equal(parseViewRequest({ ...base, method: '' }), null);
  assert.equal(parseViewRequest({ ...base, method: 4 }), null);
  assert.equal(parseViewRequest({ ...base, params: null }), null);
  assert.equal(parseViewRequest({ ...base, params: [] }), null);
});

test('a view may call only a public method of its own plugin', () => {
  assert.equal(isOwnPublicMethod(PLUGIN_ID, 'probe', METHODS), true);
  assert.equal(isOwnPublicMethod(PLUGIN_ID, 'video-probe', METHODS), true);
  assert.equal(isOwnPublicMethod(PLUGIN_ID, 'decode', METHODS), false);
  assert.equal(isOwnPublicMethod('someone.other', 'probe', METHODS), false);
  assert.equal(
    isOwnPublicMethod(PLUGIN_ID, 'felyrics.media/probe', METHODS),
    false,
  );
});

test('a method its plugin does not publish answers protocol/unknown-method', () => {
  assert.equal(unknownMethodError(PLUGIN_ID, 'probe', METHODS), null);
  assert.deepEqual(unknownMethodError(PLUGIN_ID, 'decode', METHODS), {
    code: 'protocol/unknown-method',
    message: 'The plugin has no public method named decode.',
  });
  assert.deepEqual(unknownMethodError('someone.other', 'probe', METHODS), {
    code: 'protocol/unknown-method',
    message: 'The plugin has no public method named probe.',
  });
});

test('responses keep the request id and an optional error payload', () => {
  assert.deepEqual(responseEnvelope(3, { ok: true, value: { pong: true } }), {
    v: 1,
    kind: 'response',
    id: 3,
    ok: true,
    result: { pong: true },
  });
  assert.deepEqual(
    responseEnvelope(4, { ok: false, code: 'core/internal', message: 'no' }),
    {
      v: 1,
      kind: 'response',
      id: 4,
      ok: false,
      error: { code: 'core/internal', message: 'no' },
    },
  );
  assert.deepEqual(
    responseEnvelope(5, {
      ok: false,
      code: 'felyrics.media/bad-request',
      message: 'no',
      data: { reason: 'path' },
    }),
    {
      v: 1,
      kind: 'response',
      id: 5,
      ok: false,
      error: {
        code: 'felyrics.media/bad-request',
        message: 'no',
        data: { reason: 'path' },
      },
    },
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BRIDGE_VERSION,
  HELLO_TIMEOUT_MS,
  LOAD_GRACE_MS,
  MAX_MESSAGE_BYTES,
  READY_TIMEOUT_MS,
  createViewBridge,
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

function fakeEnvironment() {
  const listeners = new Set();
  const timers = new Map();
  let nextTimer = 1;

  return {
    environment: {
      addEventListener(type, listener) {
        if (type === 'message') {
          listeners.add(listener);
        }
      },
      removeEventListener(type, listener) {
        if (type === 'message') {
          listeners.delete(listener);
        }
      },
      setTimeout(handler, timeoutMs) {
        const handle = nextTimer;
        nextTimer += 1;
        timers.set(handle, { handler, timeoutMs });
        return handle;
      },
      clearTimeout(handle) {
        timers.delete(handle);
      },
    },
    listeners,
    timers,
    fire(data, source, origin) {
      for (const listener of [...listeners]) {
        listener({ data, source, origin });
      }
    },
    delays() {
      return [...timers.values()].map((timer) => timer.timeoutMs);
    },
    advance(ms) {
      for (const [handle, timer] of [...timers]) {
        if (timer.timeoutMs <= ms) {
          timers.delete(handle);
          timer.handler();
        }
      }
    },
  };
}

function fakeIframe() {
  const loadListeners = new Set();
  const posted = [];
  const contentWindow = {
    postMessage(data, targetOrigin, transfer) {
      posted.push({ data, targetOrigin, transfer });
    },
  };
  const iframe = {
    src: 'about:blank',
    contentWindow,
    addEventListener(type, listener) {
      if (type === 'load') {
        loadListeners.add(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type === 'load') {
        loadListeners.delete(listener);
      }
    },
  };

  return {
    iframe,
    posted,
    loadListeners,
    load() {
      for (const listener of [...loadListeners]) {
        listener();
      }
    },
  };
}

function makeBridge() {
  const environment = fakeEnvironment();
  const frame = fakeIframe();
  const errors = [];
  const ready = [];
  const calls = [];
  const bridge = createViewBridge({
    iframe: frame.iframe,
    pluginId: PLUGIN_ID,
    viewId: VIEW_ID,
    methods: () => METHODS,
    call: async (request) => {
      calls.push(request);
      return { ok: true, value: { pong: true } };
    },
    onReady: () => ready.push(true),
    onError: (message) => errors.push(message),
    environment: environment.environment,
  });

  return { bridge, environment, frame, errors, ready, calls };
}

function sayHello(environment, frame) {
  environment.fire(
    { v: 1, kind: 'hello' },
    frame.iframe.contentWindow,
    'plugin://felyrics.media',
  );
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2_000;

  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.fail(`timed out waiting for ${label}`);
}

async function settledBridge() {
  const setup = makeBridge();
  sayHello(setup.environment, setup.frame);

  const init = setup.frame.posted[0];
  const port = init.transfer[0];
  const replies = [];

  port.onmessage = (event) => replies.push(event.data);
  port.start();
  port.postMessage({ v: 1, kind: 'ready', token: init.data.token });
  await waitFor(() => setup.ready.length === 1, 'ready');

  return { ...setup, port, replies };
}

test('a hello from another window or another origin is ignored', () => {
  const { bridge, environment, frame } = makeBridge();

  environment.fire({ v: 1, kind: 'hello' }, {}, 'plugin://felyrics.media');
  environment.fire(
    { v: 1, kind: 'hello' },
    frame.iframe.contentWindow,
    'plugin://someone.else',
  );

  assert.deepEqual(frame.posted, []);
  assert.equal(environment.listeners.size, 1);
  assert.deepEqual(environment.delays(), [HELLO_TIMEOUT_MS]);

  sayHello(environment, frame);

  assert.equal(frame.posted.length, 1);
  assert.equal(environment.listeners.size, 0);
  assert.deepEqual(environment.delays(), [READY_TIMEOUT_MS]);

  bridge.close();
});

test('one hello gets the init envelope and one transferred port', (t) => {
  const { bridge, environment, frame } = makeBridge();

  t.after(() => bridge.close());
  sayHello(environment, frame);

  const [posted] = frame.posted;

  assert.equal(posted.targetOrigin, 'plugin://felyrics.media');
  assert.equal(posted.transfer.length, 1);
  assert.equal(typeof posted.transfer[0].postMessage, 'function');
  assert.equal(typeof posted.transfer[0].start, 'function');
  assert.equal(typeof posted.data.token, 'string');
  assert.ok(posted.data.token.length > 0);
  assert.deepEqual(posted.data, {
    v: 1,
    kind: 'init',
    pluginId: PLUGIN_ID,
    viewId: VIEW_ID,
    token: posted.data.token,
    theme: { mode: 'light', tokens: {} },
    capabilities: ['plugin.call'],
  });
  t.after(() => posted.transfer[0].close());
});

test('a ready token is accepted and a request is answered over the port', async (t) => {
  const { bridge, environment, port, replies, ready, calls } =
    await settledBridge();

  t.after(() => {
    bridge.close();
    port.close();
  });
  assert.deepEqual(environment.delays(), []);
  assert.deepEqual(ready, [true]);

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 2,
    capability: 'plugin.call',
    method: 'probe',
    params: { path: 'song.flac' },
  });
  await waitFor(() => replies.length === 1, 'response');

  assert.deepEqual(calls, [
    { name: 'felyrics.media/probe', params: { path: 'song.flac' } },
  ]);
  assert.deepEqual(replies[0], {
    v: 1,
    kind: 'response',
    id: 2,
    ok: true,
    result: { pong: true },
  });
});

test('the wrong ready token fails the view', async (t) => {
  const { bridge, environment, frame, errors } = makeBridge();
  t.after(() => bridge.close());
  sayHello(environment, frame);

  const init = frame.posted[0];
  const port = init.transfer[0];
  t.after(() => port.close());

  port.postMessage({ v: 1, kind: 'ready', token: 'other-token' });
  await waitFor(() => errors.length === 1, 'handshake error');

  assert.deepEqual(errors, [
    'The plugin view sent an unexpected handshake reply.',
  ]);
  assert.equal(environment.listeners.size, 0);
  assert.deepEqual(environment.delays(), []);
});

test('no hello fails the view when the deadline passes', (t) => {
  const { bridge, environment, errors, frame } = makeBridge();
  t.after(() => bridge.close());

  assert.deepEqual(environment.delays(), [HELLO_TIMEOUT_MS]);

  environment.advance(HELLO_TIMEOUT_MS);

  assert.deepEqual(errors, ['The plugin view did not send hello in time.']);
  assert.equal(environment.listeners.size, 0);
  assert.equal(frame.loadListeners.size, 0);
  assert.equal(environment.timers.size, 0);
});

test('a loaded document gets a short grace before it must say hello', (t) => {
  const { bridge, environment, errors, frame } = makeBridge();
  t.after(() => bridge.close());

  frame.iframe.src = 'plugin://felyrics.media/ui/player.html';
  frame.load();

  assert.deepEqual(environment.delays(), [LOAD_GRACE_MS]);

  environment.advance(LOAD_GRACE_MS);

  assert.deepEqual(errors, ['The plugin view did not send hello in time.']);
  assert.equal(environment.listeners.size, 0);
  assert.equal(frame.loadListeners.size, 0);
  assert.equal(environment.timers.size, 0);
});

test('the initial about:blank load does not start the grace', (t) => {
  const { bridge, environment, frame } = makeBridge();
  t.after(() => bridge.close());

  frame.load();

  assert.deepEqual(environment.delays(), [HELLO_TIMEOUT_MS]);
});

test('a hello after load cancels the load grace', (t) => {
  const { bridge, environment, errors, frame } = makeBridge();
  t.after(() => bridge.close());

  frame.iframe.src = 'plugin://felyrics.media/ui/player.html';
  frame.load();
  sayHello(environment, frame);

  assert.deepEqual(environment.delays(), [READY_TIMEOUT_MS]);

  environment.advance(LOAD_GRACE_MS);

  assert.deepEqual(errors, []);
});

test('no ready fails the view when the deadline passes', (t) => {
  const { bridge, environment, errors, frame } = makeBridge();
  t.after(() => bridge.close());
  sayHello(environment, frame);
  t.after(() => frame.posted[0].transfer[0].close());

  environment.advance(READY_TIMEOUT_MS);

  assert.deepEqual(errors, ['The plugin view did not become ready in time.']);
  assert.equal(environment.listeners.size, 0);
  assert.equal(environment.timers.size, 0);
});

test('an oversized request is answered with protocol/oversize', async (t) => {
  const { bridge, port, replies, calls } = await settledBridge();
  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 4,
    capability: 'plugin.call',
    method: 'probe',
    params: { blob: 'x'.repeat(MAX_MESSAGE_BYTES) },
  });
  await waitFor(() => replies.length === 1, 'oversize response');

  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'protocol/oversize');
  assert.deepEqual(calls, []);
});

test('a method of another plugin answers protocol/unknown-method', async (t) => {
  const { bridge, port, replies, calls } = await settledBridge();
  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 5,
    capability: 'plugin.call',
    method: 'decode',
    params: { path: 'song.flac' },
  });
  await waitFor(() => replies.length === 1, 'unknown-method response');

  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'protocol/unknown-method');
  assert.equal(
    replies[0].error.message,
    'The plugin has no public method named decode.',
  );
  assert.deepEqual(calls, []);
});

test('close drops the listeners, timers, and the port', () => {
  const { bridge, environment, frame, errors } = makeBridge();
  sayHello(environment, frame);

  const init = frame.posted[0];
  const port = init.transfer[0];
  const replies = [];

  port.onmessage = (event) => replies.push(event.data);
  port.start();
  bridge.close();
  port.close();

  assert.equal(environment.listeners.size, 0);
  assert.equal(frame.loadListeners.size, 0);
  assert.equal(environment.timers.size, 0);

  environment.fire(
    { v: 1, kind: 'hello' },
    frame.iframe.contentWindow,
    'plugin://felyrics.media',
  );

  assert.equal(frame.posted.length, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(replies, []);
});

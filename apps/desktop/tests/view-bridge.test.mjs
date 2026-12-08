import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BRIDGE_VERSION,
  HELLO_TIMEOUT_MS,
  MAX_MESSAGE_BYTES,
  READY_TIMEOUT_MS,
  VIEW_CAPABILITIES,
  createViewBridge,
  initEnvelope,
  isHello,
  isOwnPublicMethod,
  isReady,
  parseNavigationRequest,
  parseViewRequest,
  pluginOrigin,
  requestId,
  responseEnvelope,
  unknownMethodError,
} from '../src/renderer/view-bridge.ts';
import { VIEW_CAPABILITIES as ACTIONS_CAPABILITIES } from '../src/renderer/view-actions.ts';

const PLUGIN_ID = 'felyrics.media';
const VIEW_ID = 'felyrics.media/player';
const TOKEN = 'a-token';
const METHODS = ['felyrics.media/probe', 'felyrics.media/video-probe'];

test('each plugin id has one origin and the init names the call capability', () => {
  assert.equal(BRIDGE_VERSION, 1);
  assert.equal(pluginOrigin(PLUGIN_ID), 'plugin://felyrics.media');
  assert.deepEqual(VIEW_CAPABILITIES, [
    'view.open',
    'view.focus',
    'view.close',
  ]);
  assert.deepEqual(initEnvelope(PLUGIN_ID, VIEW_ID, TOKEN), {
    v: 1,
    kind: 'init',
    pluginId: PLUGIN_ID,
    viewId: VIEW_ID,
    token: TOKEN,
    theme: { mode: 'light', tokens: {} },
    capabilities: ['plugin.call', ...ACTIONS_CAPABILITIES],
  });
});

test('the bridge re-exports the one capability list from view-actions', () => {
  assert.equal(VIEW_CAPABILITIES, ACTIONS_CAPABILITIES);
  assert.deepEqual(
    [...ACTIONS_CAPABILITIES],
    ['view.open', 'view.focus', 'view.close'],
  );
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

test('a view request names one capability and one short view id', () => {
  for (const capability of VIEW_CAPABILITIES) {
    assert.deepEqual(
      parseNavigationRequest({
        v: 1,
        kind: 'request',
        id: 3,
        capability,
        params: { view: 'player' },
      }),
      { capability, view: 'player' },
    );
  }

  const base = {
    v: 1,
    kind: 'request',
    id: 3,
    capability: 'view.open',
    params: { view: 'player' },
  };

  assert.equal(parseNavigationRequest({ ...base, params: {} }), null);
  assert.equal(parseNavigationRequest({ ...base, params: { view: '' } }), null);
  assert.equal(parseNavigationRequest({ ...base, params: { view: 4 } }), null);
  assert.equal(
    parseNavigationRequest({ ...base, params: { view: 'player', extra: 1 } }),
    null,
  );
  assert.equal(parseNavigationRequest({ ...base, params: null }), null);
  assert.equal(parseNavigationRequest({ ...base, method: 'probe' }), null);
  assert.equal(
    parseNavigationRequest({ ...base, capability: 'view.other' }),
    null,
  );
  assert.equal(parseNavigationRequest({ ...base, kind: 'event' }), null);
  assert.equal(parseNavigationRequest({ ...base, v: 2 }), null);
  assert.equal(parseNavigationRequest({ ...base, id: 0 }), null);
});

const PLAYER = {
  id: VIEW_ID,
  pluginId: PLUGIN_ID,
  shortId: 'player',
  title: 'Media player',
  entry: 'ui/player.html',
  location: 'stage',
  methods: METHODS,
};

test('a view navigation is resolved by the shell and answered', async (t) => {
  const { bridge, port, replies, navigations } = await settledBridge(() => ({
    ok: true,
    action: 'open',
    view: PLAYER,
    result: { viewId: VIEW_ID },
  }));

  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 6,
    capability: 'view.open',
    params: { view: 'player' },
  });
  await waitFor(() => replies.length === 1, 'view response');

  assert.deepEqual(navigations, [{ capability: 'view.open', view: 'player' }]);
  assert.deepEqual(replies[0], {
    v: 1,
    kind: 'response',
    id: 6,
    ok: true,
    result: { viewId: VIEW_ID },
  });
});

test('a shell rejection keeps the protocol code and its reason', async (t) => {
  const { bridge, port, replies } = await settledBridge(() => ({
    ok: false,
    code: 'protocol/bad-request',
    message: 'The plugin has no visible view named other.',
    data: { reason: 'unknown-view' },
  }));

  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 7,
    capability: 'view.focus',
    params: { view: 'other' },
  });
  await waitFor(() => replies.length === 1, 'view error response');

  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'protocol/bad-request');
  assert.deepEqual(replies[0].error.data, { reason: 'unknown-view' });
});

test('a self close answers before the bridge tears the frame down', async (t) => {
  const { bridge, port, replies } = await settledBridge(() => ({
    ok: true,
    action: 'close',
    view: PLAYER,
    result: {},
  }));

  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 8,
    capability: 'view.close',
    params: { view: 'player' },
  });
  await waitFor(() => replies.length === 1, 'close response');

  assert.deepEqual(replies[0], {
    v: 1,
    kind: 'response',
    id: 8,
    ok: true,
    result: {},
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 9,
    capability: 'view.open',
    params: { view: 'player' },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(replies.length, 1);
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
    load() {
      for (const listener of [...loadListeners]) {
        listener();
      }
    },
  };
}

function makeBridge(
  navigate = () => ({
    ok: false,
    code: 'protocol/bad-request',
    message: 'The request envelope is invalid.',
    data: { reason: 'unknown-view' },
  }),
  call = async () => ({ ok: true, value: { pong: true } }),
) {
  const environment = fakeEnvironment();
  const frame = fakeIframe();
  const errors = [];
  const ready = [];
  const calls = [];
  const navigations = [];
  const bridge = createViewBridge({
    iframe: frame.iframe,
    pluginId: PLUGIN_ID,
    viewId: VIEW_ID,
    methods: () => METHODS,
    call: async (request) => {
      calls.push(request);
      return call(request);
    },
    navigate: (request) => {
      navigations.push(request);
      return navigate(request);
    },
    onReady: () => ready.push(true),
    onError: (message) => errors.push(message),
    environment: environment.environment,
  });

  return { bridge, environment, frame, errors, ready, calls, navigations };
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

async function settledBridge(navigate, call) {
  const setup = makeBridge(navigate, call);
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
    capabilities: ['plugin.call', ...ACTIONS_CAPABILITIES],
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
  const { bridge, environment, errors } = makeBridge();
  t.after(() => bridge.close());

  assert.deepEqual(environment.delays(), [HELLO_TIMEOUT_MS]);

  environment.advance(HELLO_TIMEOUT_MS);

  assert.deepEqual(errors, ['The plugin view did not send hello in time.']);
  assert.equal(environment.listeners.size, 0);
  assert.equal(environment.timers.size, 0);
});

test('a load event does not shorten the hello deadline', (t) => {
  const { bridge, environment, errors, frame } = makeBridge();
  t.after(() => bridge.close());

  frame.iframe.src = 'plugin://felyrics.media/ui/player.html';
  frame.load();

  assert.deepEqual(environment.delays(), [HELLO_TIMEOUT_MS]);

  environment.advance(1_000);

  assert.deepEqual(errors, []);
  assert.equal(environment.timers.size, 1);

  environment.advance(HELLO_TIMEOUT_MS);

  assert.deepEqual(errors, ['The plugin view did not send hello in time.']);
  assert.equal(environment.timers.size, 0);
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
  assert.equal(
    replies[0].error.message,
    'The request is larger than one mebibyte.',
  );
  assert.deepEqual(calls, []);
});

test('an oversized result answers protocol/oversize and the bridge keeps serving', async (t) => {
  let calls = 0;
  const { bridge, port, replies } = await settledBridge(undefined, async () => {
    calls += 1;

    return calls === 1
      ? { ok: true, value: { blob: 'x'.repeat(MAX_MESSAGE_BYTES) } }
      : { ok: true, value: { pong: true } };
  });

  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 12,
    capability: 'plugin.call',
    method: 'probe',
    params: {},
  });
  await waitFor(() => replies.length === 1, 'oversize result response');

  assert.deepEqual(replies[0], {
    v: 1,
    kind: 'response',
    id: 12,
    ok: false,
    error: {
      code: 'protocol/oversize',
      message: 'The result is larger than one mebibyte.',
    },
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 13,
    capability: 'plugin.call',
    method: 'probe',
    params: {},
  });
  await waitFor(
    () => replies.length === 2,
    'later call after an oversize result',
  );

  assert.deepEqual(replies[1], {
    v: 1,
    kind: 'response',
    id: 13,
    ok: true,
    result: { pong: true },
  });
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

test('a navigate throw answers core/internal and the bridge keeps serving', async (t) => {
  const { bridge, port, replies, navigations, errors } = await settledBridge(
    () => {
      throw new Error('navigation exploded');
    },
  );

  t.after(() => {
    bridge.close();
    port.close();
  });

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 10,
    capability: 'view.open',
    params: { view: 'player' },
  });
  await waitFor(() => replies.length === 1, 'internal error response');

  assert.equal(navigations.length, 1);
  assert.deepEqual(replies[0], {
    v: 1,
    kind: 'response',
    id: 10,
    ok: false,
    error: { code: 'core/internal', message: 'navigation exploded' },
  });
  assert.deepEqual(errors, []);

  port.postMessage({
    v: 1,
    kind: 'request',
    id: 11,
    capability: 'plugin.call',
    method: 'probe',
    params: {},
  });
  await waitFor(() => replies.length === 2, 'later view call');
  assert.equal(replies[1].ok, true);
  assert.equal(replies[1].id, 11);
});

test('a duplicate in-flight id is refused while the first call is answered', async (t) => {
  let answerFirst;
  const first = new Promise((resolve) => {
    answerFirst = resolve;
  });
  const { bridge, port, replies, calls } = await settledBridge(
    undefined,
    () => first,
  );

  t.after(() => {
    bridge.close();
    port.close();
  });

  const request = {
    v: 1,
    kind: 'request',
    id: 21,
    capability: 'plugin.call',
    method: 'probe',
    params: {},
  };

  port.postMessage(request);
  await waitFor(() => calls.length === 1, 'first call');

  port.postMessage({ ...request });
  await waitFor(() => replies.length === 1, 'duplicate refusal');

  assert.equal(replies[0].id, 21);
  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'protocol/bad-request');
  assert.equal(calls.length, 1);

  answerFirst({ ok: true, value: { first: true } });
  await waitFor(() => replies.length === 2, 'first call answer');

  assert.deepEqual(replies[1], {
    v: 1,
    kind: 'response',
    id: 21,
    ok: true,
    result: { first: true },
  });
});

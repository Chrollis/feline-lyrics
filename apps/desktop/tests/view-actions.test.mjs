import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveViewAction } from '../src/renderer/view-actions.ts';

const PLUGIN_ID = 'felyrics.media';
const PLAYER_ID = `${PLUGIN_ID}/player`;
const INSPECTOR_ID = `${PLUGIN_ID}/inspector`;

function media(overrides = {}) {
  return {
    id: PLUGIN_ID,
    state: 'ACTIVE',
    methods: [`${PLUGIN_ID}/probe`],
    stageViews: [
      { id: PLAYER_ID, title: 'Media player', entry: 'ui/player.html' },
    ],
    dockViews: [
      {
        id: INSPECTOR_ID,
        title: 'Media inspector',
        entry: 'ui/inspector.html',
        defaultLocation: 'right',
      },
    ],
    ...overrides,
  };
}

function context({
  stageOpen = [],
  activeId = null,
  dockOpen = {},
  failed = [],
} = {}) {
  const docks = {
    left: { open: [], activeId: null },
    right: { open: [], activeId: null },
    bottom: { open: [], activeId: null },
  };

  for (const [location, ids] of Object.entries(dockOpen)) {
    docks[location] = { open: ids, activeId: ids[0] ?? null };
  }

  return { stage: { open: stageOpen, activeId }, docks, failed };
}

test('view.open resolves a closed stage view to its global id', () => {
  const plan = resolveViewAction(media(), context(), {
    capability: 'view.open',
    view: 'player',
  });

  assert.deepEqual(plan, {
    ok: true,
    action: 'open',
    view: {
      id: PLAYER_ID,
      pluginId: PLUGIN_ID,
      shortId: 'player',
      title: 'Media player',
      entry: 'ui/player.html',
      location: 'stage',
      methods: [`${PLUGIN_ID}/probe`],
    },
    result: { viewId: PLAYER_ID },
  });
});

test('view.open finds a dock view and keeps its default location', () => {
  const plan = resolveViewAction(media(), context(), {
    capability: 'view.open',
    view: 'inspector',
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.action, 'open');
  assert.equal(plan.view.location, 'right');
  assert.deepEqual(plan.result, { viewId: INSPECTOR_ID });
});

test('view.focus accepts an open, healthy stage view', () => {
  const plan = resolveViewAction(
    media(),
    context({ stageOpen: [PLAYER_ID], activeId: PLAYER_ID }),
    { capability: 'view.focus', view: 'player' },
  );

  assert.deepEqual(plan, {
    ok: true,
    action: 'focus',
    view: {
      id: PLAYER_ID,
      pluginId: PLUGIN_ID,
      shortId: 'player',
      title: 'Media player',
      entry: 'ui/player.html',
      location: 'stage',
      methods: [`${PLUGIN_ID}/probe`],
    },
    result: {},
  });
});

test('view.focus accepts an open dock view', () => {
  const plan = resolveViewAction(
    media(),
    context({ dockOpen: { right: [INSPECTOR_ID] } }),
    { capability: 'view.focus', view: 'inspector' },
  );

  assert.equal(plan.ok, true);
  assert.equal(plan.action, 'focus');
  assert.equal(plan.view.location, 'right');
});

test('view.focus refuses a closed view with reason not-open', () => {
  const plan = resolveViewAction(media(), context(), {
    capability: 'view.focus',
    view: 'player',
  });

  assert.deepEqual(plan, {
    ok: false,
    code: 'protocol/bad-request',
    message: 'The view player is not open.',
    data: { reason: 'not-open' },
  });
});

test('view.focus refuses an open view that failed', () => {
  const plan = resolveViewAction(
    media(),
    context({
      stageOpen: [PLAYER_ID],
      activeId: PLAYER_ID,
      failed: [PLAYER_ID],
    }),
    { capability: 'view.focus', view: 'player' },
  );

  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'protocol/bad-request');
  assert.deepEqual(plan.data, { reason: 'not-open' });
});

test('view.close is idempotent and returns an empty result', () => {
  const open = resolveViewAction(media(), context({ stageOpen: [PLAYER_ID] }), {
    capability: 'view.close',
    view: 'player',
  });
  const closed = resolveViewAction(media(), context(), {
    capability: 'view.close',
    view: 'player',
  });

  assert.equal(open.ok, true);
  assert.deepEqual(open.result, {});
  assert.deepEqual(closed, {
    ok: true,
    action: 'close',
    view: {
      id: PLAYER_ID,
      pluginId: PLUGIN_ID,
      shortId: 'player',
      title: 'Media player',
      entry: 'ui/player.html',
      location: 'stage',
      methods: [`${PLUGIN_ID}/probe`],
    },
    result: {},
  });
});

test('an unknown or foreign short id answers reason unknown-view', () => {
  for (const view of ['other', 'felyrics.other/player', PLAYER_ID, '']) {
    const plan = resolveViewAction(media(), context(), {
      capability: 'view.open',
      view,
    });

    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'protocol/bad-request');
    assert.deepEqual(plan.data, { reason: 'unknown-view' });
    assert.match(plan.message, /has no visible view named/);
  }
});

test('a plugin that is not ACTIVE answers core/not-ready first', () => {
  for (const state of ['PENDING', 'FAILED', 'DISPOSED']) {
    const plan = resolveViewAction(media({ state }), context(), {
      capability: 'view.open',
      view: 'missing',
    });

    assert.deepEqual(plan, {
      ok: false,
      code: 'core/not-ready',
      message: `The plugin is ${state}, not ACTIVE.`,
      data: { state },
    });
  }
});

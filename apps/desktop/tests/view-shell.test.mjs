import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyListRefresh,
  applyViewAction,
  emptyShellState,
  findShellView,
  markViewFailed,
} from '../src/renderer/view-shell.ts';

const PLUGIN_ID = 'felyrics.media';
const PLAYER = `${PLUGIN_ID}/player`;
const SECOND = `${PLUGIN_ID}/second`;
const INSPECTOR = `${PLUGIN_ID}/inspector`;
const METHODS = [`${PLUGIN_ID}/probe`];

function plugin(overrides = {}) {
  return {
    id: PLUGIN_ID,
    state: 'ACTIVE',
    methods: METHODS,
    stageViews: [
      { id: PLAYER, title: 'Player', entry: 'ui/player.html' },
      { id: SECOND, title: 'Second', entry: 'ui/second.html' },
    ],
    dockViews: [
      {
        id: INSPECTOR,
        title: 'Inspector',
        entry: 'ui/inspector.html',
        defaultLocation: 'right',
      },
    ],
    ...overrides,
  };
}

function listed(row = plugin()) {
  return applyListRefresh(emptyShellState(), [row]);
}

test('a collected list opens the first stage view', () => {
  const state = listed();

  assert.deepEqual(state.stage, { open: [PLAYER], activeId: PLAYER });
  assert.deepEqual(state.failedViews, []);
  assert.deepEqual(state.reloads, {});
});

test('opening then focusing a view sees it open', () => {
  let state = listed();

  const opened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'second',
  });

  assert.equal(opened.plan.ok, true);
  assert.equal(opened.plan.action, 'open');
  assert.deepEqual(opened.plan.result, { viewId: SECOND });
  state = opened.state;
  assert.deepEqual(state.stage.open, [PLAYER, SECOND]);
  assert.equal(state.stage.activeId, SECOND);

  const focused = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.focus',
    view: 'second',
  });

  assert.equal(focused.plan.ok, true);
  assert.equal(focused.plan.action, 'focus');
  assert.deepEqual(focused.plan.result, {});
  assert.equal(focused.state.stage.activeId, SECOND);
});

test('focusing a closed view is refused and keeps a valid active tab', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'second',
  }).state;
  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'second',
  }).state;
  assert.deepEqual(state.stage.open, [PLAYER]);
  assert.equal(state.stage.activeId, PLAYER);

  const focused = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.focus',
    view: 'second',
  });

  assert.equal(focused.plan.ok, false);
  assert.equal(focused.plan.code, 'protocol/bad-request');
  assert.deepEqual(focused.plan.data, { reason: 'not-open' });
  assert.equal(focused.state, state);
  assert.equal(focused.state.stage.activeId, PLAYER);
  assert.ok(focused.state.stage.open.includes(focused.state.stage.activeId));
});

test('a failed view remounts once when it is opened again', () => {
  let state = listed();

  state = markViewFailed(state, PLAYER);
  assert.deepEqual(state.failedViews, [PLAYER]);

  const opened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'player',
  });

  assert.equal(opened.plan.ok, true);
  assert.deepEqual(opened.state.failedViews, []);
  assert.equal(opened.state.reloads[PLAYER], 1);
  assert.equal(opened.state.stage.activeId, PLAYER);

  const again = applyViewAction(opened.state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'player',
  });

  assert.equal(again.plan.ok, true);
  assert.equal(again.state.reloads[PLAYER], 1);
});

test('focusing a healthy view succeeds without changing the tabs', () => {
  const state = listed();

  const focused = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.focus',
    view: 'player',
  });

  assert.equal(focused.plan.ok, true);
  assert.deepEqual(focused.plan.result, {});
  assert.deepEqual(focused.state, state);
});

test('closing an already closed view is idempotent', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'player',
  }).state;
  assert.deepEqual(state.stage, { open: [], activeId: null });

  const again = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'player',
  });

  assert.equal(again.plan.ok, true);
  assert.equal(again.plan.action, 'close');
  assert.deepEqual(again.plan.result, {});
  assert.deepEqual(again.state, state);
});

test('a closed view reopens in the stage', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'player',
  }).state;

  const opened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'player',
  });

  assert.equal(opened.plan.ok, true);
  assert.deepEqual(opened.state.stage, { open: [PLAYER], activeId: PLAYER });
});

test('dock views open, focus and close in their own dock', () => {
  let state = listed();

  const opened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  });

  assert.equal(opened.plan.ok, true);
  assert.deepEqual(opened.state.docks.right, {
    open: [INSPECTOR],
    activeId: INSPECTOR,
  });
  assert.deepEqual(opened.state.stage, state.stage);

  state = opened.state;
  state = markViewFailed(state, INSPECTOR);

  const refused = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.focus',
    view: 'inspector',
  });

  assert.equal(refused.plan.ok, false);
  assert.deepEqual(refused.plan.data, { reason: 'not-open' });

  const reopened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  });

  assert.equal(reopened.plan.ok, true);
  assert.deepEqual(reopened.state.failedViews, []);
  assert.deepEqual(reopened.state.docks.right.open, [INSPECTOR]);

  const closed = applyViewAction(reopened.state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'inspector',
  });

  assert.equal(closed.plan.ok, true);
  assert.deepEqual(closed.state.docks.right, { open: [], activeId: null });
});

test('a plugin that is not ACTIVE refuses view actions first', () => {
  const state = listed(plugin({ state: 'LOADING' }));

  assert.deepEqual(state.stage, { open: [], activeId: null });

  for (const capability of ['view.open', 'view.focus', 'view.close']) {
    const result = applyViewAction(state, PLUGIN_ID, {
      capability,
      view: 'player',
    });

    assert.equal(result.plan.ok, false);
    assert.equal(result.plan.code, 'core/not-ready');
    assert.deepEqual(result.plan.data, { state: 'LOADING' });
    assert.equal(result.state, state);
  }
});

test('the UI can find the plugin that owns a global view id', () => {
  const state = listed();

  assert.deepEqual(findShellView(state, PLAYER), {
    pluginId: PLUGIN_ID,
    shortId: 'player',
  });
  assert.deepEqual(findShellView(state, INSPECTOR), {
    pluginId: PLUGIN_ID,
    shortId: 'inspector',
  });
  assert.equal(findShellView(state, 'other.plugin/player'), null);
});

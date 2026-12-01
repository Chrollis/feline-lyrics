import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  activateShellView,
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
const TOOLS = `${PLUGIN_ID}/tools`;
const METHODS = [`${PLUGIN_ID}/probe`];
const PLAYER_VIEW = { id: PLAYER, title: 'Player', entry: 'ui/player.html' };
const SECOND_VIEW = { id: SECOND, title: 'Second', entry: 'ui/second.html' };
const INSPECTOR_VIEW = {
  id: INSPECTOR,
  title: 'Inspector',
  entry: 'ui/inspector.html',
  defaultLocation: 'right',
};
const TOOLS_VIEW = {
  id: TOOLS,
  title: 'Tools',
  entry: 'ui/tools.html',
  defaultLocation: 'right',
};

function plugin(overrides = {}) {
  return {
    id: PLUGIN_ID,
    state: 'ACTIVE',
    methods: METHODS,
    stageViews: [PLAYER_VIEW, SECOND_VIEW],
    dockViews: [INSPECTOR_VIEW, TOOLS_VIEW],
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

test('a failed stage tab activates again without clearing its failure', () => {
  let state = listed();

  state = markViewFailed(state, PLAYER);
  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'second',
  }).state;

  assert.equal(state.stage.activeId, SECOND);

  const activated = activateShellView(state, PLAYER);

  assert.equal(activated.stage.activeId, PLAYER);
  assert.deepEqual(activated.failedViews, [PLAYER]);
  assert.deepEqual(activated.reloads, {});
});

test('a failed dock tab activates again without clearing its failure', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  }).state;
  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'tools',
  }).state;
  state = markViewFailed(state, INSPECTOR);

  assert.equal(state.docks.right.activeId, TOOLS);

  const activated = activateShellView(state, INSPECTOR);

  assert.equal(activated.docks.right.activeId, INSPECTOR);
  assert.deepEqual(activated.failedViews, [INSPECTOR]);
  assert.deepEqual(activated.reloads, {});
});

test('activation is a no-op for unknown, closed or already active views', () => {
  const state = listed();

  assert.equal(activateShellView(state, 'other.plugin/player'), state);
  assert.equal(activateShellView(state, SECOND), state);
  assert.equal(activateShellView(state, PLAYER), state);
});

test('closing a failed view clears its failure', () => {
  let state = listed();

  state = markViewFailed(state, PLAYER);

  const closed = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'player',
  });

  assert.equal(closed.plan.ok, true);
  assert.deepEqual(closed.state.failedViews, []);
  assert.deepEqual(closed.state.stage.open, []);
});

test('closing a failed dock view clears its failure', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  }).state;
  state = markViewFailed(state, INSPECTOR);

  const closed = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'inspector',
  });

  assert.equal(closed.plan.ok, true);
  assert.deepEqual(closed.state.failedViews, []);
  assert.deepEqual(closed.state.docks.right, { open: [], activeId: null });
});

test('a healthy dock tab focuses without remounting', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  }).state;
  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'tools',
  }).state;

  const focused = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.focus',
    view: 'inspector',
  });

  assert.equal(focused.plan.ok, true);
  assert.deepEqual(focused.plan.result, {});
  assert.equal(focused.state.docks.right.activeId, INSPECTOR);
  assert.deepEqual(focused.state.failedViews, []);
  assert.deepEqual(focused.state.reloads, {});
});

test('closing the active dock tab shows its neighbour', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  }).state;
  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'tools',
  }).state;

  const closed = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.close',
    view: 'tools',
  });

  assert.equal(closed.plan.ok, true);
  assert.deepEqual(closed.state.docks.right, {
    open: [INSPECTOR],
    activeId: INSPECTOR,
  });
});

test('reopening a failed dock view remounts it once', () => {
  let state = listed();

  state = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  }).state;
  state = markViewFailed(state, INSPECTOR);

  const reopened = applyViewAction(state, PLUGIN_ID, {
    capability: 'view.open',
    view: 'inspector',
  });

  assert.equal(reopened.plan.ok, true);
  assert.deepEqual(reopened.state.failedViews, []);
  assert.equal(reopened.state.reloads[INSPECTOR], 1);
  assert.equal(reopened.state.docks.right.activeId, INSPECTOR);
});

test('a list refresh drops failures for views it no longer offers', () => {
  let state = listed();

  state = markViewFailed(state, PLAYER);
  state = markViewFailed(state, INSPECTOR);

  const refreshed = applyListRefresh(state, [
    plugin({ stageViews: [SECOND_VIEW], dockViews: [] }),
  ]);

  assert.deepEqual(refreshed.failedViews, []);
  assert.deepEqual(refreshed.reloads, {});
  assert.deepEqual(refreshed.stage, { open: [SECOND], activeId: SECOND });
  assert.deepEqual(refreshed.docks.right, { open: [], activeId: null });
});

// Merged from the view-shell, view-navigation, stage, dock and view-actions
// tests during the cleanup/trim trim: one file for the shell's pure surface.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDockView, emptyDockStates, reconcileDockStates } from '../../../src/renderer/workspace/dock.ts';
import { nextActive } from '../../../src/renderer/workspace/stage.ts';
import { resolveViewAction } from '../../../src/renderer/view/view-actions.ts';
import {
  activateShellView,
  applyListRefresh,
  applyViewAction,
  emptyShellState,
  findShellView,
  shellNavigation,
} from '../../../src/renderer/view/view-shell.ts';

const PLUGIN_ID = 'felyrics.media';
const PLAYER = `${PLUGIN_ID}/player`;
const SECOND = `${PLUGIN_ID}/second`;
const INSPECTOR = `${PLUGIN_ID}/inspector`;
const TOOLS = `${PLUGIN_ID}/tools`;
const METHODS = [`${PLUGIN_ID}/probe`];
const PLAYER_VIEW = {
  id: PLAYER,
  title: 'Player',
  entry: 'ui/player.html',
  defaultLocation: 'left',
};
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

function navigate(state, request) {
  return shellNavigation.navigate(state, PLUGIN_ID, request);
}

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

test('a failed stage tab activates the placeholder instead of view.focus', () => {
  let state = listed();

  state = navigate(state, { capability: 'view.open', view: 'second' }).state;
  state = shellNavigation.fail(state, PLAYER);
  assert.deepEqual(state.failedViews, [PLAYER]);

  const activated = shellNavigation.activate(state, PLAYER);

  assert.equal(activated.stage.activeId, PLAYER);
  assert.deepEqual(activated.stage.open, [PLAYER, SECOND]);
  assert.deepEqual(activated.failedViews, [PLAYER]);
  assert.deepEqual(activated.reloads, {});

  // The protocol path still refuses a failed view; activation must not use it.
  const focused = navigate(state, { capability: 'view.focus', view: 'player' });
  assert.equal(focused.plan.ok, false);
  assert.deepEqual(focused.plan.data, { reason: 'not-open' });
  assert.equal(focused.state, state);
});

test('a failed dock tab activates the placeholder', () => {
  let state = listed();

  state = navigate(state, { capability: 'view.open', view: 'inspector' }).state;
  state = navigate(state, { capability: 'view.open', view: 'tools' }).state;
  assert.equal(state.docks.right.activeId, TOOLS);

  state = shellNavigation.fail(state, INSPECTOR);
  const activated = shellNavigation.activate(state, INSPECTOR);

  assert.equal(activated.docks.right.activeId, INSPECTOR);
  assert.deepEqual(activated.docks.right.open, [INSPECTOR, TOOLS]);
  assert.deepEqual(activated.failedViews, [INSPECTOR]);
  assert.deepEqual(activated.reloads, {});
});

test('activation is a no-op for unknown, closed or already active views', () => {
  const state = listed();

  assert.equal(activateShellView(state, 'other.plugin/player'), state);
  assert.equal(activateShellView(state, SECOND), state);
  assert.equal(activateShellView(state, PLAYER), state);
});

test('a failure is recorded and reopening remounts with the next reload key', () => {
  let state = listed();
  assert.equal(shellNavigation.reloadKey(state.reloads, PLAYER), `${PLAYER}:0`);

  state = shellNavigation.fail(state, PLAYER);
  state = shellNavigation.fail(state, PLAYER);
  assert.deepEqual(state.failedViews, [PLAYER]);

  const reopened = shellNavigation.run(state, PLAYER, 'view.open');

  assert.equal(reopened.notice, '');
  assert.deepEqual(reopened.state.failedViews, []);
  assert.equal(reopened.state.reloads[PLAYER], 1);
  assert.equal(
    shellNavigation.reloadKey(reopened.state.reloads, PLAYER),
    `${PLAYER}:1`,
  );
});

test('closing a failed view clears the failure without another remount', () => {
  let state = listed();
  state = shellNavigation.fail(state, PLAYER);
  assert.equal(shellNavigation.reloadKey(state.reloads, PLAYER), `${PLAYER}:0`);

  const closed = shellNavigation.run(state, PLAYER, 'view.close');

  assert.equal(closed.notice, '');
  assert.deepEqual(closed.state.failedViews, []);
  assert.deepEqual(closed.state.reloads, {});
  assert.deepEqual(closed.state.stage, { open: [], activeId: null });
});

test('a list refresh clears an unavailable failed view without remounting it', () => {
  let state = listed();

  state = navigate(state, { capability: 'view.open', view: 'inspector' }).state;
  state = shellNavigation.fail(state, INSPECTOR);
  assert.deepEqual(state.docks.right.open, [INSPECTOR]);
  assert.deepEqual(state.failedViews, [INSPECTOR]);

  const refreshed = shellNavigation.refresh(state, {
    ok: true,
    value: [plugin({ dockViews: [] })],
  });

  assert.equal(refreshed.notice, '');
  assert.deepEqual(refreshed.state.failedViews, []);
  assert.deepEqual(refreshed.state.reloads, {});
  assert.deepEqual(refreshed.state.docks.right.open, []);
});

test('a failed list answer keeps the state and shows its code and message', () => {
  const state = listed();

  const failed = shellNavigation.refresh(state, {
    ok: false,
    code: 'core/internal',
    message: 'Could not list plugins.',
  });

  assert.equal(failed.state, state);
  assert.equal(failed.notice, 'core/internal: Could not list plugins.');
});

test('a view the last list no longer offers only sets the notice', () => {
  const state = listed();

  const missing = shellNavigation.run(
    state,
    `${PLUGIN_ID}/missing`,
    'view.open',
  );

  assert.equal(missing.state, state);
  assert.equal(missing.notice, 'The view is no longer available.');
});

test('a rejected action returns its code and message as the notice', () => {
  const state = listed(plugin({ state: 'FAILED' }));

  const rejected = shellNavigation.run(state, PLAYER, 'view.open');

  assert.equal(rejected.state, state);
  assert.equal(
    rejected.notice,
    'core/not-ready: The plugin is FAILED, not ACTIVE.',
  );
});

test('an unknown or foreign short id answers reason unknown-view', () => {
  const context = {
    stage: { open: [], activeId: null },
    docks: {
      left: { open: [], activeId: null },
      right: { open: [], activeId: null },
      bottom: { open: [], activeId: null },
    },
    failed: [],
  };

  for (const view of ['other', 'felyrics.other/player', PLAYER, '']) {
    const plan = resolveViewAction(plugin(), context, {
      capability: 'view.open',
      view,
    });

    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'protocol/bad-request');
    assert.deepEqual(plan.data, { reason: 'unknown-view' });
    assert.match(plan.message, /has no visible view named/);
  }
});

test('nextActive picks the tab that took the slot or the first tab', () => {
  const open = [PLAYER, SECOND, INSPECTOR];

  assert.equal(nextActive(open, SECOND), INSPECTOR);
  assert.equal(nextActive(open, `${PLUGIN_ID}/unknown`), PLAYER);
});

test('reconcileDockStates repairs a stale active id and drops stale tabs', () => {
  const states = {
    left: {
      open: [`${PLUGIN_ID}/gone`, PLAYER],
      activeId: PLAYER,
    },
    right: {
      open: [INSPECTOR],
      activeId: `${PLUGIN_ID}/stale`,
    },
    bottom: { open: [], activeId: null },
  };
  const available = [
    { ...INSPECTOR_VIEW, pluginId: PLUGIN_ID, methods: METHODS },
    { ...TOOLS_VIEW, pluginId: PLUGIN_ID, methods: METHODS },
    { ...PLAYER_VIEW, pluginId: PLUGIN_ID, methods: METHODS },
  ];

  assert.deepEqual(reconcileDockStates(states, available), {
    left: { open: [PLAYER], activeId: PLAYER },
    right: { open: [INSPECTOR], activeId: INSPECTOR },
    bottom: { open: [], activeId: null },
  });
});

test('closeDockView ignores an unknown id', () => {
  const states = {
    ...emptyDockStates(),
    left: {
      open: [PLAYER, SECOND],
      activeId: PLAYER,
    },
  };

  assert.equal(closeDockView(states, 'left', `${PLUGIN_ID}/unknown`), states);
});

/**
 * The App-level view-navigation wiring, driven through the same pure surface
 * App.tsx calls: `shellNavigation` in src/renderer/view-shell.ts.
 *
 * App.tsx keeps only the ref/state write; the decisions (which view a click
 * names, when a failure is recorded, when a reload bumps, which notice the UI
 * shows) live here so node --test can pin them without React or a DOM.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyListRefresh,
  emptyShellState,
  shellNavigation,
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

function navigate(state, request) {
  return shellNavigation.navigate(state, PLUGIN_ID, request);
}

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

test('bridge navigation routes stage and dock open, focus, and close', () => {
  let state = listed();

  const stageOpen = navigate(state, {
    capability: 'view.open',
    view: 'second',
  });
  assert.equal(stageOpen.plan.action, 'open');
  assert.deepEqual(stageOpen.plan.result, { viewId: SECOND });
  assert.deepEqual(stageOpen.state.stage, {
    open: [PLAYER, SECOND],
    activeId: SECOND,
  });

  const stageFocus = navigate(stageOpen.state, {
    capability: 'view.focus',
    view: 'player',
  });
  assert.equal(stageFocus.plan.action, 'focus');
  assert.equal(stageFocus.state.stage.activeId, PLAYER);

  const stageClose = navigate(stageFocus.state, {
    capability: 'view.close',
    view: 'player',
  });
  assert.equal(stageClose.plan.action, 'close');
  assert.deepEqual(stageClose.state.stage, {
    open: [SECOND],
    activeId: SECOND,
  });

  const dockOpen = navigate(stageClose.state, {
    capability: 'view.open',
    view: 'inspector',
  });
  assert.equal(dockOpen.plan.action, 'open');
  assert.deepEqual(dockOpen.state.docks.right, {
    open: [INSPECTOR],
    activeId: INSPECTOR,
  });

  const dockFocus = navigate(dockOpen.state, {
    capability: 'view.focus',
    view: 'inspector',
  });
  assert.equal(dockFocus.plan.action, 'focus');
  assert.equal(dockFocus.state.docks.right.activeId, INSPECTOR);

  const dockClose = navigate(dockFocus.state, {
    capability: 'view.close',
    view: 'inspector',
  });
  assert.equal(dockClose.plan.action, 'close');
  assert.deepEqual(dockClose.state.docks.right, {
    open: [],
    activeId: null,
  });

  state = dockClose.state;
  assert.deepEqual(state.failedViews, []);
});

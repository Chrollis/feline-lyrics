import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  activateView,
  availableStageViews,
  closeView,
  nextActive,
  openView,
  reconcileOpenViews,
} from '../src/renderer/stage.ts';

const PLAYER = {
  id: 'felyrics.media/player',
  title: 'Media player',
  entry: 'ui/player.html',
};

function plugin(id, state, stageViews = [], methods = []) {
  return { id, state, methods, stageViews };
}

test('availableStageViews keeps only ACTIVE plugins and names their plugin', () => {
  const available = availableStageViews([
    plugin('felyrics.media', 'ACTIVE', [PLAYER], ['felyrics.media/probe']),
    plugin('someone.broken', 'FAILED', [
      { id: 'someone.broken/pane', title: 'Pane', entry: 'ui/pane.html' },
    ]),
    plugin('someone.pending', 'PENDING'),
  ]);

  assert.deepEqual(available, [
    {
      ...PLAYER,
      pluginId: 'felyrics.media',
      methods: ['felyrics.media/probe'],
    },
  ]);
});

test('availableStageViews is empty when nothing is active', () => {
  assert.deepEqual(
    availableStageViews([plugin('felyrics.media', 'LOADING', [PLAYER])]),
    [],
  );
  assert.deepEqual(availableStageViews([]), []);
});

test('reconcileOpenViews drops tabs that are no longer available', () => {
  const available = [{ ...PLAYER, pluginId: 'felyrics.media', methods: [] }];

  assert.deepEqual(
    reconcileOpenViews(
      ['someone.other/pane', 'felyrics.media/player'],
      available,
    ),
    ['felyrics.media/player'],
  );
});

test('reconcileOpenViews opens the first available view when the bar is empty', () => {
  const first = { ...PLAYER, pluginId: 'felyrics.media', methods: [] };
  const second = {
    id: 'someone.other/pane',
    pluginId: 'someone.other',
    title: 'Pane',
    entry: 'ui/pane.html',
    methods: [],
  };

  assert.deepEqual(reconcileOpenViews([], [first, second]), [first.id]);
  assert.deepEqual(reconcileOpenViews([], []), []);
});

test('reconcileOpenViews keeps the existing order', () => {
  const first = { ...PLAYER, pluginId: 'felyrics.media', methods: [] };
  const second = {
    id: 'someone.other/pane',
    pluginId: 'someone.other',
    title: 'Pane',
    entry: 'ui/pane.html',
    methods: [],
  };

  assert.deepEqual(reconcileOpenViews([second.id, first.id], [first, second]), [
    second.id,
    first.id,
  ]);
});

test('openView appends a tab once', () => {
  assert.deepEqual(openView([], 'a.one/x'), ['a.one/x']);
  assert.deepEqual(openView(['a.one/x'], 'a.one/x'), ['a.one/x']);
  assert.deepEqual(openView(['a.one/x'], 'b.two/y'), ['a.one/x', 'b.two/y']);
});

test('closeView removes exactly the named tab', () => {
  assert.deepEqual(closeView(['a.one/x', 'b.two/y'], 'a.one/x'), ['b.two/y']);
  assert.deepEqual(closeView(['a.one/x'], 'b.two/y'), ['a.one/x']);
  assert.deepEqual(closeView([], 'a.one/x'), []);
});

test('activateView lands on an open tab or the first one', () => {
  assert.equal(activateView(['a.one/x', 'b.two/y'], 'b.two/y'), 'b.two/y');
  assert.equal(activateView(['a.one/x', 'b.two/y'], 'c.three/z'), 'a.one/x');
  assert.equal(activateView(['a.one/x'], null), 'a.one/x');
  assert.equal(activateView([], 'a.one/x'), null);
});

test('nextActive shows the tab that took the closed slot', () => {
  const open = ['a.one/x', 'b.two/y', 'c.three/z'];

  assert.equal(nextActive(open, 'b.two/y'), 'c.three/z');
  assert.equal(nextActive(open, 'c.three/z'), 'b.two/y');
  assert.equal(nextActive(['a.one/x'], 'a.one/x'), null);
  assert.equal(nextActive(open, 'd.four/w'), 'a.one/x');
});

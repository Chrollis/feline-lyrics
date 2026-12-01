import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  availableDockViews,
  closeDockView,
  emptyDockStates,
  openDockView,
  reconcileDockStates,
  showDockView,
  viewsByLocation,
} from '../src/renderer/dock.ts';

const CONSOLE = {
  id: 'fixtures.echo/console',
  title: 'Echo console',
  entry: 'ui/console.html',
  defaultLocation: 'bottom',
};
const FILES = {
  id: 'felyrics.files/tree',
  title: 'Files',
  entry: 'ui/tree.html',
  defaultLocation: 'left',
};
const INSPECTOR = {
  id: 'felyrics.inspect/details',
  title: 'Inspector',
  entry: 'ui/details.html',
  defaultLocation: 'right',
};

function plugin(id, state, dockViews = [], methods = []) {
  return { id, state, methods, dockViews };
}

function dock(pluginId, view) {
  return { ...view, pluginId, methods: [] };
}

test('availableDockViews keeps only ACTIVE plugins and names their plugin', () => {
  const available = availableDockViews([
    plugin(
      'fixtures.echo',
      'ACTIVE',
      [CONSOLE],
      ['fixtures.echo/echo', 'fixtures.echo/ping'],
    ),
    plugin('felyrics.files', 'LOADING', [FILES]),
    plugin('felyrics.inspect', 'FAILED', [INSPECTOR]),
  ]);

  assert.deepEqual(available, [
    {
      ...CONSOLE,
      pluginId: 'fixtures.echo',
      methods: ['fixtures.echo/echo', 'fixtures.echo/ping'],
    },
  ]);
});

test('availableDockViews is empty when nothing is active', () => {
  assert.deepEqual(
    availableDockViews([plugin('felyrics.files', 'PENDING', [FILES])]),
    [],
  );
  assert.deepEqual(availableDockViews([]), []);
});

test('viewsByLocation groups views by their static default location', () => {
  const views = [
    dock('fixtures.echo', CONSOLE),
    dock('felyrics.files', FILES),
    dock('felyrics.inspect', INSPECTOR),
  ];

  assert.deepEqual(viewsByLocation(views), {
    left: [views[1]],
    right: [views[2]],
    bottom: [views[0]],
  });
});

test('emptyDockStates has three empty docks', () => {
  assert.deepEqual(emptyDockStates(), {
    left: { open: [], activeId: null },
    right: { open: [], activeId: null },
    bottom: { open: [], activeId: null },
  });
});

test('reconcileDockStates drops stale tabs and repairs each active tab', () => {
  const states = {
    left: {
      open: ['felyrics.files/tree', 'someone.other/outline'],
      activeId: 'felyrics.files/tree',
    },
    right: {
      open: ['felyrics.inspect/details'],
      activeId: 'someone.other/stale',
    },
    bottom: { open: ['someone.other/gone'], activeId: null },
  };
  const available = [
    dock('felyrics.files', FILES),
    dock('felyrics.inspect', INSPECTOR),
    dock('fixtures.echo', CONSOLE),
  ];

  assert.deepEqual(reconcileDockStates(states, available), {
    left: { open: ['felyrics.files/tree'], activeId: 'felyrics.files/tree' },
    right: {
      open: ['felyrics.inspect/details'],
      activeId: 'felyrics.inspect/details',
    },
    bottom: { open: [], activeId: null },
  });
});

test('reconcileDockStates leaves an empty dock empty', () => {
  const states = emptyDockStates();

  assert.deepEqual(reconcileDockStates(states, []), states);
});

test('openDockView appends in its own dock and activates the new tab', () => {
  const files = dock('felyrics.files', FILES);
  const consoleView = dock('fixtures.echo', CONSOLE);

  const withFiles = openDockView(emptyDockStates(), files);

  assert.deepEqual(withFiles.left, {
    open: ['felyrics.files/tree'],
    activeId: 'felyrics.files/tree',
  });
  assert.deepEqual(withFiles.bottom, { open: [], activeId: null });

  const both = openDockView(withFiles, consoleView);

  assert.deepEqual(both.left, withFiles.left);
  assert.deepEqual(both.bottom, {
    open: ['fixtures.echo/console'],
    activeId: 'fixtures.echo/console',
  });
  assert.deepEqual(openDockView(both, files).left.open, [
    'felyrics.files/tree',
  ]);
});

test('closeDockView shows the tab that took the closed slot', () => {
  const first = dock('felyrics.files', FILES);
  const second = dock('felyrics.inspect', {
    ...INSPECTOR,
    id: 'felyrics.inspect/outline',
    defaultLocation: 'right',
  });
  const opened = openDockView(openDockView(emptyDockStates(), first), second);

  assert.deepEqual(closeDockView(opened, 'left', first.id).left, {
    open: [],
    activeId: null,
  });
  assert.deepEqual(closeDockView(opened, 'right', second.id).right, {
    open: [],
    activeId: null,
  });

  const twoLeft = {
    ...emptyDockStates(),
    left: {
      open: ['a.one/one', 'b.two/two'],
      activeId: 'a.one/one',
    },
  };

  assert.deepEqual(closeDockView(twoLeft, 'left', 'a.one/one').left, {
    open: ['b.two/two'],
    activeId: 'b.two/two',
  });
  assert.deepEqual(closeDockView(twoLeft, 'left', 'b.two/two').left, {
    open: ['a.one/one'],
    activeId: 'a.one/one',
  });
});

test('closeDockView keeps an inactive active tab and ignores unknown ids', () => {
  const states = {
    ...emptyDockStates(),
    left: {
      open: ['a.one/one', 'b.two/two'],
      activeId: 'a.one/one',
    },
  };

  assert.deepEqual(closeDockView(states, 'left', 'b.two/two').left, {
    open: ['a.one/one'],
    activeId: 'a.one/one',
  });
  assert.equal(closeDockView(states, 'left', 'c.three/three'), states);
});

test('showDockView activates only a tab that is open', () => {
  const states = {
    ...emptyDockStates(),
    left: {
      open: ['a.one/one', 'b.two/two'],
      activeId: 'a.one/one',
    },
  };

  assert.deepEqual(showDockView(states, 'left', 'b.two/two').left, {
    open: ['a.one/one', 'b.two/two'],
    activeId: 'b.two/two',
  });
  assert.equal(showDockView(states, 'left', 'c.three/three'), states);
});

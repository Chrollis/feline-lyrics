import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergePluginList } from '../src/main/plugin-list.ts';

const media = {
  id: 'felyrics.media',
  state: 'ACTIVE',
  methods: ['felyrics.media/probe'],
  stageViews: [
    { id: 'player', title: 'Media player', entry: 'ui/player.html' },
  ],
  dockViews: [
    {
      id: 'inspector',
      title: 'Media inspector',
      entry: 'ui/inspector.html',
      defaultLocation: 'right',
    },
  ],
};

test('a failure with a free id is listed under that id', () => {
  const list = mergePluginList([media], [
    {
      directory: 'C:/plugins/someone.broken',
      root: 'user',
      code: 'core/manifest-invalid',
      message: 'the manifest has 1 problem(s)',
    },
  ]);

  assert.deepEqual(
    list.map((plugin) => [plugin.id, plugin.state]),
    [
      ['felyrics.media', 'ACTIVE'],
      ['someone.broken', 'FAILED'],
    ],
  );
  assert.equal(list[1].message, 'core/manifest-invalid: the manifest has 1 problem(s)');
});

test('a user copy of a builtin id stays visible under a rooted id', () => {
  const list = mergePluginList([media], [
    {
      directory: 'C:/user/plugins/felyrics.media',
      root: 'user',
      code: 'core/duplicate-id',
      message: 'felyrics.media is already loaded from C:/builtin/felyrics.media',
    },
  ]);

  assert.deepEqual(
    list.map((plugin) => [plugin.id, plugin.state]),
    [
      ['felyrics.media', 'ACTIVE'],
      ['user:felyrics.media', 'FAILED'],
    ],
  );
  assert.equal(list[1].methods.length, 0);
});

test('two failures with the same directory name both survive', () => {
  const list = mergePluginList([], [
    {
      directory: 'C:/a/same.name',
      root: 'builtin',
      code: 'core/manifest-invalid',
      message: 'broken',
    },
    {
      directory: 'C:/b/same.name',
      root: 'user',
      code: 'core/duplicate-id',
      message: 'already loaded',
    },
  ]);

  assert.deepEqual(
    list.map((plugin) => plugin.id),
    ['same.name', 'user:same.name'],
  );
});

test('no failures means the hosts with global view ids', () => {
  const list = mergePluginList([media], []);

  assert.deepEqual(list, [
    {
      ...media,
      builtin: false,
      uninstallable: false,
      stageViews: [
        {
          id: 'felyrics.media/player',
          title: 'Media player',
          entry: 'ui/player.html',
        },
      ],
      dockViews: [
        {
          id: 'felyrics.media/inspector',
          title: 'Media inspector',
          entry: 'ui/inspector.html',
          defaultLocation: 'right',
        },
      ],
    },
  ]);
  assert.deepEqual(media.stageViews, [
    { id: 'player', title: 'Media player', entry: 'ui/player.html' },
  ]);
  assert.deepEqual(media.dockViews, [
    {
      id: 'inspector',
      title: 'Media inspector',
      entry: 'ui/inspector.html',
      defaultLocation: 'right',
    },
  ]);
});

test('a failure row declares no views', () => {
  const list = mergePluginList([], [
    {
      directory: 'C:/plugins/someone.broken',
      root: 'user',
      code: 'core/manifest-invalid',
      message: 'broken',
    },
  ]);

  assert.deepEqual(list[0].stageViews, []);
  assert.deepEqual(list[0].dockViews, []);
});

const builtin = {
  id: 'builtin.one',
  state: 'ACTIVE',
  methods: [],
  stageViews: [],
  dockViews: [],
};

test('only a discovered user plugin is uninstallable', () => {
  const list = mergePluginList([media, builtin], [], {
    user: new Set(['felyrics.media']),
    builtin: new Set(['builtin.one']),
  });

  assert.deepEqual(
    list.map((plugin) => [plugin.id, plugin.builtin, plugin.uninstallable]),
    [
      ['felyrics.media', false, true],
      ['builtin.one', true, false],
    ],
  );
});

test('a builtin id that is also discovered stays uninstallable: false', () => {
  const list = mergePluginList([builtin], [], {
    user: new Set(['builtin.one']),
    builtin: new Set(['builtin.one']),
  });

  assert.equal(list[0].uninstallable, false);
});

test('a discovery failure is never uninstallable', () => {
  const list = mergePluginList(
    [],
    [
      {
        directory: 'C:/plugins/someone.broken',
        root: 'user',
        code: 'core/manifest-invalid',
        message: 'broken',
      },
    ],
    { user: new Set(['someone.broken']) },
  );

  assert.equal(list[0].builtin, false);
  assert.equal(list[0].uninstallable, false);
  assert.equal(list[0].directory, 'C:/plugins/someone.broken');
});

test('a builtin discovery failure keeps its builtin provenance', () => {
  const list = mergePluginList(
    [],
    [
      {
        directory: 'C:/app/resources/plugins/broken.builtin',
        root: 'builtin',
        code: 'core/manifest-invalid',
        message: 'broken',
      },
    ],
    { user: new Set(['broken.builtin']) },
  );

  assert.equal(list[0].builtin, true);
  assert.equal(list[0].uninstallable, false);
  assert.equal(list[0].directory, 'C:/app/resources/plugins/broken.builtin');
});

const PLUGIN_STATES = [
  'PENDING',
  'LOADING',
  'ACTIVE',
  'FAILED',
  'UNLOADING',
  'DISPOSED',
];

const LIVE_ROW_KEYS = [
  'builtin',
  'dockViews',
  'id',
  'methods',
  'stageViews',
  'state',
  'uninstallable',
];

const FAILED_ROW_KEYS = [
  'builtin',
  'directory',
  'dockViews',
  'id',
  'message',
  'methods',
  'stageViews',
  'state',
  'uninstallable',
];

test('every row carries the preload contract fields and a lifecycle state', () => {
  const list = mergePluginList([media], [
    {
      directory: 'C:/plugins/someone.broken',
      root: 'user',
      code: 'core/manifest-invalid',
      message: 'broken',
    },
  ]);

  assert.deepEqual(Object.keys(list[0]).sort(), LIVE_ROW_KEYS);
  assert.deepEqual(Object.keys(list[1]).sort(), FAILED_ROW_KEYS);
  assert.deepEqual(
    list.map((plugin) => plugin.state),
    ['ACTIVE', 'FAILED'],
  );

  for (const plugin of list) {
    assert.ok(
      PLUGIN_STATES.includes(plugin.state),
      `unknown state ${plugin.state}`,
    );
  }

  assert.deepEqual(list[1].methods, []);
  assert.deepEqual(list[1].stageViews, []);
  assert.deepEqual(list[1].dockViews, []);
  assert.equal(list[1].builtin, false);
  assert.equal(list[1].uninstallable, false);
});

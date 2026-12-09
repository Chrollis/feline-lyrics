import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from 'vitest';

import { discoverPlugins } from '../dist/index.js';

const BASE = {
  version: '0.1.0',
  author: 'Fixture Author',
  main: 'dist/index.js',
  felyrics: {
    api: 1,
    contributes: { methods: ['probe'] },
  },
};

const roots = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function root() {
  const path = await mkdtemp(join(tmpdir(), 'felyrics-loader-'));
  roots.push(path);

  return path;
}

async function plugin(path, id, pkg = {}) {
  const [scope, name] = id.split('.');

  await mkdir(join(path, id), { recursive: true });
  await writeFile(
    join(path, id, 'package.json'),
    JSON.stringify({ name: `@${scope}/${name}`, ...BASE, ...pkg }),
  );
}

test('a file used as a root is reported, not thrown', async () => {
  const builtin = await root();
  const fileRoot = join(await root(), 'not-a-directory');

  await plugin(builtin, 'felyrics.media');
  await writeFile(fileRoot, '');

  // Awaiting is the assertion that discovery finishes: an unreadable root is a
  // DiscoveryIssue, not an exception escaping to startup.
  const { plugins, issues } = await discoverPlugins([
    { path: builtin, kind: 'builtin' },
    { path: fileRoot, kind: 'user' },
  ]);

  assert.deepEqual(
    plugins.map((plugin) => plugin.manifest.id),
    ['felyrics.media'],
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, 'core/root-unreadable');
  assert.equal(issues[0].root, 'user');
  assert.equal(issues[0].directory, fileRoot);
  assert.match(issues[0].message, /cannot list/);
});

test('the builtin copy wins over a user copy of the same id', async () => {
  const builtin = await root();
  const user = await root();

  await plugin(builtin, 'felyrics.media');
  await plugin(user, 'felyrics.media');

  const { plugins, issues } = await discoverPlugins([
    { path: builtin, kind: 'builtin' },
    { path: user, kind: 'user' },
  ]);

  assert.deepEqual(
    plugins.map((plugin) => plugin.manifest.id),
    ['felyrics.media'],
  );
  assert.equal(plugins[0].root, 'builtin');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, 'core/duplicate-id');
  assert.equal(issues[0].root, 'user');
});

test('a broken user manifest becomes an issue, not a failed discovery', async () => {
  const builtin = await root();
  const user = await root();

  await plugin(builtin, 'felyrics.media');
  await mkdir(join(user, 'someone.broken'));

  const { plugins, issues } = await discoverPlugins([
    { path: builtin, kind: 'builtin' },
    { path: user, kind: 'user' },
  ]);

  assert.deepEqual(
    plugins.map((plugin) => plugin.manifest.id),
    ['felyrics.media'],
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, 'core/manifest-invalid');
  assert.equal(issues[0].root, 'user');
  assert.equal(issues[0].issues[0].path, 'package.json');
});


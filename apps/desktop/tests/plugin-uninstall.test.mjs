import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  pluginFilePaths,
  removePluginFiles,
  uninstallPlugin,
} from '../src/main/plugin-uninstall.ts';

const ID = 'fixtures.echo';

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'felyrics-uninstall-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  return root;
}

function rootsAt(root) {
  return {
    userPluginsRoot: join(root, 'plugins'),
    pluginEnvsRoot: join(root, 'envs'),
    cacheDir: join(root, 'cache'),
  };
}

async function installed(t, id = ID) {
  const root = await scratch(t);
  const roots = rootsAt(root);
  const paths = pluginFilePaths(id, roots);

  await mkdir(paths.environment, { recursive: true });
  await mkdir(paths.jobs, { recursive: true });
  await mkdir(paths.package, { recursive: true });
  await writeFile(join(paths.package, 'package.json'), '{}');

  return { root, roots, paths };
}

async function exists(path) {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}

test('pluginFilePaths names the environment, job files and package', async (t) => {
  const root = await scratch(t);
  const roots = rootsAt(root);

  assert.deepEqual(pluginFilePaths(ID, roots), {
    environment: join(roots.pluginEnvsRoot, ID),
    jobs: join(roots.cacheDir, 'jobs', ID),
    package: join(roots.userPluginsRoot, ID),
  });
});

test('pluginFilePaths refuses an id that steps outside a root', async (t) => {
  const root = await scratch(t);
  const roots = rootsAt(root);

  for (const id of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'a/../../b']) {
    assert.throws(() => pluginFilePaths(id, roots), (error) => {
      assert.equal(error.code, 'protocol/bad-request', `id ${JSON.stringify(id)}`);

      return true;
    });
  }
});

test('removePluginFiles removes the environment, the job files, then the package', async (t) => {
  const { roots, paths } = await installed(t);
  const order = [];

  await removePluginFiles(ID, roots, {
    remove: async (path) => {
      order.push(path);
      await rm(path, { recursive: true, force: true });
    },
  });

  assert.deepEqual(order, [paths.environment, paths.jobs, paths.package]);
  assert.equal(await exists(paths.environment), false);
  assert.equal(await exists(paths.jobs), false);
  assert.equal(await exists(paths.package), false);
});

test('removePluginFiles is a no-op when nothing is installed', async (t) => {
  const root = await scratch(t);

  await removePluginFiles(ID, rootsAt(root));
});

test('removePluginFiles ignores a path whose parent is not a directory', async (t) => {
  const root = await scratch(t);
  const roots = rootsAt(root);
  const paths = pluginFilePaths(ID, roots);

  // The environment root exists as a file, so the environment path answers
  // ENOTDIR; the other two directories are still removed.
  await writeFile(roots.pluginEnvsRoot, 'not a directory');
  await mkdir(paths.jobs, { recursive: true });
  await mkdir(paths.package, { recursive: true });

  await removePluginFiles(ID, roots);

  assert.equal(await exists(paths.jobs), false);
  assert.equal(await exists(paths.package), false);
});

test('removePluginFiles stops the removal when a directory cannot be deleted', async (t) => {
  const { roots, paths } = await installed(t);
  const visited = [];

  await assert.rejects(
    removePluginFiles(ID, roots, {
      remove: async (path) => {
        visited.push(path);

        if (path === paths.environment) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
      },
    }),
    /denied/,
  );

  assert.deepEqual(visited, [paths.environment]);
  assert.equal(await exists(paths.jobs), true);
  assert.equal(await exists(paths.package), true);
});

test('removePluginFiles never touches plugin storage', async (t) => {
  const { root, roots, paths } = await installed(t);
  const storage = join(roots.cacheDir, 'storage', ID, 'lyrics.json');
  const sibling = join(roots.userPluginsRoot, 'other.plugin');

  await mkdir(join(roots.cacheDir, 'storage', ID), { recursive: true });
  await writeFile(storage, '{"kept":true}');
  await mkdir(sibling, { recursive: true });

  await removePluginFiles(ID, roots);

  assert.equal(await exists(paths.package), false);
  assert.equal(await exists(storage), true);
  assert.equal(await exists(join(root, 'cache', 'storage', ID)), true);
  assert.equal(await exists(sibling), true);
});

test('uninstallPlugin disables, removes files, then forgets the plugin', async (t) => {
  await installed(t);
  const events = [];
  const expected = [{ id: ID, state: 'DISPOSED' }];

  const listed = await uninstallPlugin(ID, {
    disable: async (id) => {
      events.push(`disable:${id}`);
    },
    removeFiles: async (id) => {
      events.push(`remove:${id}`);
    },
    forget: async (id) => {
      events.push(`forget:${id}`);
    },
    list: () => {
      events.push('list');

      return expected;
    },
  });

  assert.deepEqual(events, [
    `disable:${ID}`,
    `remove:${ID}`,
    `forget:${ID}`,
    'list',
  ]);
  assert.equal(listed, expected);
});

test('a disable failure aborts before any file is removed', async (t) => {
  const { roots, paths } = await installed(t);
  let removed = false;
  let forgotten = false;

  await assert.rejects(
    uninstallPlugin(ID, {
      disable: async () => {
        throw new Error('the host is stuck');
      },
      removeFiles: async (id) => {
        removed = true;
        await removePluginFiles(id, roots);
      },
      forget: () => {
        forgotten = true;
      },
      list: () => [],
    }),
    /stuck/,
  );

  assert.equal(removed, false);
  assert.equal(forgotten, false);
  assert.equal(await exists(paths.environment), true);
  assert.equal(await exists(paths.jobs), true);
  assert.equal(await exists(paths.package), true);
});

test('a file failure leaves the plugin discovered so a retry can forget it', async (t) => {
  const { paths } = await installed(t);
  let forgotten = false;

  await assert.rejects(
    uninstallPlugin(ID, {
      disable: async () => {},
      removeFiles: async () => {
        throw new Error('the package is still in use');
      },
      forget: () => {
        forgotten = true;
      },
      list: () => [],
    }),
    /in use/,
  );

  assert.equal(forgotten, false);
  assert.equal(await exists(paths.package), true);
});

test('a retry after a partial removal succeeds', async (t) => {
  const { roots, paths } = await installed(t);

  await removePluginFiles(ID, roots);
  await removePluginFiles(ID, roots);

  assert.equal(await exists(paths.package), false);
});

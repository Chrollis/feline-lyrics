import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { PluginHosts } from '@felyrics/plugin-lifecycle';
import { servePlugin } from '@felyrics/plugin-runner';

import { installPickedPlugin } from '../src/main/plugin-install-runtime.ts';
import { installPluginDirectory } from '../src/main/plugin-install.ts';
import { uninstallUserPlugin } from '../src/main/plugin-uninstall-runtime.ts';
import { pluginFilePaths, removePluginFiles } from '../src/main/plugin-uninstall.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const SOURCE = join(REPO, 'fixtures', 'plugins', 'fixtures.echo');
const ID = 'fixtures.echo';

/** A pair of endpoints that delivers asynchronously, like a real port. */
function createPair() {
  const toHost = new Set();
  const toPlugin = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const host = {
    send(message) {
      queueMicrotask(() => {
        for (const listener of toPlugin) {
          listener(message);
        }
      });
    },
    onMessage(listener) {
      toHost.add(listener);

      return () => toHost.delete(listener);
    },
    closed,
    close() {
      resolveClosed();
    },
  };

  const plugin = {
    send(message) {
      queueMicrotask(() => {
        for (const listener of toHost) {
          listener(message);
        }
      });
    },
    onMessage(listener) {
      toPlugin.add(listener);

      return () => toPlugin.delete(listener);
    },
    closed,
    close() {
      resolveClosed();
    },
  };

  return { host, plugin };
}

async function exists(path) {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}

test('install, uninstall and reinstall wire the disk and the live table together', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'felyrics-uninstall-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const roots = {
    userPluginsRoot: join(root, 'plugins'),
    pluginEnvsRoot: join(root, 'envs'),
    cacheDir: join(root, 'cache'),
  };
  const storageDir = join(root, 'storage');
  const storage = join(storageDir, ID, 'lyrics.json');

  await mkdir(join(storageDir, ID), { recursive: true });
  await writeFile(storage, '{"kept":true}');

  const discovered = [];
  const jobIds = new Set();
  const routes = new Set();
  const hosts = new PluginHosts([], {
    createChannel: () => {
      const pair = createPair();

      void servePlugin(pair.plugin);

      return pair.host;
    },
    host: {
      backend: {
        call: async () => ({}),
      },
    },
  });
  const installRuntime = {
    pluginsRoot: roots.userPluginsRoot,
    install: installPluginDirectory,
    discovered: () => discovered,
    addDiscovered: (manifest) => {
      discovered.push({ manifest, root: 'user' });
    },
    jobIds,
    hosts: () => hosts,
    addUserBackend: (plugin) => {
      routes.add(plugin.id);
    },
    list: () => hosts.list(),
  };

  const paths = pluginFilePaths(ID, roots);

  await installPickedPlugin(SOURCE, installRuntime);

  assert.equal(await exists(paths.package), true);
  assert.equal(discovered.length, 1, 'the install adds a discovery entry');
  assert.equal(discovered[0].manifest.id, ID);
  assert.equal(jobIds.has(ID), true, 'the install adds the job id');
  assert.equal(routes.has(ID), true, 'the install adds the backend route');
  assert.equal(hosts.handle(ID).state, 'PENDING');

  await hosts.enable(ID);
  assert.equal(hosts.handle(ID).state, 'ACTIVE');

  // The environment and the job files an enabled plugin would own.
  await mkdir(paths.environment, { recursive: true });
  await mkdir(paths.jobs, { recursive: true });

  const events = [];
  const removedPaths = [];
  const listed = await uninstallUserPlugin(ID, {
    find: (id) => {
      events.push('find');
      const plugin = discovered.find(
        (candidate) => candidate.manifest.id === id,
      );

      if (plugin === undefined) {
        throw Object.assign(
          new Error(`no user plugin ${id} is installed`),
          { code: 'core/not-ready' },
        );
      }

      return plugin.manifest;
    },
    disable: async (id) => {
      events.push('disable');
      await hosts.disable(id);
    },
    removeFiles: async (id) => {
      await removePluginFiles(id, roots, {
        remove: async (path) => {
          events.push(`remove:${path}`);
          removedPaths.push(path);
          await rm(path, { recursive: true, force: true });
        },
      });
    },
    removeBackend: async (id) => {
      events.push('backend');
      routes.delete(id);
    },
    removeHost: (id) => {
      events.push('host');
      hosts.remove(id);
    },
    forgetDiscovered: (id) => {
      events.push('forget');
      discovered.splice(
        discovered.findIndex(
          (candidate) => candidate.root === 'user' && candidate.manifest.id === id,
        ),
        1,
      );
    },
    jobIds: {
      delete: (id) => {
        events.push('job');

        return jobIds.delete(id);
      },
    },
    list: () => hosts.list(),
  });

  assert.deepEqual(listed, [], 'the uninstall answers the empty list');
  assert.equal(await exists(paths.environment), false);
  assert.equal(await exists(paths.jobs), false);
  assert.equal(await exists(paths.package), false);
  assert.equal(discovered.length, 0, 'the discovery entry is dropped');
  assert.equal(jobIds.has(ID), false, 'the job id is dropped');
  assert.equal(routes.has(ID), false, 'the backend route is dropped');
  assert.deepEqual(hosts.list(), [], 'the host handle is dropped');
  assert.throws(() => hosts.handle(ID), (error) => {
    return error.code === 'protocol/unknown-method';
  });

  const at = (event) => events.indexOf(event);
  const packageRemove = `remove:${paths.package}`;
  const environmentRemove = `remove:${paths.environment}`;

  assert.ok(at('find') < at('disable'), 'the plugin is found before it stops');
  assert.ok(at('disable') < at(environmentRemove), 'disable precedes the files');
  assert.deepEqual(removedPaths, [
    paths.environment,
    paths.jobs,
    paths.package,
  ]);
  assert.ok(at(packageRemove) < at('backend'), 'the package goes before forgetting');
  assert.ok(at('backend') < at('host'), 'the route goes before the handle');
  assert.ok(at('host') < at('forget'), 'the handle goes before discovery');
  assert.ok(at('forget') < at('job'), 'the job id goes last');

  const storageWithinRoot = storage.startsWith(storageDir + sep);
  assert.equal(storageWithinRoot, true);
  for (const removed of removedPaths) {
    assert.notEqual(removed, storageDir);
    assert.equal(
      removed.startsWith(storageDir + sep),
      false,
      'no deletion root is plugin storage',
    );
  }
  assert.equal(await readFile(storage, 'utf8'), '{"kept":true}');

  // A reinstall after the uninstall must wire the same entries again.
  await installPickedPlugin(SOURCE, installRuntime);

  assert.equal(await exists(paths.package), true);
  assert.equal(discovered.length, 1);
  assert.equal(jobIds.has(ID), true);
  assert.equal(routes.has(ID), true);
  assert.equal(hosts.handle(ID).state, 'PENDING');
  assert.deepEqual(
    hosts.list().map((plugin) => plugin.id),
    [ID],
  );
});

test('a file failure forgets nothing and a retry finishes the uninstall', async () => {
  const events = [];
  const listed = [{ id: ID, state: 'ACTIVE' }];
  let filesFail = true;
  const runtime = {
    find: () => {
      events.push('find');

      return { id: ID };
    },
    disable: async () => {
      events.push('disable');
    },
    removeFiles: async () => {
      events.push('files');

      if (filesFail) {
        throw new Error('the package is still in use');
      }
    },
    removeBackend: async () => {
      events.push('backend');
    },
    removeHost: () => {
      events.push('host');
    },
    forgetDiscovered: () => {
      events.push('forget');
    },
    jobIds: {
      delete: () => {
        events.push('job');
      },
    },
    list: () => {
      events.push('list');

      return listed;
    },
  };

  await assert.rejects(
    uninstallUserPlugin(ID, runtime),
    /the package is still in use/,
  );
  assert.deepEqual(events, ['find', 'disable', 'files']);

  filesFail = false;
  const result = await uninstallUserPlugin(ID, runtime);

  assert.deepEqual(events, [
    'find',
    'disable',
    'files',
    'find',
    'disable',
    'files',
    'backend',
    'host',
    'forget',
    'job',
    'list',
  ]);
  assert.equal(result, listed);
});

// Merged from plugin-runtime, plugin-uninstall-runtime and plugin-surface in
// the 2026-12 test trim: one helper set, the end-to-end install/enable/call
// chain, the uninstall/reinstall disk wiring, the uninstall retry, and the
// surface prefix/mismatch checks.

import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

import { PluginHosts } from '@felyrics/plugin-lifecycle';
import {
  servePlugin,
  UTILITY_PROTOCOL_VERSION,
} from '@felyrics/plugin-transport';
import { discoverPlugins } from '@felyrics/plugin-manifest';

import { BackendPool } from '../../../src/main/backend/backend-pool.ts';
import { installPickedPlugin } from '../../../src/main/plugin/install-runtime.ts';
import { installPluginDirectory } from '../../../src/main/plugin/install.ts';
import { uninstallUserPlugin } from '../../../src/main/plugin/uninstall-runtime.ts';
import { pluginFilePaths, removePluginFiles } from '../../../src/main/plugin/uninstall.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..', '..', '..');
const MEDIA_ROOT = join(REPO, 'plugins', 'felyrics.media');
const SOURCE = join(REPO, 'examples', 'example.echo');
const ID = 'example.echo';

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

function fakePool(root) {
  const calls = [];
  const closes = [];

  const service = {
    async request(method, params) {
      calls.push([method, params]);

      return { echo: params };
    },
    async close() {
      closes.push(1);

      return 0;
    },
  };

  const pool = new BackendPool({
    cacheDir: join(root, 'cache'),
    cwd: join(REPO, 'apps', 'desktop', 'backend'),
    builtinPython: 'builtin-python',
    builtin: [],
    user: [],
    userPython: (id) => join(root, 'envs', id, 'python.exe'),
    start: () => service,
  });

  return { pool, calls, closes };
}

/**
 * A plugin host that answers `activate` with the given short names.
 *
 * It never runs plugin code: this test asks one question -- does the host
 * expose each method the manifest declares under `<id>/<short>`? -- and a
 * transport that answers by the book is enough to answer it.
 */
function fakeChannel(manifest, methods) {
  const toHost = new Set();
  const toPlugin = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function deliver(listeners, message) {
    queueMicrotask(() => {
      for (const listener of listeners) {
        listener(message);
      }
    });
  }

  const host = {
    send(command) {
      deliver(toPlugin, command);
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
    send(event) {
      deliver(toHost, event);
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

  plugin.onMessage((command) => {
    if (command.kind === 'activate') {
      plugin.send({
        v: UTILITY_PROTOCOL_VERSION,
        kind: 'ready',
        methods,
      });
    } else if (command.kind === 'dispose') {
      plugin.send({ v: UTILITY_PROTOCOL_VERSION, kind: 'disposed' });
    }
  });

  return host;
}

async function mediaSurface(t, methods) {
  const discovery = await discoverPlugins([
    { path: join(REPO, 'plugins'), kind: 'builtin' },
  ]);
  const discovered = discovery.plugins.find(
    (plugin) => plugin.manifest.id === 'felyrics.media',
  );
  const manifest = discovered?.manifest;

  assert.ok(manifest, 'felyrics.media is discovered');

  const hosts = new PluginHosts([manifest], {
    createChannel: () => fakeChannel(manifest, methods),
    activationTimeoutMs: 2_000,
  });

  t.onTestFinished(() => hosts.disable(manifest.id).catch(() => {}));

  return { hosts, manifest };
}

test('an installed plugin runs end to end: install, enable, call, disable, re-enable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'felyrics-runtime-'));

  t.onTestFinished(() => rm(root, { recursive: true, force: true }));

  const { pool, calls, closes } = fakePool(root);
  const discovered = [];
  const jobIds = new Set();
  const hosts = new PluginHosts([], {
    createChannel: () => {
      const pair = createPair();

      void servePlugin(pair.plugin);

      return pair.host;
    },
    host: {
      backend: {
        call: (name, params, options) =>
          pool.call(name, params, options?.timeoutMs ?? 1000),
      },
    },
  });

  const listed = await installPickedPlugin(join(REPO, 'examples', 'example.echo'), {
    pluginsRoot: join(root, 'plugins'),
    install: installPluginDirectory,
    discovered: () => discovered,
    addDiscovered: (manifest) => {
      discovered.push({ manifest, root: 'user' });
    },
    jobIds,
    hosts: () => hosts,
    addUserBackend: (plugin) => {
      pool.addUser(plugin);
    },
    list: () => hosts.list(),
  });

  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].manifest.id, 'example.echo');
  assert.equal(
    discovered[0].manifest.directory,
    join(root, 'plugins', 'example.echo'),
  );
  assert.ok(jobIds.has('example.echo'));
  assert.deepEqual(
    listed.map((plugin) => plugin.id),
    ['example.echo'],
  );
  assert.equal(listed[0].state, 'PENDING');

  await hosts.enable('example.echo');
  assert.equal(hosts.handle('example.echo')?.state, 'ACTIVE');

  assert.deepEqual(await hosts.request('example.echo/echo', { value: 7 }), {
    echo: { value: 7 },
  });
  assert.deepEqual(calls, [['example.echo/echo', { value: 7 }]]);

  await hosts.disable('example.echo');
  await pool.stop('example.echo');

  assert.equal(hosts.handle('example.echo')?.state, 'DISPOSED');
  assert.equal(closes.length, 1);

  await hosts.enable('example.echo');
  assert.deepEqual(await hosts.request('example.echo/echo', { value: 9 }), {
    echo: { value: 9 },
  });
  assert.equal(calls.length, 2);
  assert.equal(closes.length, 1);
});

test('install, uninstall and reinstall wire the disk and the live table together', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'felyrics-uninstall-runtime-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));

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

test('the app table prefixes every method the manifest declares', async (t) => {
  const packageJson = JSON.parse(
    await readFile(join(MEDIA_ROOT, 'package.json'), 'utf8'),
  );
  const declared = packageJson.felyrics.contributes.methods;
  const { hosts, manifest } = await mediaSurface(t, declared);

  await hosts.enable(manifest.id);

  const [summary] = hosts.list();
  const expected = declared.map((short) => `${manifest.id}/${short}`);

  assert.deepEqual([...summary.methods].sort(), [...expected].sort());
  assert.equal(summary.state, 'ACTIVE');
});

test('a missing registration fails the enable with the manifest diff', async (t) => {
  const packageJson = JSON.parse(
    await readFile(join(MEDIA_ROOT, 'package.json'), 'utf8'),
  );
  const declared = packageJson.felyrics.contributes.methods;
  const { hosts, manifest } = await mediaSurface(t, declared.slice(1));

  await assert.rejects(hosts.enable(manifest.id), (error) => {
    assert.equal(error.code, 'core/methods-mismatch');
    assert.equal(error.issues[0].path, 'contributes.methods');

    return true;
  });
  assert.equal(hosts.list()[0].state, 'FAILED');
});

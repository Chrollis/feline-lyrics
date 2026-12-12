import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';

import {
  reclaimBackendVersions,
  reclaimPluginEnvironment,
  TARGETS,
  withTempDir,
} from '../../out/index.js';

const TARGET = TARGETS['win32-x64'];

function environment(
  root,
  id,
  createdAt,
  {
    uv = '0.13.8',
    pythonTool = `python-${id}`,
    baseEnvironment = 'env-base',
  } = {},
) {
  const directory = join(root, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, '.ready'),
    JSON.stringify({
      uv,
      python: '3.12.16',
      imports: '',
      requirements: '',
      ...(createdAt === undefined ? {} : { createdAt }),
      pythonTool,
      baseEnvironment,
      pythonAbi: 'cp312',
      platform: 'win32-x64',
    }),
  );
  return directory;
}

function activate(root, environmentId) {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'active.json'),
    JSON.stringify({
      v: 1,
      uv: 'uv-0.13.8',
      baseEnvironment: environmentId,
    }),
  );
}

function tool(backendRoot, kind, id) {
  const directory = join(backendRoot, 'tools', kind, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'marker'), id);
  return directory;
}

test('base retention keeps the active environment and newest valid previous', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const environments = join(backendRoot, 'envs', 'base');
    environment(environments, 'env-active', 100, {
      uv: '0.13.8',
      pythonTool: 'python-active',
    });
    environment(environments, 'env-new-previous', 300, {
      uv: '0.13.9',
      pythonTool: 'python-previous',
    });
    environment(environments, 'env-old', 200, {
      uv: '0.13.7',
      pythonTool: 'python-old',
    });
    activate(backendRoot, 'env-active');
    writeFileSync(join(backendRoot, 'backend.lock'), 'keep');
    mkdirSync(join(backendRoot, 'uv'), { recursive: true });
    mkdirSync(join(backendRoot, 'python'), { recursive: true });
    const tools = [
      tool(backendRoot, 'uv', 'uv-0.13.8'),
      tool(backendRoot, 'uv', 'uv-0.13.9'),
      tool(backendRoot, 'uv', 'uv-0.13.7'),
      tool(backendRoot, 'python', 'python-active'),
      tool(backendRoot, 'python', 'python-previous'),
      tool(backendRoot, 'python', 'python-old'),
    ];

    await reclaimBackendVersions(backendRoot, TARGET);

    assert.equal(existsSync(join(environments, 'env-active')), true);
    assert.equal(existsSync(join(environments, 'env-new-previous')), true);
    assert.equal(existsSync(join(environments, 'env-old')), false);
    assert.equal(existsSync(tools[0]), true);
    assert.equal(existsSync(tools[1]), true);
    assert.equal(existsSync(tools[2]), false);
    assert.equal(existsSync(tools[3]), true);
    assert.equal(existsSync(tools[4]), true);
    assert.equal(existsSync(tools[5]), false);
    assert.equal(existsSync(join(backendRoot, 'active.json')), true);
    assert.equal(existsSync(join(backendRoot, 'backend.lock')), true);
    assert.equal(existsSync(join(backendRoot, 'uv')), true);
    assert.equal(existsSync(join(backendRoot, 'python')), true);
  });
});
test('each plugin retains its own active and newest previous environment', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const base = join(backendRoot, 'envs', 'base');
    environment(base, 'env-base', 100);
    activate(backendRoot, 'env-base');

    for (const id of ['plugin.one', 'plugin.two']) {
      const pluginRoot = join(backendRoot, 'plugin-envs', id);
      mkdirSync(pluginRoot, { recursive: true });
      writeFileSync(
        join(pluginRoot, 'active.json'),
        JSON.stringify({ v: 1, environment: 'env-current' }),
      );
      const envs = join(pluginRoot, 'envs');
      environment(envs, 'env-current', 100);
      environment(envs, 'env-previous', 300);
      environment(envs, 'env-old', 200);
    }

    await reclaimBackendVersions(backendRoot, TARGET);

    for (const id of ['plugin.one', 'plugin.two']) {
      const envs = join(backendRoot, 'plugin-envs', id, 'envs');
      assert.equal(existsSync(join(envs, 'env-current')), true);
      assert.equal(existsSync(join(envs, 'env-previous')), true);
      assert.equal(existsSync(join(envs, 'env-old')), false);
    }
  });
});

test('directory mtime is the fallback when ready markers have no createdAt', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const envs = join(backendRoot, 'envs', 'base');
    environment(envs, 'env-active', undefined);
    const newer = environment(envs, 'env-newer', undefined);
    const older = environment(envs, 'env-older', undefined);
    utimesSync(newer, new Date(2_000), new Date(2_000));
    utimesSync(older, new Date(1_000), new Date(1_000));
    activate(backendRoot, 'env-active');

    await reclaimBackendVersions(backendRoot, TARGET);

    assert.equal(existsSync(newer), true);
    assert.equal(existsSync(older), false);
  });
});

test('removal failure is reported without failing reclamation', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const envs = join(root, 'envs');
    environment(envs, 'env-current', 100);
    environment(envs, 'env-previous', 300);
    const old = environment(envs, 'env-old', 200);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'active.json'),
      JSON.stringify({ v: 1, environment: 'env-current' }),
    );

    const result = await reclaimPluginEnvironment(root, TARGET, {
      remove: async (path) => {
        if (path === old) {
          throw new Error('locked');
        }

        rmSync(path, { recursive: true, force: true });
      },
    });

    assert.equal(existsSync(old), true);
    assert.equal(result.safe, false);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].kind, 'environment');
    assert.match(result.skipped[0].reason, /locked/);
  });
});

test('a skipped base environment protects its uv and Python tools', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const envs = join(backendRoot, 'envs', 'base');
    environment(envs, 'env-active', 100, {
      uv: '0.13.8',
      pythonTool: 'python-active',
    });
    environment(envs, 'env-previous', 300, {
      uv: '0.13.9',
      pythonTool: 'python-previous',
    });
    const old = environment(envs, 'env-old', 200, {
      uv: '0.13.7',
      pythonTool: 'python-old',
    });
    activate(backendRoot, 'env-active');
    const oldUv = tool(backendRoot, 'uv', 'uv-0.13.7');
    const oldPython = tool(backendRoot, 'python', 'python-old');

    const result = await reclaimBackendVersions(backendRoot, TARGET, {
      remove: async (path) => {
        if (path === old) {
          throw new Error('environment locked');
        }

        rmSync(path, { recursive: true, force: true });
      },
    });

    assert.equal(result.safe, false);
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(oldUv), true);
    assert.equal(existsSync(oldPython), true);
    assert.deepEqual(
      result.skipped.map((entry) => entry.kind),
      ['environment'],
    );
  });
});

test('a skipped plugin environment protects tools referenced by it', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const base = join(backendRoot, 'envs', 'base');
    environment(base, 'env-base', 100, {
      uv: '0.13.8',
      pythonTool: 'python-base',
    });
    activate(backendRoot, 'env-base');
    const pluginRoot = join(backendRoot, 'plugin-envs', 'plugin.one');
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(
      join(pluginRoot, 'active.json'),
      JSON.stringify({ v: 1, environment: 'env-current' }),
    );
    const envs = join(pluginRoot, 'envs');
    environment(envs, 'env-current', 100, {
      uv: '0.13.8',
      pythonTool: 'python-current',
      baseEnvironment: 'env-base',
    });
    environment(envs, 'env-previous', 300, {
      uv: '0.13.9',
      pythonTool: 'python-previous',
      baseEnvironment: 'env-base',
    });
    const old = environment(envs, 'env-old', 200, {
      uv: '0.13.7',
      pythonTool: 'python-plugin-old',
      baseEnvironment: 'env-base',
    });
    const oldUv = tool(backendRoot, 'uv', 'uv-0.13.7');
    const oldPython = tool(backendRoot, 'python', 'python-plugin-old');

    const result = await reclaimBackendVersions(backendRoot, TARGET, {
      remove: async (path) => {
        if (path === old) {
          throw new Error('plugin environment locked');
        }

        rmSync(path, { recursive: true, force: true });
      },
    });

    assert.equal(result.safe, false);
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(oldUv), true);
    assert.equal(existsSync(oldPython), true);
    assert.ok(result.skipped.some((entry) => entry.kind === 'environment'));
  });
});

test('tool-removal failures are reported without marking the environment unsafe', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const envs = join(backendRoot, 'envs', 'base');
    environment(envs, 'env-active', 100, {
      uv: '0.13.8',
      pythonTool: 'python-active',
    });
    activate(backendRoot, 'env-active');
    const orphan = tool(backendRoot, 'uv', 'uv-old');

    const result = await reclaimBackendVersions(backendRoot, TARGET, {
      remove: async (path) => {
        if (path === orphan) {
          throw new Error('tool locked');
        }

        rmSync(path, { recursive: true, force: true });
      },
    });

    assert.equal(result.safe, true);
    assert.equal(existsSync(orphan), true);
    assert.deepEqual(
      result.skipped.map((entry) => entry.kind),
      ['tool'],
    );
  });
});

test('invalid markers disable broad tool deletion', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const envs = join(backendRoot, 'envs', 'base');
    environment(envs, 'env-active', 100);
    const invalid = join(envs, 'env-invalid');
    mkdirSync(invalid, { recursive: true });
    writeFileSync(join(invalid, '.ready'), '{');
    activate(backendRoot, 'env-active');
    const orphan = tool(backendRoot, 'uv', 'uv-0.13.0');

    await reclaimBackendVersions(backendRoot, TARGET);

    assert.equal(existsSync(invalid), true);
    assert.equal(existsSync(orphan), true);
  });
});

test('a missing active base environment aborts all reclamation', async () => {
  await withTempDir('felyrics-retain-', async (root) => {
    const backendRoot = join(root, 'backend');
    const envs = join(backendRoot, 'envs', 'base');
    const older = environment(envs, 'env-old', 10);
    activate(backendRoot, 'env-missing');
    const orphan = tool(backendRoot, 'uv', 'uv-old');
    const pluginRoot = join(backendRoot, 'plugin-envs', 'plugin.one');
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(
      join(pluginRoot, 'active.json'),
      JSON.stringify({ v: 1, environment: 'env-plugin-current' }),
    );
    const pluginEnvs = join(pluginRoot, 'envs');
    environment(pluginEnvs, 'env-plugin-current', 100);
    const pluginOld = environment(pluginEnvs, 'env-plugin-old', 10);

    const result = await reclaimBackendVersions(backendRoot, TARGET);

    assert.equal(result.safe, false);
    assert.equal(existsSync(older), true);
    assert.equal(existsSync(orphan), true);
    assert.equal(existsSync(pluginOld), true);
  });
});

test('missing and corrupt active ready markers remove nothing', async () => {
  for (const corrupt of [false, true]) {
    await withTempDir('felyrics-retain-', async (root) => {
      const envs = join(root, 'envs');
      const active = join(envs, 'env-active');
      mkdirSync(active, { recursive: true });

      if (corrupt) {
        writeFileSync(join(active, '.ready'), '{');
      }

      const older = environment(envs, 'env-old', 10);
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(root, 'active.json'),
        JSON.stringify({ v: 1, environment: 'env-active' }),
      );

      const result = await reclaimPluginEnvironment(root, TARGET);

      assert.equal(result.safe, false);
      assert.equal(existsSync(older), true);
    });
  }
});

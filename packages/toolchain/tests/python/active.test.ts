import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';

import {
  PYTHON_SHORT_VERSION,
  PYTHON_VERSION_SLOT,
  resolveActiveBackend,
  resolveActivePlugin,
  switchActiveBackend,
  switchActivePlugin,
  TARGETS,
  withTempDir,
  writeReadyMarker,
} from '../../out/index.js';

const target = TARGETS['linux-x64'];
const manifest = {
  v: 1,
  uv: 'uv-0.13.8',
  baseEnvironment: 'env-cp312',
};

async function withActiveRoot(
  run: (root: string, manifestPath: string) => Promise<void>,
): Promise<void> {
  await withTempDir('felyrics-active-', async (root) => {
    const manifestPath = join(root, 'active.json');
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
    await run(root, manifestPath);
  });
}

test('resolves the active backend into one immutable path snapshot', async () => {
  await withActiveRoot(async (root, manifestPath) => {
    const active = await resolveActiveBackend(root, target);

    assert.ok(active !== null);
    const sitePackages = target.sitePackages.map((part) =>
      part.replace(PYTHON_VERSION_SLOT, PYTHON_SHORT_VERSION),
    );
    const baseEnvironmentRoot = join(
      root,
      'envs',
      'base',
      manifest.baseEnvironment,
    );
    const venvDir = join(baseEnvironmentRoot, 'venv');

    assert.equal(active.backendRoot, root);
    assert.deepEqual(active.activeManifest, manifest);
    assert.equal(
      active.uvExe,
      join(root, 'tools', 'uv', manifest.uv, target.uvExeName),
    );
    assert.equal(active.baseEnvironmentRoot, baseEnvironmentRoot);
    assert.equal(active.venvDir, venvDir);
    assert.equal(
      active.venvPython,
      join(venvDir, target.venvBinDir, target.venvPythonName),
    );
    assert.equal(active.sitePackages, join(venvDir, ...sitePackages));
    assert.equal(active.readyMarker, join(baseEnvironmentRoot, '.ready'));
    assert.equal(Object.isFrozen(active), true);
    assert.equal(Object.isFrozen(active.activeManifest), true);
    assert.equal(manifestPath, join(root, 'active.json'));
  });
});

test('a missing active manifest means not provisioned', async () => {
  await withTempDir('felyrics-active-', async (root) => {
    assert.equal(await resolveActiveBackend(root, target), null);
  });
});

test('a later active manifest change does not mutate a resolved snapshot', async () => {
  await withActiveRoot(async (root, manifestPath) => {
    const first = await resolveActiveBackend(root, target);

    assert.ok(first !== null);
    await writeFile(
      manifestPath,
      JSON.stringify({
        v: 1,
        uv: 'uv-next',
        baseEnvironment: 'env-next',
      }),
      'utf8',
    );
    const second = await resolveActiveBackend(root, target);

    assert.ok(second !== null);
    assert.equal(first.activeManifest.uv, manifest.uv);
    assert.equal(
      first.activeManifest.baseEnvironment,
      manifest.baseEnvironment,
    );
    assert.equal(second.activeManifest.uv, 'uv-next');
    assert.equal(second.activeManifest.baseEnvironment, 'env-next');
    assert.notEqual(first.uvExe, second.uvExe);
  });
});

test('malformed or invalid active data fails clearly', async () => {
  for (const text of [
    '{',
    JSON.stringify({ ...manifest, v: 2 }),
    JSON.stringify({ ...manifest, extra: true }),
    JSON.stringify({ ...manifest, uv: '../uv' }),
  ]) {
    await withTempDir('felyrics-active-', async (root) => {
      const manifestPath = join(root, 'active.json');
      await writeFile(manifestPath, text, 'utf8');

      await assert.rejects(resolveActiveBackend(root, target), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, 'ActiveBackendError');
        assert.match(error.message, /active backend manifest at/);
        assert.match(
          error.message,
          /not valid JSON|v must be 1|unknown key|valid version id/,
        );
        return true;
      });
    });
  }
});

test('switches active.json only after candidate validation', async () => {
  await withTempDir('felyrics-active-', async (root) => {
    const next = {
      v: 1,
      uv: 'uv-0.13.8',
      baseEnvironment: 'env-cp312',
    };
    const uvExe = join(root, 'tools', 'uv', next.uv, target.uvExeName);
    const environmentRoot = join(root, 'envs', 'base', next.baseEnvironment);
    const venvDir = join(environmentRoot, 'venv');
    const venvPython = join(venvDir, target.venvBinDir, target.venvPythonName);
    await mkdir(join(root, 'tools', 'uv', next.uv), { recursive: true });
    await mkdir(join(venvDir, target.venvBinDir), { recursive: true });
    await writeFile(uvExe, '');
    await writeFile(venvPython, '');
    await writeReadyMarker(
      { readyMarker: join(environmentRoot, '.ready') },
      {
        uv: '0.13.8',
        python: '3.12.16',
        imports: '',
        requirements: '',
      },
    );

    await switchActiveBackend(root, next, target);

    assert.deepEqual(
      JSON.parse(await readFile(join(root, 'active.json'), 'utf8')),
      next,
    );
  });
});

test('failed candidate validation leaves the old active manifest untouched', async () => {
  await withTempDir('felyrics-active-', async (root) => {
    const old = JSON.stringify(manifest);
    await writeFile(join(root, 'active.json'), old, 'utf8');

    await assert.rejects(
      switchActiveBackend(
        root,
        {
          v: 1,
          uv: 'uv-missing',
          baseEnvironment: 'env-missing',
        },
        target,
      ),
      (error) => error.name === 'ActiveBackendCandidateError',
    );
    assert.equal(await readFile(join(root, 'active.json'), 'utf8'), old);
  });
});

test('plugin active manifests resolve only versioned environments', async () => {
  await withTempDir('felyrics-active-plugin-', async (root) => {
    assert.equal(await resolveActivePlugin(root, target), null);

    const environment = 'env-plugin-one';
    const environmentRoot = join(root, 'envs', environment);
    const venvDir = join(environmentRoot, 'venv');
    const venvPython = join(venvDir, target.venvBinDir, target.venvPythonName);
    await mkdir(join(venvDir, target.venvBinDir), { recursive: true });
    await writeFile(venvPython, '');
    const manifestValue = { v: 1, environment };
    await writeFile(
      join(root, 'active.json'),
      JSON.stringify(manifestValue),
      'utf8',
    );
    await writeReadyMarker(
      { readyMarker: join(environmentRoot, '.ready') },
      {
        uv: '0.13.8',
        python: '3.12.16',
        imports: '',
        requirements: '',
      },
    );

    const active = await resolveActivePlugin(root, target);

    assert.ok(active !== null);
    assert.deepEqual(active.activeManifest, manifestValue);
    assert.equal(active.venvPython, venvPython);
    assert.equal(active.readyMarker, join(environmentRoot, '.ready'));
  });
});

test('a corrupt plugin active manifest fails clearly', async () => {
  await withTempDir('felyrics-active-plugin-', async (root) => {
    await writeFile(join(root, 'active.json'), '{', 'utf8');

    await assert.rejects(resolveActivePlugin(root, target), (error) => {
      assert.equal(error.name, 'ActiveBackendError');
      assert.match(error.message, /not valid JSON/);
      return true;
    });
  });
});

test('plugin active switch validates the candidate and preserves old state on failure', async () => {
  await withTempDir('felyrics-active-plugin-', async (root) => {
    const old = { v: 1, environment: 'env-old' };
    await writeFile(join(root, 'active.json'), JSON.stringify(old), 'utf8');

    await assert.rejects(
      switchActivePlugin(root, { v: 1, environment: 'env-missing' }, target),
      (error) => error.name === 'ActiveBackendCandidateError',
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(root, 'active.json'), 'utf8')),
      old,
    );

    const environment = 'env-next';
    const environmentRoot = join(root, 'envs', environment);
    const venvDir = join(environmentRoot, 'venv');
    const venvPython = join(venvDir, target.venvBinDir, target.venvPythonName);
    await mkdir(join(venvDir, target.venvBinDir), { recursive: true });
    await writeFile(venvPython, '');
    await writeReadyMarker(
      { readyMarker: join(environmentRoot, '.ready') },
      {
        uv: '0.13.8',
        python: '3.12.16',
        imports: '',
        requirements: '',
      },
    );
    await switchActivePlugin(root, { v: 1, environment }, target);

    assert.deepEqual(
      JSON.parse(await readFile(join(root, 'active.json'), 'utf8')),
      { v: 1, environment },
    );
  });
});

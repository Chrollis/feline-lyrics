import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

import {
  TARGETS,
  resolveActiveBackend,
  withTempDir,
  type InstalledPythonTool,
  type InstalledUvTool,
} from '@felyrics/toolchain';

import { runStartup } from '../../../src/main/launch/startup.ts';

const TARGET = TARGETS['win32-x64'];
const MIRRORS = {
  uv: [],
  python: [],
  packages: ['https://configured.example/simple'],
  pythonRelease: 'latest',
};

async function project(root) {
  const backend = join(root, 'host-backend');
  await mkdir(backend, { recursive: true });
  await writeFile(
    join(backend, 'pyproject.toml'),
    '[project]\nname = "fixture"\nversion = "0.0.0"\n',
  );
  await writeFile(join(backend, 'uv.lock'), 'version = 1\nrevision = 5\n');
  return backend;
}

function options(root, hostBackendRoot, statuses, setupDeps) {
  return {
    paths: {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    },
    userDataDir: join(root, 'user-data'),
    tempDir: join(root, 'temp'),
    hostBackendRoot,
    builtinPluginsRoot: join(root, 'plugins'),
    mirrors: MIRRORS,
    setupDeps: {
      target: TARGET,
      targetKey: 'win32-x64',
      pythonAbi: 'cp312',
      ...setupDeps,
    },
    onStatus: (status) => statuses.push(status),
  };
}

function fakeTools(run, sync, doctorChecks) {
  return {
    withLock: async (_root, fn) => fn(),
    installUv: async (options) => {
      const root = join(options.paths.backendRoot, 'tools', 'uv', 'uv-0.13.8');
      const uvExe = join(root, TARGET.uvExeName);
      await mkdir(root, { recursive: true });
      await writeFile(uvExe, '');
      return {
        id: 'uv-0.13.8',
        root,
        uvExe,
        version: '0.13.8',
      } satisfies InstalledUvTool;
    },
    installPython: async (options) => {
      const root = join(
        options.backendRoot,
        'tools',
        'python',
        'python-3.12.16-20261124',
      );
      const pythonPath = join(root, 'python', 'python.exe');
      await mkdir(dirname(pythonPath), { recursive: true });
      await writeFile(pythonPath, '');
      return {
        id: 'python-3.12.16-20261124',
        root,
        pythonPath,
        release: {
          tag: '20261124',
          version: '3.12.16',
          asset: 'python.tar.gz',
          url: 'https://example.test/python.tar.gz',
        },
      } satisfies InstalledPythonTool;
    },
    run,
    sync,
    doctor: async (_backend, optionsValue) => {
      doctorChecks.push(optionsValue.environment);
      return { ok: true, checks: [] };
    },
  };
}

test('first-run startup builds candidates and switches the active backend', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    await mkdir(join(root, 'plugins'), { recursive: true });
    const doctorChecks = [];
    let reclaims = 0;
    let lockRoot;
    const deps = fakeTools(
      async (_file, args) => {
        const venvDir = args[1];
        const venvPython = join(
          venvDir,
          TARGET.venvBinDir,
          TARGET.venvPythonName,
        );
        await mkdir(dirname(venvPython), { recursive: true });
        await writeFile(venvPython, '');
        return { status: 0, stdout: '', stderr: '' };
      },
      async (sync) => {
        assert.equal(sync.env.VIRTUAL_ENV, sync.venvDir);
        assert.deepEqual(sync.indexes, MIRRORS.packages);
      },
      doctorChecks,
    );
    deps.withLock = async (backendRoot, fn) => {
      lockRoot = backendRoot;
      return fn();
    };
    deps.reclaim = async () => {
      reclaims += 1;
      throw new Error('cleanup locked');
    };

    const marker = await runStartup(options(root, host, statuses, deps));

    assert.equal(lockRoot, join(root, 'backend'));
    assert.equal(marker.lockHash?.length, 64);
    assert.equal(marker.pythonAbi, 'cp312');
    assert.equal(marker.platform, 'win32-x64');
    assert.equal(doctorChecks.length, 2);
    assert.equal(reclaims, 1);
    assert.equal(doctorChecks[0].lockHash, marker.lockHash);
    const phases = statuses.map((status) => status.phase);
    assert.equal(phases[0], 'checking');
    assert.ok(phases.includes('installing'));
    assert.ok(phases.indexOf('verifying') > phases.lastIndexOf('installing'));
    assert.equal(statuses.at(-1).phase, 'ready');
    assert.equal(existsSync(join(root, 'backend', 'active.json')), true);
  });
});

test('a broken active pth triggers fresh startup and Rebuild generations', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    await mkdir(join(root, 'plugins'), { recursive: true });
    const deps = fakeTools(
      async (_file, args) => {
        const venvPython = join(
          args[1],
          TARGET.venvBinDir,
          TARGET.venvPythonName,
        );
        await mkdir(dirname(venvPython), { recursive: true });
        await writeFile(venvPython, '');
        return { status: 0, stdout: '', stderr: '' };
      },
      async () => {},
      [],
    );
    deps.doctor = async (backend) => {
      const pth = join(backend.sitePackages, 'felyrics.pth');

      return {
        ok: existsSync(pth),
        checks: [
          {
            label: 'pth',
            ok: existsSync(pth),
            detail: pth,
          },
        ],
      };
    };

    await runStartup(options(root, host, statuses, deps));
    const first = await resolveActiveBackend(join(root, 'backend'), TARGET);
    assert.ok(first !== null);
    await rm(join(first.sitePackages, 'felyrics.pth'));

    await runStartup(options(root, host, statuses, deps));
    const repaired = await resolveActiveBackend(join(root, 'backend'), TARGET);
    assert.ok(repaired !== null);
    assert.notEqual(
      repaired.activeManifest.baseEnvironment,
      first.activeManifest.baseEnvironment,
    );
    assert.equal(existsSync(first.baseEnvironmentRoot), true);

    const rebuild = options(root, host, statuses, deps);
    rebuild.force = true;
    await runStartup(rebuild);
    const rebuilt = await resolveActiveBackend(join(root, 'backend'), TARGET);
    assert.ok(rebuilt !== null);
    assert.notEqual(
      rebuilt.activeManifest.baseEnvironment,
      repaired.activeManifest.baseEnvironment,
    );
  });
});

test('a failed candidate doctor leaves the old active manifest selected', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    await mkdir(join(root, 'plugins'), { recursive: true });
    const deps = fakeTools(
      async (_file, args) => {
        const venvPython = join(
          args[1],
          TARGET.venvBinDir,
          TARGET.venvPythonName,
        );
        await mkdir(dirname(venvPython), { recursive: true });
        await writeFile(venvPython, '');
        return { status: 0, stdout: '', stderr: '' };
      },
      async () => {},
      [],
    );

    await runStartup(options(root, host, statuses, deps));
    const before = await resolveActiveBackend(join(root, 'backend'), TARGET);
    assert.ok(before !== null);
    deps.doctor = async () => ({
      ok: false,
      checks: [{ label: 'import', ok: false, detail: 'broken candidate' }],
    });

    await assert.rejects(
      runStartup(options(root, host, statuses, deps)),
      /import: broken candidate/,
    );
    const after = await resolveActiveBackend(join(root, 'backend'), TARGET);
    assert.deepEqual(after?.activeManifest, before.activeManifest);
  });
});

test('a switch failure does not reclaim any versions', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    await mkdir(join(root, 'plugins'), { recursive: true });
    let reclaims = 0;
    const deps = fakeTools(
      async (_file, args) => {
        const venvPython = join(
          args[1],
          TARGET.venvBinDir,
          TARGET.venvPythonName,
        );
        await mkdir(dirname(venvPython), { recursive: true });
        await writeFile(venvPython, '');
        return { status: 0, stdout: '', stderr: '' };
      },
      async () => {},
      [],
    );
    deps.switchActive = async () => {
      throw new Error('switch failed');
    };
    deps.reclaim = async () => {
      reclaims += 1;
      return { removed: [], skipped: [], retained: [] };
    };

    await assert.rejects(
      runStartup(options(root, host, statuses, deps)),
      /switch failed/,
    );
    assert.equal(reclaims, 0);
    assert.equal(existsSync(join(root, 'backend', 'active.json')), false);
  });
});

test('a failed first-run setup leaves active.json absent', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    await mkdir(join(root, 'plugins'), { recursive: true });
    const deps = fakeTools(
      async () => ({ status: 0, stdout: '', stderr: '' }),
      async () => {},
      [],
    );
    deps.installUv = async () => {
      throw new Error('install failed');
    };

    await assert.rejects(
      runStartup(options(root, host, statuses, deps)),
      /install failed/,
    );

    assert.equal(existsSync(join(root, 'backend', 'active.json')), false);
    assert.equal(statuses.at(-1)?.phase, 'failed');
    assert.equal(statuses.at(-1)?.code, 'core/backend-failed');
  });
});

test('startup reports malformed active data clearly', async () => {
  await withTempDir('felyrics-startup-', async (root) => {
    const statuses = [];
    const host = await project(root);
    const backendRoot = join(root, 'backend');
    await mkdir(backendRoot, { recursive: true });
    await writeFile(join(backendRoot, 'active.json'), '{', 'utf8');

    await assert.rejects(
      runStartup(
        options(
          root,
          host,
          statuses,
          fakeTools(
            async () => ({
              status: 0,
              stdout: '',
              stderr: '',
            }),
            async () => {},
            [],
          ),
        ),
      ),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, 'ActiveBackendError');
        assert.match(error.message, /not valid JSON/);
        return true;
      },
    );
    assert.equal(statuses.at(-1)?.code, 'core/backend-failed');
  });
});

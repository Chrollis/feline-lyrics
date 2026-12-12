import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';

import {
  buildEnvironmentCandidate,
  readReadyMarker,
  TARGETS,
  withTempDir,
  type InstalledPythonTool,
  type InstalledUvTool,
} from '../../out/index.js';

const PROJECT = join(import.meta.dirname, '..', 'fixtures', 'frozen-project');
const TARGET = TARGETS['win32-x64'];
const UV: InstalledUvTool = {
  id: 'uv-0.13.8',
  root: 'C:\\tools\\uv-0.13.8',
  uvExe: 'C:\\tools\\uv-0.13.8\\uv.exe',
  version: '0.13.8',
};
const PYTHON: InstalledPythonTool = {
  id: 'python-3.12.16-20261124',
  root: 'C:\\tools\\python-3.12.16-20261124',
  release: {
    tag: '20261124',
    version: '3.12.16',
    asset: 'python.tar.gz',
    url: 'https://example.test/python.tar.gz',
  },
  pythonPath: 'C:\\tools\\python-3.12.16-20261124\\python\\python.exe',
};

function options(root, overrides = {}) {
  return {
    kind: 'base',
    paths: {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    },
    environmentsRoot: join(root, 'backend', 'envs', 'base'),
    projectDir: PROJECT,
    importPaths: [join(root, 'imports', 'one')],
    pythonAbi: 'cp312',
    platform: 'win32-x64',
    uv: UV,
    python: PYTHON,
    tempDir: join(root, 'temp'),
    target: TARGET,
    ...overrides,
  };
}

function stageEntries(directory) {
  try {
    return readdirSync(directory).filter((entry) =>
      entry.startsWith('.felyrics-stage-'),
    );
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

test('builds and commits a frozen environment after venv, sync, pth and ready', async () => {
  await withTempDir('felyrics-env-', async (root) => {
    const phases = [];
    const commands = [];
    let syncSeen;
    const previousCache = process.env.UV_CACHE_DIR;
    process.env.UV_CACHE_DIR = 'ambient-cache-must-not-leak';
    let built;

    try {
      built = await buildEnvironmentCandidate(
        options(root, {
          packageSources: [
            'https://one.example/simple',
            'https://two.example/simple',
          ],
          onPhase: (phase) => {
            phases.push(phase);

            if (phase === 'ready') {
              const pth = join(
                syncSeen.venvDir,
                'Lib',
                'site-packages',
                'felyrics.pth',
              );
              assert.equal(existsSync(pth), true);
              assert.equal(
                existsSync(join(syncSeen.venvDir, '..', '.ready')),
                false,
              );
            }
          },
          run: async (file, args, runOptions) => {
            commands.push({ file, args, env: runOptions.env });
            return { status: 0, stdout: '', stderr: '' };
          },
          sync: async (syncOptions) => {
            syncSeen = syncOptions;
            assert.equal(syncOptions.env.VIRTUAL_ENV, syncOptions.venvDir);
            assert.equal(
              syncOptions.targetPython,
              join(
                syncOptions.venvDir,
                TARGET.venvBinDir,
                TARGET.venvPythonName,
              ),
            );
            assert.deepEqual(syncOptions.indexes, [
              'https://one.example/simple',
              'https://two.example/simple',
            ]);
            mkdirSync(
              join(syncOptions.venvDir, 'Lib', 'site-packages', 'fake-package'),
              { recursive: true },
            );
            assert.equal(
              existsSync(
                join(
                  syncOptions.venvDir,
                  'Lib',
                  'site-packages',
                  'felyrics.pth',
                ),
              ),
              false,
            );
            assert.equal(
              existsSync(join(syncOptions.venvDir, '..', '.ready')),
              false,
            );
          },
        }),
      );
    } finally {
      if (previousCache === undefined) {
        delete process.env.UV_CACHE_DIR;
      } else {
        process.env.UV_CACHE_DIR = previousCache;
      }
    }

    assert.deepEqual(phases, ['venv', 'sync', 'pth', 'ready']);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].file, UV.uvExe);
    assert.equal(commands[0].args[0], 'venv');
    assert.equal(commands[0].args.includes('install'), false);
    assert.equal(commands[0].args.includes('--frozen'), false);
    assert.equal(commands[0].env.UV_CACHE_DIR, join(root, 'cache', 'uv'));
    assert.equal(commands[0].env.UV_PYTHON_INSTALL_DIR, PYTHON.root);
    assert.equal(commands[0].env.TEMP, join(root, 'temp'));
    assert.equal(commands[0].env.TMP, join(root, 'temp'));
    assert.equal(commands[0].env.TMPDIR, join(root, 'temp'));
    assert.equal(commands[0].env.VIRTUAL_ENV, syncSeen.venvDir);
    assert.equal(syncSeen.env.UV_CACHE_DIR, join(root, 'cache', 'uv'));
    assert.equal(syncSeen.env.UV_PYTHON_INSTALL_DIR, PYTHON.root);
    assert.equal(syncSeen.env.TEMP, join(root, 'temp'));
    assert.equal(syncSeen.env.TMP, join(root, 'temp'));
    assert.equal(syncSeen.env.TMPDIR, join(root, 'temp'));
    assert.equal(syncSeen.env.VIRTUAL_ENV, syncSeen.venvDir);
    assert.equal(existsSync(join(built.root, 'active.json')), false);
    assert.equal(existsSync(join(root, 'backend', 'active.json')), false);
    assert.deepEqual(stageEntries(join(root, 'backend', 'envs', 'base')), []);

    const marker = await readReadyMarker(built);

    assert.equal(marker?.lockHash, built.marker.lockHash);
    assert.equal(marker?.pythonAbi, 'cp312');
    assert.equal(marker?.pythonTool, PYTHON.id);
    assert.equal(marker?.uv, UV.version);
    assert.equal(marker?.python, PYTHON.release.version);
    assert.equal(existsSync(join(built.sitePackages, 'fake-package')), true);
    assert.equal(
      readFileSync(join(built.sitePackages, 'felyrics.pth'), 'utf8'),
      `${join(root, 'imports', 'one')}\n`,
    );
  });
});

test('a failed frozen sync leaves no committed environment', async () => {
  await withTempDir('felyrics-env-', async (root) => {
    await assert.rejects(
      buildEnvironmentCandidate(
        options(root, {
          run: async () => ({ status: 0, stdout: '', stderr: '' }),
          sync: async () => {
            throw new Error('locked sync failed');
          },
        }),
      ),
      /locked sync failed/,
    );

    const environmentsRoot = join(root, 'backend', 'envs', 'base');
    assert.deepEqual(readdirSync(environmentsRoot), []);
    assert.deepEqual(stageEntries(environmentsRoot), []);
    assert.equal(existsSync(join(root, 'backend', 'active.json')), false);
  });
});

test('force creates a fresh generation beside an existing environment', async () => {
  await withTempDir('felyrics-env-', async (root) => {
    const run = async () => ({ status: 0, stdout: '', stderr: '' });
    const sync = async () => {};
    const first = await buildEnvironmentCandidate(options(root, { run, sync }));
    const second = await buildEnvironmentCandidate(
      options(root, { run, sync, force: true }),
    );

    assert.notEqual(second.id, first.id);
    assert.match(second.id, /-r-[a-f0-9]{8}$/);
    assert.equal(existsSync(first.root), true);
    assert.equal(existsSync(second.root), true);
  });
});

test('missing and empty project locks are refused before staging', async () => {
  await withTempDir('felyrics-env-', async (root) => {
    const missing = join(root, 'missing-project');

    await assert.rejects(
      buildEnvironmentCandidate(options(root, { projectDir: missing })),
      /missing a readable pyproject\.toml/,
    );

    const empty = join(root, 'empty-project');
    mkdirSync(empty);
    writeFileSync(join(empty, 'pyproject.toml'), '');
    await assert.rejects(
      buildEnvironmentCandidate(options(root, { projectDir: empty })),
      /pyproject\.toml is empty/,
    );

    const missingLock = join(root, 'missing-lock');
    mkdirSync(missingLock);
    writeFileSync(join(missingLock, 'pyproject.toml'), '[project]\n');
    await assert.rejects(
      buildEnvironmentCandidate(options(root, { projectDir: missingLock })),
      /missing a readable uv\.lock/,
    );

    await assert.rejects(
      buildEnvironmentCandidate(options(root, { kind: 'plugin' })),
      /requires a valid baseEnvironmentId/,
    );
    assert.equal(existsSync(join(root, 'backend', 'envs', 'base')), false);
  });
});

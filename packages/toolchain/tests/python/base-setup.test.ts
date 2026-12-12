import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

import {
  setupBaseEnvironment,
  switchActiveBackend,
  TARGETS,
  withTempDir,
} from '../../out/index.js';

const PROJECT = join(import.meta.dirname, '..', 'fixtures', 'frozen-project');
const TARGET = TARGETS['win32-x64'];

test('shared base setup validates before switching and reports its stages', async () => {
  await withTempDir('felyrics-base-setup-', async (root) => {
    const events = [];
    const paths = {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    };
    const active = await setupBaseEnvironment({
      paths,
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      requirements: [],
      plugins: [],
      tempDir: join(root, 'temp'),
      mirrors: {
        uv: [],
        python: [],
        packages: ['https://mirror.example/simple'],
        pythonRelease: 'latest',
      },
      dependencies: {
        target: TARGET,
        targetKey: 'win32-x64',
        pythonAbi: 'cp312',
        withLock: async (_root, fn) => fn(),
        installUv: async () => {
          const uvRoot = join(paths.backendRoot, 'tools', 'uv', 'uv-0.13.8');
          const uvExe = join(uvRoot, TARGET.uvExeName);
          await mkdir(uvRoot, { recursive: true });
          await writeFile(uvExe, '');
          return {
            id: 'uv-0.13.8',
            root: uvRoot,
            uvExe,
            version: '0.13.8',
          };
        },
        installPython: async () => {
          const pythonRoot = join(
            paths.backendRoot,
            'tools',
            'python',
            'python-3.12.16-20261124',
          );
          const pythonPath = join(pythonRoot, 'python', 'python.exe');
          await mkdir(dirname(pythonPath), { recursive: true });
          await writeFile(pythonPath, '');
          return {
            id: 'python-3.12.16-20261124',
            root: pythonRoot,
            pythonPath,
            release: {
              tag: '20261124',
              version: '3.12.16',
              asset: 'python.tar.gz',
              url: 'https://example.test/python.tar.gz',
            },
          };
        },
        run: async (_file, args) => {
          const python = join(
            args[1],
            TARGET.venvBinDir,
            TARGET.venvPythonName,
          );
          await mkdir(dirname(python), { recursive: true });
          await writeFile(python, '');
          return { status: 0, stdout: '', stderr: '' };
        },
        sync: async () => {},
        doctor: async () => {
          events.push('doctor');
          return { ok: true, checks: [] };
        },
        switchActive: async (rootValue, value, target) => {
          events.push('switch');
          return switchActiveBackend(rootValue, value, target);
        },
        reclaim: async () => {
          events.push('reclaim');
          return { safe: true, removed: [], skipped: [], retained: [] };
        },
      },
      onStage: (stage) => events.push(stage),
    });

    assert.equal(active.activeManifest.uv, 'uv-0.13.8');
    assert.deepEqual(events.slice(0, 2), ['uv', 'python']);
    assert.ok(events.indexOf('doctor') < events.indexOf('switch'));
    assert.ok(events.indexOf('switch') < events.indexOf('reclaim'));
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  buildUvEnv,
  provisionPluginEnvironment,
  readReadyMarker,
  resolveActivePlugin,
  TARGETS,
  validatePluginEnvironment,
  withTempDir,
  writeReadyMarker,
  type ActivePluginPaths,
} from '../../out/index.js';

const TARGET = TARGETS['win32-x64'];
const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const PROJECT = join(import.meta.dirname, '..', 'fixtures', 'frozen-project');
const UV_ID = 'uv-0.13.8';
const PYTHON_ID = 'python-3.12.16-20261124';
const MODULE = 'fixtures_echo';
const ATTRIBUTE = 'serve';

function runsPython(candidate: string | undefined): candidate is string {
  if (candidate === undefined || candidate.length === 0) {
    return false;
  }

  const checked = spawnSync(candidate, ['--version'], {
    stdio: 'ignore',
    timeout: 10_000,
  });

  return checked.status === 0;
}

function findRealPython(): string | null {
  const candidates = [
    process.env.FELYRICS_TEST_PYTHON?.trim(),
    process.platform === 'win32'
      ? join(REPO, 'python', 'python', 'python.exe')
      : undefined,
    'python3',
    'python',
  ];

  return candidates.find(runsPython) ?? null;
}

function createRealVenv(interpreter: string, root: string) {
  const venvDir = join(root, 'venv');
  const created = spawnSync(interpreter, ['-m', 'venv', venvDir], {
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.equal(
    created.status,
    0,
    created.error?.message || created.stderr || created.stdout,
  );

  const venvPython =
    process.platform === 'win32'
      ? join(venvDir, 'Scripts', 'python.exe')
      : join(venvDir, 'bin', 'python');
  const sitePackagesResult = spawnSync(
    venvPython,
    ['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'],
    { encoding: 'utf8', timeout: 10_000 },
  );

  assert.equal(
    sitePackagesResult.status,
    0,
    sitePackagesResult.error?.message ||
      sitePackagesResult.stderr ||
      sitePackagesResult.stdout,
  );

  return {
    venvDir,
    venvPython,
    sitePackages: sitePackagesResult.stdout.trim(),
  };
}

const REAL_PYTHON = findRealPython();

async function activateBase(root, baseEnvironment = 'env-base') {
  const backendRoot = join(root, 'backend');
  const uvRoot = join(backendRoot, 'tools', 'uv', UV_ID);
  const uvExe = join(uvRoot, TARGET.uvExeName);
  const pythonRoot = join(backendRoot, 'tools', 'python', PYTHON_ID);
  const environmentRoot = join(backendRoot, 'envs', 'base', baseEnvironment);
  const venvDir = join(environmentRoot, 'venv');
  const venvPython = join(venvDir, TARGET.venvBinDir, TARGET.venvPythonName);

  mkdirSync(uvRoot, { recursive: true });
  mkdirSync(join(pythonRoot, 'python'), { recursive: true });
  mkdirSync(dirname(venvPython), { recursive: true });
  writeFileSync(uvExe, '');
  writeFileSync(join(pythonRoot, 'python', TARGET.venvPythonName), '');
  writeFileSync(venvPython, '');
  writeFileSync(
    join(backendRoot, 'active.json'),
    JSON.stringify({ v: 1, uv: UV_ID, baseEnvironment }),
  );
  await writeReadyMarker(
    { readyMarker: join(environmentRoot, '.ready') },
    {
      uv: '0.13.8',
      python: '3.12.16',
      imports: '',
      requirements: '',
      lockHash: 'a'.repeat(64),
      pythonAbi: 'cp312',
      pythonTool: PYTHON_ID,
      platform: 'win32-x64',
    },
  );
}

async function withRoot(fn) {
  await withTempDir('felyrics-plugin-env-', async (root) => {
    const paths = {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    };
    await activateBase(root);

    await fn({
      root,
      paths,
      envRoot: join(root, 'plugin-envs'),
    });
  });
}

function fakeRun(calls) {
  return async (exe, args) => {
    calls.push({ exe, args: [...args] });

    if (args[0] === 'venv') {
      const python = join(args[1], TARGET.venvBinDir, TARGET.venvPythonName);
      mkdirSync(dirname(python), { recursive: true });
      writeFileSync(python, '');
    }

    return { status: 0, stdout: '', stderr: '' };
  };
}

test('builds a plugin environment from the active base tools and frozen project', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const calls = [];
    const syncs = [];
    const hostBackend = join(root, 'host-backend');
    const pluginBackend = join(root, 'plugins', 'fixtures.echo', 'backend');
    const environment = await provisionPluginEnvironment({
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [hostBackend, pluginBackend],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {},
      packageSources: [
        'https://plugin-one.example/simple',
        'https://plugin-two.example/simple',
      ],
      run: fakeRun(calls),
      sync: async (options) => {
        syncs.push(options);
      },
    });
    const active = await resolveActivePlugin(environment.root, TARGET);

    assert.ok(active !== null);
    assert.equal(environment.python, active.venvPython);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], 'venv');
    assert.equal(syncs.length, 1);
    assert.equal(syncs[0].env.VIRTUAL_ENV, syncs[0].venvDir);
    assert.equal(
      syncs[0].targetPython,
      join(syncs[0].venvDir, TARGET.venvBinDir, TARGET.venvPythonName),
    );
    assert.deepEqual(syncs[0].indexes, [
      'https://plugin-one.example/simple',
      'https://plugin-two.example/simple',
    ]);
    assert.equal(
      readFileSync(join(active.sitePackages, 'felyrics.pth'), 'utf8'),
      `${resolve(hostBackend)}\n${resolve(pluginBackend)}\n`,
    );

    const marker = await readReadyMarker(active);

    assert.equal(marker?.baseEnvironment, 'env-base');
    assert.equal(marker?.pythonTool, PYTHON_ID);
    assert.equal(existsSync(join(environment.root, 'venv')), false);
  });
});

test('reuses a matching active plugin environment', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const calls = [];
    let validations = 0;
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {
        validations += 1;
      },
      run: fakeRun(calls),
      sync: async () => {},
    };

    await provisionPluginEnvironment(options);
    const afterFirst = calls.length;
    await provisionPluginEnvironment(options);

    assert.equal(calls.length, afterFirst);
    assert.equal(validations, 2);
  });
});

test('the plugin validator runs pip check and checks the callable import', async () => {
  const paths: ActivePluginPaths = {
    pluginRoot: 'C:\\plugin',
    activeManifest: { v: 1, environment: 'env-plugin' },
    environmentRoot: 'C:\\plugin\\envs\\env-plugin',
    venvDir: 'C:\\plugin\\envs\\env-plugin\\venv',
    venvPython: 'C:\\plugin\\envs\\env-plugin\\venv\\python.exe',
    sitePackages: 'C:\\plugin\\envs\\env-plugin\\venv\\Lib\\site-packages',
    readyMarker: 'C:\\plugin\\envs\\env-plugin\\.ready',
  };
  let checked;
  let imported;

  await validatePluginEnvironment(paths, {
    module: MODULE,
    attribute: ATTRIBUTE,
    uvExe: 'C:\\tools\\uv.exe',
    env: { VIRTUAL_ENV: paths.venvDir, KEEP: 'yes' },
    runUv: async (file, args, options) => {
      checked = { file, args, env: options.env };
      return { status: 0, stdout: '', stderr: '' };
    },
    runPython: async (python, args, options) => {
      imported = { python, args, env: options.env };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(checked.file, 'C:\\tools\\uv.exe');
  assert.deepEqual(checked.args, [
    'pip',
    'check',
    '--python',
    paths.venvPython,
  ]);
  assert.equal(checked.env.VIRTUAL_ENV, paths.venvDir);
  assert.equal(imported.python, paths.venvPython);
  assert.equal(imported.args[2], MODULE);
  assert.equal(imported.args[3], ATTRIBUTE);
  assert.match(
    imported.args[1],
    /getattr\(importlib\.import_module\(sys\.argv\[1\]\), sys\.argv\[2\]\).*callable/,
  );
  assert.equal(imported.env.VIRTUAL_ENV, paths.venvDir);
});

test('the plugin validator strips ambient Python environment leaks', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const leaks = {
      PYTHONPATH: join(root, 'ambient-pythonpath'),
      PYTHONHOME: join(root, 'ambient-pythonhome'),
      PYTHONUSERBASE: join(root, 'ambient-pythonuserbase'),
      VIRTUAL_ENV: join(root, 'ambient-venv'),
    };
    const previous = new Map(
      Object.keys(leaks).map((key) => [key, process.env[key]]),
    );
    let imported;

    Object.assign(process.env, leaks);

    try {
      await provisionPluginEnvironment({
        paths,
        envRoot,
        id: 'fixtures.echo',
        projectDir: PROJECT,
        importPaths: [join(root, 'host-backend')],
        tempDir: join(root, 'temp'),
        target: TARGET,
        module: MODULE,
        attribute: ATTRIBUTE,
        run: fakeRun([]),
        sync: async () => {},
        runPython: async (python, args, options) => {
          imported = { python, args, env: options.env };

          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }

    assert.ok(imported);

    for (const key of [
      'PYTHONPATH',
      'PYTHONHOME',
      'PYTHONUSERBASE',
    ]) {
      assert.equal(Object.hasOwn(imported.env, key), false);
    }

    assert.equal(
      imported.env.VIRTUAL_ENV,
      dirname(dirname(imported.python)),
    );
    assert.notEqual(imported.env.VIRTUAL_ENV, leaks.VIRTUAL_ENV);
  });
});

test.skipIf(REAL_PYTHON === null)(
  'the real plugin validator rejects ambient and invalid callables',
  async () => {
    assert.ok(REAL_PYTHON);

    await withTempDir('felyrics-plugin-real-', async (root) => {
      const venv = createRealVenv(REAL_PYTHON, root);
      const ambient = join(root, 'ambient');

      assert.equal(existsSync(join(venv.sitePackages, 'felyrics.pth')), false);

      mkdirSync(ambient);
      writeFileSync(
        join(ambient, 'fixtures_echo.py'),
        'def serve():\n    return None\n',
      );

      const previousPythonPath = process.env.PYTHONPATH;
      process.env.PYTHONPATH = ambient;

      try {
        const env = buildUvEnv({
          tempDir: join(root, 'temp'),
          cacheDir: join(root, 'cache'),
          pythonInstallDir: join(root, 'python'),
          installMirror: 'https://example.invalid/python',
          pythonBuild: 'cpython-3.12',
          packageIndex: 'https://example.invalid/simple',
        });
        assert.equal(Object.hasOwn(env, 'PYTHONPATH'), false);
        env.VIRTUAL_ENV = venv.venvDir;

        const paths: ActivePluginPaths = {
          pluginRoot: root,
          activeManifest: { v: 1, environment: 'env-real' },
          environmentRoot: join(root, 'env-real'),
          venvDir: venv.venvDir,
          venvPython: venv.venvPython,
          sitePackages: venv.sitePackages,
          readyMarker: join(root, '.ready'),
        };
        const runUv = async () => ({
          status: 0,
          stdout: '',
          stderr: '',
        });
        const validate = (module: string, attribute: string) =>
          validatePluginEnvironment(paths, {
            module,
            attribute,
            uvExe: 'unused',
            env,
            runUv,
          });
        const rejectsCallable = (module: string, attribute: string) =>
          assert.rejects(validate(module, attribute), (error) => {
            assert.equal(error.code, 'backend/unavailable');

            return true;
          });

        await rejectsCallable(MODULE, ATTRIBUTE);
        await validate('builtins', 'print');
        await rejectsCallable('sys', 'version');
        await rejectsCallable('builtins', 'missing_attribute');
      } finally {
        if (previousPythonPath === undefined) {
          delete process.env.PYTHONPATH;
        } else {
          process.env.PYTHONPATH = previousPythonPath;
        }
      }
    });
  },
  30_000,
);

test('a broken active plugin environment is rebuilt and validated', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const calls = [];
    const validateActive = true;
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async (candidate) => {
        if (
          validateActive &&
          candidate.activeManifest.environment !== 'pending'
        ) {
          assert.equal(
            existsSync(join(candidate.sitePackages, 'felyrics.pth')),
            true,
          );
        }
      },
      run: fakeRun(calls),
      sync: async () => {},
    };
    const first = await provisionPluginEnvironment(options);
    rmSync(join(first.paths.sitePackages, 'felyrics.pth'));
    options.validate = async (candidate) => {
      if (
        candidate.activeManifest.environment ===
        first.paths.activeManifest.environment
      ) {
        throw new Error('missing pth');
      }
    };

    const rebuilt = await provisionPluginEnvironment(options);

    assert.notEqual(
      rebuilt.paths.activeManifest.environment,
      first.paths.activeManifest.environment,
    );
    assert.equal(
      existsSync(join(rebuilt.paths.sitePackages, 'felyrics.pth')),
      true,
    );
    assert.ok(calls.length > 1);
  });
});

test('a missing active plugin callable triggers a fresh generation', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const calls = [];
    const imports = [];
    let brokenPython = '';
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      run: fakeRun(calls),
      sync: async () => {},
      runPython: async (python, args, runOptions) => {
        imports.push({ python, args, env: runOptions.env });

        if (python === brokenPython) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `AttributeError: module '${MODULE}' has no attribute '${ATTRIBUTE}'`,
          };
        }

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const first = await provisionPluginEnvironment(options);
    brokenPython = first.python;

    const rebuilt = await provisionPluginEnvironment(options);

    assert.notEqual(
      rebuilt.paths.activeManifest.environment,
      first.paths.activeManifest.environment,
    );
    assert.ok(calls.length > 1);
    assert.ok(imports.some((entry) => entry.python === brokenPython));

    for (const entry of imports) {
      assert.equal(entry.args[2], MODULE);
      assert.equal(entry.args[3], ATTRIBUTE);
      assert.ok(entry.env.VIRTUAL_ENV);
    }
  });
});

test('a failed candidate validation leaves the old plugin active', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {},
      run: fakeRun([]),
      sync: async () => {},
    };
    const first = await provisionPluginEnvironment(options);

    await assert.rejects(
      provisionPluginEnvironment({
        ...options,
        force: true,
        validate: async () => {
          throw new Error('candidate import failed');
        },
      }),
      /candidate import failed/,
    );
    const active = await resolveActivePlugin(first.root, TARGET);

    assert.equal(
      active?.activeManifest.environment,
      first.paths.activeManifest.environment,
    );
  });
});

test('a successful plugin switch reclaims older inactive environments', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const pluginRoot = join(envRoot, 'fixtures.echo');
    const old = join(pluginRoot, 'envs', 'env-old');
    const oldest = join(pluginRoot, 'envs', 'env-oldest');
    mkdirSync(old, { recursive: true });
    mkdirSync(oldest, { recursive: true });
    await writeReadyMarker(
      { readyMarker: join(old, '.ready') },
      {
        uv: '0.13.8',
        python: '3.12.16',
        imports: '',
        requirements: '',
        createdAt: 1,
        pythonTool: PYTHON_ID,
        baseEnvironment: 'env-base',
        pythonAbi: 'cp312',
        platform: 'win32-x64',
      },
    );
    await writeReadyMarker(
      { readyMarker: join(oldest, '.ready') },
      {
        uv: '0.13.8',
        python: '3.12.16',
        imports: '',
        requirements: '',
        createdAt: 0,
        pythonTool: PYTHON_ID,
        baseEnvironment: 'env-base',
        pythonAbi: 'cp312',
        platform: 'win32-x64',
      },
    );

    await provisionPluginEnvironment({
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {},
      run: fakeRun([]),
      sync: async () => {},
    });

    assert.equal(existsSync(old), true);
    assert.equal(existsSync(oldest), false);
  });
});

test('a forced plugin build creates a fresh generation', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const calls = [];
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: PROJECT,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {},
      run: fakeRun(calls),
      sync: async () => {},
    };
    const first = await provisionPluginEnvironment(options);
    const second = await provisionPluginEnvironment({
      ...options,
      force: true,
    });

    assert.notEqual(
      second.paths.activeManifest.environment,
      first.paths.activeManifest.environment,
    );
    assert.equal(existsSync(first.paths.environmentRoot), true);
  });
});

test('lock and base environment changes invalidate a plugin environment', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const project = join(root, 'plugin-project');
    mkdirSync(project);
    writeFileSync(join(project, 'pyproject.toml'), '[project]\n');
    writeFileSync(join(project, 'uv.lock'), 'version = 1\nrevision = 5\n');
    const calls = [];
    const options = {
      paths,
      envRoot,
      id: 'fixtures.echo',
      projectDir: project,
      importPaths: [join(root, 'host-backend')],
      tempDir: join(root, 'temp'),
      target: TARGET,
      module: MODULE,
      attribute: ATTRIBUTE,
      validate: async () => {},
      run: fakeRun(calls),
      sync: async () => {},
    };

    await provisionPluginEnvironment(options);
    const afterFirst = calls.length;
    writeFileSync(join(project, 'uv.lock'), 'version = 1\nrevision = 6\n');
    await provisionPluginEnvironment(options);

    assert.ok(calls.length > afterFirst);
    const afterLock = calls.length;
    await activateBase(root, 'env-base-two');
    await provisionPluginEnvironment(options);

    assert.ok(calls.length > afterLock);
  });
});

test('a failed plugin sync leaves no active manifest or old-layout venv', async () => {
  await withRoot(async ({ root, paths, envRoot }) => {
    const pluginRoot = join(envRoot, 'fixtures.echo');

    await assert.rejects(
      provisionPluginEnvironment({
        paths,
        envRoot,
        id: 'fixtures.echo',
        projectDir: PROJECT,
        importPaths: [join(root, 'host-backend')],
        tempDir: join(root, 'temp'),
        target: TARGET,
        module: MODULE,
        attribute: ATTRIBUTE,
        validate: async () => {},
        run: fakeRun([]),
        sync: async () => {
          throw new Error('sync failed');
        },
      }),
      /sync failed/,
    );

    assert.equal(existsSync(join(pluginRoot, 'active.json')), false);
    assert.equal(existsSync(join(pluginRoot, 'venv')), false);
    assert.deepEqual(readdirSync(join(pluginRoot, 'envs')), []);
  });
});

test('the active base is required before a plugin environment can resolve', async () => {
  await withTempDir('felyrics-plugin-env-', async (root) => {
    await assert.rejects(
      provisionPluginEnvironment({
        paths: {
          cacheDir: join(root, 'cache'),
          backendRoot: join(root, 'backend'),
        },
        envRoot: join(root, 'plugin-envs'),
        id: 'fixtures.echo',
        projectDir: PROJECT,
        importPaths: [],
        tempDir: join(root, 'temp'),
        target: TARGET,
        module: MODULE,
        attribute: ATTRIBUTE,
        validate: async () => {},
      }),
      /active base backend is not provisioned/,
    );
  });
});

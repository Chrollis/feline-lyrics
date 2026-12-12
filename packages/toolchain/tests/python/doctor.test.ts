import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  doctor,
  PTH_FILENAME,
  PYTHON_VERSION,
  resolveActiveBackend,
  UV_VERSION,
  withTempDir,
  writeReadyMarker,
} from '../../out/index.js';

const REQUIREMENTS = ['av==19.0.2', 'numpy==2.5.5'];
const PLUGIN = {
  id: 'felyrics.media',
  python: 'felyrics_media.serve:serve',
  requirements: ['av==19.0.2', 'numpy==2.5.5'],
};

async function withBackend(fn) {
  await withTempDir('felyrics-doctor-', async (root) => {
    const importsDir = join(root, 'imports');
    const toolchain = {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    };
    mkdirSync(toolchain.backendRoot, { recursive: true });
    writeFileSync(
      join(toolchain.backendRoot, 'active.json'),
      JSON.stringify({
        v: 1,
        uv: 'uv-test',
        baseEnvironment: 'env-test',
      }),
    );
    const backend = await resolveActiveBackend(toolchain.backendRoot);

    assert.ok(backend !== null);

    mkdirSync(importsDir, { recursive: true });
    mkdirSync(dirname(backend.uvExe), { recursive: true });
    mkdirSync(dirname(backend.venvPython), { recursive: true });
    writeFileSync(backend.uvExe, '');
    writeFileSync(backend.venvPython, '');
    mkdirSync(backend.sitePackages, { recursive: true });
    writeFileSync(
      join(backend.sitePackages, PTH_FILENAME),
      `${resolve(importsDir)}\n`,
    );
    await writeReadyMarker(backend, {
      uv: UV_VERSION,
      python: PYTHON_VERSION,
      imports: resolve(importsDir),
      requirements: REQUIREMENTS.join('\n'),
    });

    await fn(backend, importsDir);
  });
}

function options(importsDir, run, extra = {}) {
  return {
    run,
    requirements: REQUIREMENTS,
    importPaths: [importsDir],
    plugins: [],
    ...extra,
  };
}

function fakeRun() {
  const calls = [];
  const run = (file, args) => {
    calls.push({ file, args });

    // The dependency probe prints the missing names (none here); every other
    // call is a version or an import.
    if (args[1]?.includes('importlib.metadata')) {
      return { status: 0, output: '' };
    }

    return {
      status: 0,
      output: file.endsWith('uv.exe')
        ? `uv ${UV_VERSION} (abc)`
        : `Python ${PYTHON_VERSION}`,
    };
  };

  return { calls, run };
}

function byLabel(report, label) {
  return report.checks.find((check) => check.label === label);
}

test('fails when a declared distribution is missing', async () => {
  await withBackend(async (backend, importsDir) => {
    const { run: version } = fakeRun();
    const run = (file, args) =>
      args[1]?.includes('importlib.metadata')
        ? { status: 0, output: 'stable-ts' }
        : version(file, args);

    const report = await doctor(
      backend,
      options(importsDir, run, {
        requirements: ['stable-ts[fw]>=2'],
      }),
    );
    const dependencies = byLabel(report, 'dependencies');

    assert.equal(report.ok, false);
    assert.equal(dependencies.ok, false);
    assert.match(dependencies.detail, /missing: stable-ts/);
  });
});

test('fails the uv check when the binary is missing', async () => {
  await withBackend(async (backend, importsDir) => {
    rmSync(backend.uvExe);

    const report = await doctor(backend, options(importsDir, fakeRun().run));
    const uv = byLabel(report, 'uv');

    assert.equal(report.ok, false);
    assert.equal(uv.ok, false);
    assert.match(uv.detail, /missing/);
  });
});

test('fails when the interpreter reports another version', async () => {
  await withBackend(async (backend, importsDir) => {
    const run = () => ({ status: 0, output: 'Python 3.11.9' });

    const report = await doctor(backend, options(importsDir, run));
    const python = byLabel(report, 'python');

    assert.equal(python.ok, false);
    assert.match(python.detail, /expected 3\.12\.15/);
  });
});

test('fails when the pth points somewhere else', async () => {
  await withBackend(async (backend, importsDir) => {
    writeFileSync(join(backend.sitePackages, PTH_FILENAME), 'C:\\elsewhere\n');

    const report = await doctor(backend, options(importsDir, fakeRun().run));

    assert.equal(report.ok, false);
    assert.match(byLabel(report, 'pth').detail, /does not mention/);
  });
});

test('catches a host entry that does not import', async () => {
  await withBackend(async (backend, importsDir) => {
    const { run: base } = fakeRun();
    const run = (file, args) =>
      args[2] === 'felyrics_host.__main__'
        ? {
            status: 1,
            output: "ModuleNotFoundError: No module named 'does_not_exist'",
          }
        : base(file, args);

    const report = await doctor(backend, options(importsDir, run));
    const imported = byLabel(report, 'import');

    assert.equal(report.ok, false);
    assert.equal(imported.ok, false);
    assert.match(imported.detail, /does_not_exist/);
  });
});

test('catches a plugin entry that is not callable', async () => {
  await withBackend(async (backend, importsDir) => {
    const { run: base } = fakeRun();
    const run = (file, args) =>
      args[2] === 'felyrics_media.serve:serve'
        ? { status: 1, output: 'TypeError: serve is not callable' }
        : base(file, args);

    const report = await doctor(
      backend,
      options(importsDir, run, { plugins: [PLUGIN] }),
    );

    assert.match(
      byLabel(report, 'import felyrics.media').detail,
      /not callable/,
    );
  });
});

test('trusts the marker for the interpreter patch', async () => {
  await withBackend(async (backend, importsDir) => {
    await writeReadyMarker(backend, {
      uv: UV_VERSION,
      python: '3.12.16',
      imports: resolve(importsDir),
      requirements: REQUIREMENTS.join('\n'),
    });

    const patched = (file, args) => {
      if (args[1]?.includes('importlib.metadata')) {
        return { status: 0, output: '' };
      }

      return {
        status: 0,
        output: file.endsWith('uv.exe')
          ? `uv ${UV_VERSION} (abc)`
          : 'Python 3.12.16',
      };
    };

    const trusted = await doctor(
      backend,
      options(importsDir, patched, { pythonVersion: '3.12.16' }),
    );
    const fromMarker = await doctor(backend, options(importsDir, patched));

    assert.equal(trusted.ok, true);
    assert.equal(fromMarker.ok, true);
    assert.match(byLabel(fromMarker, 'python').detail, /3\.12\.16/);
  });
});

test('reports lock and tool identity independently of uv and patch diagnostics', async () => {
  await withBackend(async (backend, importsDir) => {
    const environment = {
      lockHash: 'a'.repeat(64),
      pythonAbi: 'cp312',
      pythonTool: 'python-3.12.16-20261124',
      platform: 'win32-x64',
    };

    await writeReadyMarker(backend, {
      uv: UV_VERSION,
      python: PYTHON_VERSION,
      imports: resolve(importsDir),
      requirements: '',
      ...environment,
    });

    const matching = await doctor(
      backend,
      options(importsDir, fakeRun().run, { environment }),
    );
    const changed = await doctor(
      backend,
      options(importsDir, fakeRun().run, {
        environment: { ...environment, lockHash: 'b'.repeat(64) },
      }),
    );

    assert.equal(byLabel(matching, 'lock').ok, true);
    assert.equal(byLabel(matching, 'python ABI').ok, true);
    assert.equal(byLabel(matching, 'python tool').ok, true);
    assert.equal(byLabel(matching, 'platform').ok, true);
    assert.equal(byLabel(changed, 'lock').ok, false);
    assert.equal(byLabel(changed, 'marker').ok, false);
    assert.equal(byLabel(changed, 'uv').ok, true);
    assert.equal(byLabel(changed, 'python').ok, true);
  });
});

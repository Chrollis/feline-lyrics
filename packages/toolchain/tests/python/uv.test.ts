import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  buildUvEnv,
  createVenv,
  DEFAULT_MIRRORS,
  downloadUv,
  installUvTool,
  installPackages,
  MIN_DOWNLOAD_BYTES,
  runUv,
  syncFrozenProject,
  TARGETS,
  ToolchainError,
  uvArchivePath,
  uvEnv,
  UV_VERSION,
  withTempDir,
} from '../../out/index.js';

// Two tiny zips built with Compress-Archive: one holds uv.exe, the other only
// hello.txt. Only the entry names matter here, not the payload.
const ZIP_WITH_UV =
  'UEsDBBQAAAAIAMhsbl2Z+4AoQgAAAEAAAAAGAAAAdXYuZXhlY2RiZmFlY+fg5OLm4eXjFxAUEhYRFROXkJSSlpGVk1dQVFJWUVVT19DU0tbR1dM3MDQyNjE1M7ewtLK2sbWzdwAAUEsBAhQAFAAAAAgAyGxuXZn7gChCAAAAQAAAAAYAAAAAAAAAAAAAAAAAAAAAAHV2LmV4ZVBLBQYAAAAAAQABADQAAABmAAAAAAA=';
const ZIP_WITHOUT_UV =
  'UEsDBBQAAAAIAMhsbl2sKpPYBAAAAAIAAAAJAAAAaGVsbG8udHh0y8gEAFBLAQIUABQAAAAIAMhsbl2sKpPYBAAAAAIAAAAJAAAAAAAAAAAAAAAAAAAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAAKwAAAAAA';

const target = TARGETS['win32-x64'];

async function withRoot(fn) {
  await withTempDir('felyrics-uv-', async (root) => {
    const ctx = {
      paths: {
        cacheDir: join(root, 'cache'),
        backendRoot: join(root, 'backend'),
      },
      tempDir: join(root, 'tmp'),
    };

    await fn(ctx);
  });
}

function fakeRun({ status = 0, stdout = '', stderr = '' } = {}) {
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    return { status, stdout, stderr };
  };

  return { calls, run };
}

function zipResponse(base64) {
  const bytes = Buffer.from(base64, 'base64');

  return new Response(new Uint8Array(bytes), {
    headers: { 'content-length': String(bytes.byteLength) },
  });
}

function seedUv(root, version) {
  const directory = join(root, 'tools', 'uv', `uv-${version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, target.uvExeName), '');
}

function stagingEntries(directory) {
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

test('installs uv into an immutable version directory', async () => {
  await withRoot(async (ctx) => {
    const installed = await installUvTool({
      paths: ctx.paths,
      target,
      fetchImpl: async () => zipResponse(ZIP_WITH_UV),
      readVersion: async () => '0.13.8',
    });
    const toolsRoot = join(ctx.paths.backendRoot, 'tools', 'uv');

    assert.equal(installed.id, 'uv-0.13.8');
    assert.equal(installed.root, join(toolsRoot, 'uv-0.13.8'));
    assert.equal(installed.uvExe, join(installed.root, target.uvExeName));
    assert.equal(installed.version, '0.13.8');
    assert.equal(existsSync(installed.uvExe), true);
    assert.deepEqual(stagingEntries(toolsRoot), []);
  });
});

test('does not reuse an older immutable uv when the pinned version is missing', async () => {
  await withRoot(async (ctx) => {
    seedUv(ctx.paths.backendRoot, '0.13.7');
    let downloads = 0;

    const installed = await installUvTool({
      paths: ctx.paths,
      target,
      fetchImpl: async () => {
        downloads += 1;
        return zipResponse(ZIP_WITH_UV);
      },
      readVersion: async (exe) =>
        exe.includes('uv-0.13.7') ? '0.13.7' : UV_VERSION,
    });

    assert.equal(downloads, 1);
    assert.equal(installed.id, `uv-${UV_VERSION}`);
    assert.equal(
      existsSync(
        join(
          ctx.paths.backendRoot,
          'tools',
          'uv',
          'uv-0.13.7',
          target.uvExeName,
        ),
      ),
      true,
    );
  });
});

test('reuses only the pinned uv when several immutable versions exist', async () => {
  await withRoot(async (ctx) => {
    seedUv(ctx.paths.backendRoot, '0.13.7');
    seedUv(ctx.paths.backendRoot, UV_VERSION);
    let downloads = 0;

    const options = {
      paths: ctx.paths,
      target,
      fetchImpl: async () => {
        downloads += 1;
        return zipResponse(ZIP_WITH_UV);
      },
      readVersion: async (exe) =>
        exe.includes('uv-0.13.7') ? '0.13.7' : UV_VERSION,
    };
    const installed = await installUvTool(options);
    const reused = await installUvTool(options);

    assert.equal(downloads, 0);
    assert.equal(installed.id, `uv-${UV_VERSION}`);
    assert.equal(installed.version, UV_VERSION);
    assert.deepEqual(reused, installed);
    assert.deepEqual(
      stagingEntries(join(ctx.paths.backendRoot, 'tools', 'uv')),
      [],
    );
  });
});

test('runs the verified frozen sync command against the candidate venv', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'felyrics-sync-'));
  const seen = [];

  try {
    await syncFrozenProject({
      uvExe: 'C:\\tools\\uv.exe',
      projectDir: 'C:\\project',
      targetPython: 'C:\\candidate\\venv\\Scripts\\python.exe',
      venvDir: 'C:\\candidate\\venv',
      tempDir,
      env: { KEEP: 'yes', VIRTUAL_ENV: 'wrong' },
      run: async (file, args, options) => {
        seen.push({ file, args, options });

        if (args[0] === 'export') {
          writeFileSync(args.at(-1)!, 'hashes==1 --hash=sha256:abc\n');
        } else {
          assert.match(readFileSync(args.at(-1)!, 'utf8'), /--hash=/);
        }

        return { status: 0, stdout: '', stderr: '' };
      },
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(seen.length, 2);
  assert.equal(seen[0].file, 'C:\\tools\\uv.exe');
  assert.deepEqual(seen[0].args.slice(0, -1), [
    'export',
    '--frozen',
    '--no-header',
    '--format',
    'requirements.txt',
    '--no-emit-project',
    '--project',
    'C:\\project',
    '-o',
  ]);
  assert.equal(seen[0].options.env.VIRTUAL_ENV, 'C:\\candidate\\venv');
  assert.equal(seen[0].options.env.KEEP, 'yes');
  assert.equal(seen[0].options.env.TEMP, tempDir);
  assert.deepEqual(seen[1].args, [
    'pip',
    'install',
    '--python',
    'C:\\candidate\\venv\\Scripts\\python.exe',
    '--require-hashes',
    '--no-deps',
    '--index-url',
    DEFAULT_MIRRORS.packages[0],
    '-r',
    seen[0].args.at(-1),
  ]);
  assert.equal(seen[1].options.env.TEMP, tempDir);
  assert.equal(seen[1].options.env.TMP, tempDir);
  assert.equal(seen[1].options.env.TMPDIR, tempDir);
});

test('frozen sync falls back through explicit package indexes in order', async () => {
  const indexes = [];
  const tempDir = mkdtempSync(join(tmpdir(), 'felyrics-sync-'));

  try {
    await syncFrozenProject({
      uvExe: 'uv.exe',
      projectDir: 'project',
      targetPython: 'venv\\Scripts\\python.exe',
      venvDir: 'venv',
      tempDir,
      indexes: ['https://one.example/simple', 'https://two.example/simple'],
      run: async (_file, args, options) => {
        if (args[0] === 'export') {
          writeFileSync(args.at(-1)!, 'hashes==1 --hash=sha256:abc\n');
          return { status: 0, stdout: '', stderr: '' };
        }

        indexes.push(options.env.UV_DEFAULT_INDEX);

        return options.env.UV_DEFAULT_INDEX?.includes('one.example')
          ? { status: 1, stdout: '', stderr: 'first failed' }
          : { status: 0, stdout: '', stderr: '' };
      },
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.deepEqual(indexes, [
    'https://one.example/simple',
    'https://two.example/simple',
  ]);
});

test('frozen sync preserves the last failure and never substitutes an empty source list', async () => {
  let failedCalls = 0;
  const tempDir = mkdtempSync(join(tmpdir(), 'felyrics-sync-'));

  try {
    await assert.rejects(
      syncFrozenProject({
        uvExe: 'uv.exe',
        projectDir: 'project',
        targetPython: 'venv\\Scripts\\python.exe',
        venvDir: 'venv',
        tempDir,
        indexes: ['https://one.example/simple', 'https://two.example/simple'],
        run: async (_file, args) => {
          if (args[0] === 'export') {
            writeFileSync(args.at(-1)!, 'hashes==1 --hash=sha256:abc\n');
            return { status: 0, stdout: '', stderr: '' };
          }

          failedCalls += 1;
          return {
            status: 2,
            stdout: '',
            stderr: failedCalls === 1 ? 'first failure' : 'last failure',
          };
        },
      }),
      (error) =>
        error.code === 'uv/packages-failed' &&
        error.message.includes('last failure'),
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  assert.equal(failedCalls, 2);

  let calls = 0;

  await assert.rejects(
    syncFrozenProject({
      uvExe: 'uv.exe',
      projectDir: 'project',
      targetPython: 'venv\\Scripts\\python.exe',
      venvDir: 'venv',
      tempDir: join(tmpdir(), 'felyrics-empty-sync'),
      indexes: [],
      run: async () => {
        calls += 1;
        return { status: 0, stdout: '', stderr: '' };
      },
    }),
    (error) => error.code === 'uv/packages-failed',
  );
  assert.equal(calls, 0);
});

test('a partial uv extraction leaves no visible version directory', async () => {
  await withRoot(async (ctx) => {
    await assert.rejects(
      installUvTool({
        paths: ctx.paths,
        target,
        fetchImpl: async () => zipResponse(ZIP_WITHOUT_UV),
        readVersion: async () => '0.13.8',
      }),
      (error) => error.code === 'uv/missing-binary',
    );

    const toolsRoot = join(ctx.paths.backendRoot, 'tools', 'uv');
    assert.deepEqual(readdirSync(toolsRoot), []);
    assert.deepEqual(stagingEntries(toolsRoot), []);
  });
});

test('a bad uv version leaves no visible version directory', async () => {
  await withRoot(async (ctx) => {
    await assert.rejects(
      installUvTool({
        paths: ctx.paths,
        target,
        fetchImpl: async () => zipResponse(ZIP_WITH_UV),
        readVersion: async () => 'bad version',
      }),
      (error) => error.code === 'uv/install-failed',
    );

    const toolsRoot = join(ctx.paths.backendRoot, 'tools', 'uv');
    assert.deepEqual(readdirSync(toolsRoot), []);
    assert.deepEqual(stagingEntries(toolsRoot), []);
  });
});

test('a failed uv commit leaves no visible version directory', async () => {
  await withRoot(async (ctx) => {
    await assert.rejects(
      installUvTool({
        paths: ctx.paths,
        target,
        fetchImpl: async () => zipResponse(ZIP_WITH_UV),
        readVersion: async () => '0.13.8',
        commitDirectory: async () => {
          throw new Error('commit failed');
        },
      }),
      /commit failed/,
    );

    const toolsRoot = join(ctx.paths.backendRoot, 'tools', 'uv');
    assert.deepEqual(readdirSync(toolsRoot), []);
    assert.deepEqual(stagingEntries(toolsRoot), []);
  });
});

test('points uv at the backend, the shared cache and the mirrors', () => {
  const root = join(tmpdir(), 'felyrics-uv-env');
  const ctx = {
    paths: {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    },
    tempDir: join(root, 'tmp'),
  };
  const env = uvEnv(ctx);

  assert.equal(env.UV_CACHE_DIR, join(root, 'cache', 'uv'));
  assert.equal(env.UV_PYTHON_INSTALL_DIR, join(root, 'backend', 'python'));
  assert.equal(env.UV_NO_CONFIG, '1');
  assert.equal(env.UV_PYTHON_PREFERENCE, 'only-managed');
  assert.equal(env.UV_PYTHON_DOWNLOADS, 'manual');
  assert.match(env.UV_PYTHON_INSTALL_MIRROR, /github\.com/);
  assert.match(env.UV_DEFAULT_INDEX, /pypi\.org/);
  assert.equal(env.TEMP, join(root, 'tmp'));
});

test('drops inherited uv, pip and python settings', () => {
  const env = buildUvEnv(
    {
      tempDir: 'temp',
      cacheDir: 'cache',
      pythonInstallDir: 'python',
      installMirror: 'mirror',
      pythonBuild: '20261021',
      packageIndex: 'index',
    },
    {
      PATH: 'keep',
      UV_PYTHON_INSTALL_DIR: 'evil',
      UV_CACHE_DIR: 'evil',
      PIP_INDEX_URL: 'evil',
      PYTHONPATH: 'evil',
      VIRTUAL_ENV: 'evil',
    },
  );

  assert.equal(env.PATH, 'keep');
  assert.equal(env.UV_PYTHON_INSTALL_DIR, 'python');
  assert.equal(env.UV_CACHE_DIR, 'cache');
  assert.equal(env.UV_PYTHON_CPYTHON_BUILD, '20261021');
  assert.equal('PYTHONPATH' in env, false);
  assert.equal('VIRTUAL_ENV' in env, false);
  assert.equal('PIP_INDEX_URL' in env, false);
});

test('reports a failed venv rebuild', async () => {
  await withRoot(async (ctx) => {
    const { run } = fakeRun({ status: 2, stderr: 'error: no interpreter' });

    const python = join(ctx.paths.backendRoot, 'python', 'python.exe');

    await assert.rejects(createVenv({ ...ctx, run }, python), (error) => {
      assert.equal(error.code, 'uv/venv-failed');
      assert.equal(error.context.status, 2);

      return true;
    });
  });
});

test('reports a failed package install', async () => {
  await withRoot(async (ctx) => {
    const { run } = fakeRun({ status: 1, stderr: 'error: no solution' });

    await assert.rejects(installPackages({ ...ctx, run }, ['av']), (error) => {
      assert.equal(error.code, 'uv/packages-failed');
      assert.equal(error.context.command, 'uv pip install');

      return true;
    });
  });
});

test('reports the last index when every package index fails', async () => {
  await withRoot(async (ctx) => {
    const { calls, run } = fakeRun({ status: 1, stderr: 'error: no solution' });

    await assert.rejects(
      installPackages({ ...ctx, run }, ['av'], {
        indexes: ['https://one.example/simple', 'https://two.example/simple'],
      }),
      (error) => error.code === 'uv/packages-failed',
    );

    assert.equal(calls.length, 2);

    const urls = [];

    const uvExe = await downloadUv(ctx, target, {
      sources: ['https://one.invalid/{asset}', 'https://two.invalid/{asset}'],
      fetchImpl: async (url) => {
        urls.push(String(url));

        return String(url).includes('one.invalid')
          ? new Response('', { status: 404 })
          : zipResponse(ZIP_WITH_UV);
      },
    });

    assert.equal(urls.length, 2);
    assert.match(urls[0], /one\.invalid/);
    assert.match(urls[1], /two\.invalid/);
    assert.ok(existsSync(uvExe));
  });

  await withRoot(async (ctx) => {
    await assert.rejects(
      downloadUv(ctx, target, {
        sources: ['https://one.invalid/{asset}', 'https://two.invalid/{asset}'],
        fetchImpl: async () => new Response('', { status: 404 }),
      }),
      (error) => error.code === 'download/failed',
    );
  });
});

test('keeps each uv version in its own cache directory', () => {
  assert.equal(
    uvArchivePath('cache', target),
    join(resolve('cache'), 'downloads', 'uv', '0.13.8', target.uvFilename),
  );
});

test('refuses a target it cannot unpack', async () => {
  await withRoot(async (ctx) => {
    await assert.rejects(
      downloadUv(ctx, TARGETS['darwin-x64']),
      (error) => error.code === 'target/unsupported',
    );
  });
});

test('reports an archive that does not contain uv.exe', async () => {
  await withRoot(async (ctx) => {
    await assert.rejects(
      downloadUv(ctx, target, {
        fetchImpl: async () => zipResponse(ZIP_WITHOUT_UV),
      }),
      (error) => error.code === 'uv/missing-binary',
    );
  });
});

test('re-fetches a cached archive that turns out to be damaged', async () => {
  await withRoot(async (ctx) => {
    const archive = uvArchivePath(ctx.paths.cacheDir, target);

    // Big enough to pass the size check, and not a zip: the unpack is the first
    // place that can tell the difference, so the cache has to heal itself here.
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, Buffer.alloc(MIN_DOWNLOAD_BYTES, 0x7a));

    let calls = 0;

    const uvExe = await downloadUv(ctx, target, {
      fetchImpl: async () => {
        calls += 1;

        return zipResponse(ZIP_WITH_UV);
      },
    });

    assert.equal(calls, 1);
    assert.ok(existsSync(uvExe));
    assert.ok(statSync(archive).size < MIN_DOWNLOAD_BYTES);
  });
});

test('decodes a character split across two chunks', async () => {
  // Writes the three bytes of U+4E2D as 0xE4 then 0xB8 0xAD, so the character
  // straddles two chunks on purpose.
  const script =
    'process.stdout.write(Buffer.from([0xe4]));' +
    'process.stdout.write(Buffer.from([0xb8,0xad]));';
  const chunks = [];

  const result = await runUv(process.execPath, ['-e', script], {
    env: process.env,
    onOutput: (chunk, stream) => {
      if (stream === 'stdout') chunks.push(chunk);
    },
  });

  assert.equal(result.status, 0);
  assert.equal(chunks.join(''), '中');
  assert.doesNotMatch(chunks.join(''), /\ufffd/);
});

test(
  'cancels the child when the abort signal fires',
  { timeout: 15_000 },
  async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runUv(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { env: process.env, signal: controller.signal },
    );
    const abort = setTimeout(() => controller.abort(), 100);

    try {
      const result = await pending;
      const elapsed = Date.now() - started;

      assert.equal(result.status, null);
      assert.ok(
        elapsed < 5_000,
        `the child was not killed promptly (${elapsed} ms)`,
      );
    } finally {
      clearTimeout(abort);
    }
  },
);

test('leaves a spawn failure as the native error', async () => {
  await assert.rejects(
    runUv(join(tmpdir(), 'definitely-missing-uv.exe'), [], {
      env: process.env,
    }),
    (error) => !(error instanceof ToolchainError),
  );
});

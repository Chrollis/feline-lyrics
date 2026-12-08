import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import {
  buildUvEnv,
  createVenv,
  downloadUv,
  installPackages,
  MIN_DOWNLOAD_BYTES,
  runUv,
  TARGETS,
  ToolchainError,
  uvArchivePath,
  uvEnv,
} from '../../out/index.js';

// Two tiny zips built with Compress-Archive: one holds uv.exe, the other only
// hello.txt. Only the entry names matter here, not the payload.
const ZIP_WITH_UV =
  'UEsDBBQAAAAIAMhsbl2Z+4AoQgAAAEAAAAAGAAAAdXYuZXhlY2RiZmFlY+fg5OLm4eXjFxAUEhYRFROXkJSSlpGVk1dQVFJWUVVT19DU0tbR1dM3MDQyNjE1M7ewtLK2sbWzdwAAUEsBAhQAFAAAAAgAyGxuXZn7gChCAAAAQAAAAAYAAAAAAAAAAAAAAAAAAAAAAHV2LmV4ZVBLBQYAAAAAAQABADQAAABmAAAAAAA=';
const ZIP_WITHOUT_UV =
  'UEsDBBQAAAAIAMhsbl2sKpPYBAAAAAIAAAAJAAAAaGVsbG8udHh0y8gEAFBLAQIUABQAAAAIAMhsbl2sKpPYBAAAAAIAAAAJAAAAAAAAAAAAAAAAAAAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAAKwAAAAAA';

const target = TARGETS['win32-x64'];

async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'felyrics-uv-'));
  const ctx = {
    paths: {
      cacheDir: join(root, 'cache'),
      backendRoot: join(root, 'backend'),
    },
    tempDir: join(root, 'tmp'),
  };

  try {
    await fn(ctx);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test('does nothing when there are no requirements', async () => {
  await withRoot(async (ctx) => {
    const { calls, run } = fakeRun();

    await installPackages({ ...ctx, run }, []);

    assert.equal(calls.length, 0);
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

test('falls through the uv sources and reports the last one when every source fails', async () => {
  await withRoot(async (ctx) => {
    const urls = [];

    const uvExe = await downloadUv(ctx, target, {
      sources: [
        'https://one.invalid/{asset}',
        'https://two.invalid/{asset}',
      ],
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

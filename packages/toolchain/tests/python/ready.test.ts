import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  backendPaths,
  environmentId,
  isReady,
  markerMatches,
  readReadyMarker,
  withTempDir,
  writeReadyMarker,
} from '../../out/index.js';

const MARKER = {
  uv: '0.13.8',
  python: '3.12.15',
  imports: 'C:\\app\\imports',
  requirements: 'av==19.0.2\nnumpy==2.5.5',
};

test('uv and python patch changes affect readiness, not environment identity', () => {
  const fingerprint = {
    format: 1 as const,
    pythonAbi: 'cp312',
    platform: 'win32-x64',
    lockHash: 'a'.repeat(64),
    importPaths: [resolve('imports')],
  };
  const identity = environmentId(fingerprint);
  const marker = {
    ...MARKER,
    imports: fingerprint.importPaths.join('\n'),
    requirements: '',
  };

  assert.equal(environmentId(fingerprint), identity);
  assert.equal(markerMatches(marker, marker), true);
  assert.equal(markerMatches({ ...marker, uv: '0.13.9' }, marker), false);
  assert.equal(markerMatches({ ...marker, python: '3.12.16' }, marker), false);
});

async function withBackend(fn) {
  await withTempDir('felyrics-ready-', async (dir) => {
    const paths = backendPaths(dir);

    mkdirSync(join(dir, 'uv'), { recursive: true });
    mkdirSync(join(dir, 'venv', 'Scripts'), { recursive: true });
    writeFileSync(join(dir, 'uv', 'uv.exe'), '');
    writeFileSync(join(dir, 'venv', 'Scripts', 'python.exe'), '');

    await fn(paths, dir);
  });
}

function assertNoStagingResidue(directory) {
  assert.deepEqual(
    readdirSync(directory).filter((entry) =>
      entry.startsWith('.felyrics-stage-'),
    ),
    [],
  );
}

test('treats a missing marker as not ready', async () => {
  await withBackend(async (paths) => {
    assert.equal(await readReadyMarker(paths), null);
    assert.equal(await isReady(paths, MARKER), false);
  });
});

test('treats a corrupt marker as not ready', async () => {
  await withBackend(async (paths, dir) => {
    writeFileSync(paths.readyMarker, '{"uv":');

    assert.equal(await readReadyMarker(paths), null);
    assert.equal(await isReady(paths, MARKER), false);
    assertNoStagingResidue(dir);
  });
});

test('rejects a backend whose venv was deleted', async () => {
  await withBackend(async (paths, dir) => {
    await writeReadyMarker(paths, MARKER);
    assert.equal(
      readFileSync(paths.readyMarker, 'utf8'),
      `${JSON.stringify(MARKER, null, 2)}\n`,
    );
    assertNoStagingResidue(dir);

    rmSync(join(dir, 'venv', 'Scripts', 'python.exe'), { force: true });

    assert.equal(await isReady(paths, MARKER), false);
  });
});

test('an empty expected python accepts the patch the install picked', async () => {
  await withBackend(async (paths) => {
    const replaced = { ...MARKER, python: '3.12.16' };

    writeFileSync(paths.readyMarker, 'old marker');
    await writeReadyMarker(paths, replaced);
    assert.equal(
      readFileSync(paths.readyMarker, 'utf8'),
      `${JSON.stringify(replaced, null, 2)}\n`,
    );
    assertNoStagingResidue(dirname(paths.readyMarker));

    assert.equal(await isReady(paths, { ...MARKER, python: '' }), true);
    assert.equal(await isReady(paths, MARKER), false);
  });
});

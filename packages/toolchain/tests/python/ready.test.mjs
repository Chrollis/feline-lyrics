import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  backendPaths,
  isReady,
  readReadyMarker,
  writeReadyMarker,
} from '../../out/index.js';

const MARKER = {
  uv: '0.13.8',
  python: '3.12.15',
  imports: 'C:\\app\\imports',
  requirements: 'av==19.0.2\nnumpy==2.5.5',
};

async function withBackend(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'felyrics-ready-'));

  try {
    const paths = backendPaths(dir);

    mkdirSync(join(dir, 'uv'), { recursive: true });
    mkdirSync(join(dir, 'venv', 'Scripts'), { recursive: true });
    writeFileSync(join(dir, 'uv', 'uv.exe'), '');
    writeFileSync(join(dir, 'venv', 'Scripts', 'python.exe'), '');

    await fn(paths, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('treats a missing marker as not ready', async () => {
  await withBackend(async (paths) => {
    assert.equal(await readReadyMarker(paths), null);
    assert.equal(await isReady(paths, MARKER), false);
  });
});

test('treats a corrupt marker as not ready', async () => {
  await withBackend(async (paths) => {
    writeFileSync(paths.readyMarker, '{"uv":');

    assert.equal(await readReadyMarker(paths), null);
    assert.equal(await isReady(paths, MARKER), false);
  });
});

test('rejects a backend whose venv was deleted', async () => {
  await withBackend(async (paths, dir) => {
    await writeReadyMarker(paths, MARKER);

    rmSync(join(dir, 'venv', 'Scripts', 'python.exe'), { force: true });

    assert.equal(await isReady(paths, MARKER), false);
  });
});

test('an empty expected python accepts the patch the install picked', async () => {
  await withBackend(async (paths) => {
    await writeReadyMarker(paths, { ...MARKER, python: '3.12.16' });

    assert.equal(
      await isReady(paths, { ...MARKER, python: '' }),
      true,
    );
    assert.equal(await isReady(paths, MARKER), false);
  });
});

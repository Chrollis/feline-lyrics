import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

import { mirrorConfigDocument, mirrorConfigPath } from '@felyrics/toolchain';

import { loadOrCreateMirrorConfig } from '../../../src/main/launch/mirror-config.ts';

async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'felyrics-mirrors-'));

  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function stagingEntries(root) {
  return readdirSync(root).filter((entry) =>
    entry.startsWith('.felyrics-stage-'),
  );
}

test('writes the built-in document on the first run', async () => {
  await withRoot(async (root) => {
    const mirrors = await loadOrCreateMirrorConfig(root);

    assert.deepEqual(mirrors.packages, ['https://pypi.org/simple']);
    assert.match(mirrors.uv[0], /astral-sh\/uv/);

    const text = readFileSync(mirrorConfigPath(root), 'utf8');

    assert.equal(text, mirrorConfigDocument());
    assert.deepEqual(stagingEntries(root), []);
  });
});

test('reads a configuration saved with a BOM', async () => {
  await withRoot(async (root) => {
    await loadOrCreateMirrorConfig(root);

    const path = mirrorConfigPath(root);
    const config = JSON.parse(readFileSync(path, 'utf8'));

    config.sources.packages = ['https://mirror.example/simple'];
    const saved = `\uFEFF${JSON.stringify(config)}`;
    writeFileSync(path, saved, 'utf8');

    const mirrors = await loadOrCreateMirrorConfig(root);

    assert.deepEqual(mirrors.packages, ['https://mirror.example/simple']);
    assert.equal(readFileSync(path, 'utf8'), saved);
    assert.deepEqual(stagingEntries(root), []);
  });
});

test('rejects a configuration that is not valid JSON', async () => {
  await withRoot(async (root) => {
    await loadOrCreateMirrorConfig(root);

    writeFileSync(mirrorConfigPath(root), '{', 'utf8');

    await assert.rejects(
      loadOrCreateMirrorConfig(root),
      (error) => error.code === 'mirrors/invalid',
    );
    assert.deepEqual(stagingEntries(root), []);
  });
});

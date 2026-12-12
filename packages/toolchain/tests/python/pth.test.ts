import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'vitest';

import { backendPaths, PTH_FILENAME, writePth } from '../../out/index.js';

async function withBackend(fn) {
  const root = mkdtempSync(join(tmpdir(), 'felyrics-pth-'));
  const backend = backendPaths(join(root, 'backend'));

  try {
    return await fn(backend, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertNoStagingResidue(directory) {
  assert.deepEqual(
    readdirSync(directory).filter((entry) =>
      entry.startsWith('.felyrics-stage-'),
    ),
    [],
  );
}

test('writes one absolute line per import directory', async () => {
  await withBackend(async (backend, root) => {
    const host = join(root, 'packages', 'host', 'backend');
    const plugin = join(root, 'plugins', 'felyrics.media', 'backend');
    const relative = 'packages/relative/backend';
    const file = await writePth(backend, [host, plugin, relative]);

    assert.equal(file, join(backend.sitePackages, PTH_FILENAME));
    assert.equal(
      readFileSync(file, 'utf8'),
      `${resolve(host)}\n${resolve(plugin)}\n${resolve(relative)}\n`,
    );
    assertNoStagingResidue(backend.sitePackages);
  });
});
test('creates site-packages when the venv has none yet', async () => {
  await withBackend(async (backend, root) => {
    assert.equal(existsSync(backend.sitePackages), false);

    await writePth(backend, [join(root, 'packages', 'host', 'backend')]);

    assert.equal(existsSync(backend.sitePackages), true);
    assertNoStagingResidue(backend.sitePackages);
  });
});

test('replaces an existing pth file', async () => {
  await withBackend(async (backend, root) => {
    const file = join(backend.sitePackages, PTH_FILENAME);
    const host = join(root, 'packages', 'host', 'backend');
    const plugin = join(root, 'plugins', 'felyrics.media', 'backend');

    await writePth(backend, [host]);
    writeFileSync(file, 'old value\n', 'utf8');

    await writePth(backend, [host, plugin]);

    assert.equal(
      readFileSync(file, 'utf8'),
      `${resolve(host)}\n${resolve(plugin)}\n`,
    );
    assertNoStagingResidue(backend.sitePackages);
  });
});

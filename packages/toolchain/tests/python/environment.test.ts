import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  BACKEND_LAYOUT_VERSION,
  environmentId,
  isVersionId,
  parseActiveBackendManifest,
  parseActivePluginManifest,
  readProjectLock,
  withTempDir,
  type EnvironmentFingerprintInput,
} from '../../out/index.js';

const fingerprint: EnvironmentFingerprintInput = {
  format: BACKEND_LAYOUT_VERSION,
  pythonAbi: 'cp312',
  platform: 'win32-x64',
  lockHash: 'a'.repeat(64),
  importPaths: [resolve('imports', 'one'), resolve('imports', 'two')],
};

function rejectsProtocol(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'EnvironmentProtocolError');
    assert.match(error.message, pattern);
    return true;
  });
}

test('same semantic inputs produce the same environment id', () => {
  const first = environmentId(fingerprint);
  const second = environmentId({ ...fingerprint });

  assert.equal(first, second);
  assert.match(first, /^env-[a-f0-9]{64}$/);
});

test('import order, duplicates and normalization do not change the id', () => {
  const first = resolve('imports', 'one');
  const second = resolve('imports', 'two');
  const equivalent: EnvironmentFingerprintInput = {
    ...fingerprint,
    importPaths: [
      second,
      first,
      second,
      resolve('imports', 'nested', '..', 'one'),
    ],
  };

  assert.equal(
    environmentId(fingerprint),
    environmentId({
      ...equivalent,
      importPaths: [...equivalent.importPaths].reverse(),
    }),
  );
});

test('each fingerprint input changes the environment id', () => {
  const ids = new Set([
    environmentId(fingerprint),
    environmentId({ ...fingerprint, pythonAbi: 'cp313' }),
    environmentId({ ...fingerprint, platform: 'linux-x64' }),
    environmentId({ ...fingerprint, lockHash: 'b'.repeat(64) }),
    environmentId({
      ...fingerprint,
      importPaths: [...fingerprint.importPaths, resolve('imports', 'three')],
    }),
    environmentId({
      ...fingerprint,
      baseEnvironmentId: 'env-base-one',
    }),
  ]);

  assert.equal(ids.size, 6);
});

test('hashes the frozen lock as raw bytes', async () => {
  const fixture = join(import.meta.dirname, '..', 'fixtures', 'frozen-project');
  const lock = await readFile(join(fixture, 'uv.lock'));
  const project = await readProjectLock(fixture);

  assert.equal(
    project.lockHash,
    createHash('sha256').update(lock).digest('hex'),
  );

  await withTempDir('felyrics-project-', async (root) => {
    await writeFile(join(root, 'pyproject.toml'), '[project]\n');
    await writeFile(
      join(root, 'uv.lock'),
      Buffer.concat([Buffer.from('version = 1\n'), Buffer.from([0, 1, 2])]),
    );
    const changed = await readProjectLock(root);

    assert.notEqual(project.lockHash, changed.lockHash);
    assert.notEqual(
      environmentId({ ...fingerprint, lockHash: project.lockHash }),
      environmentId({ ...fingerprint, lockHash: changed.lockHash }),
    );
  });
});

test('version ids are safe single path segments', () => {
  for (const value of [
    'uv-0.13.8',
    'cp312',
    'a.b_c+d',
    'A0',
    'a'.repeat(128),
  ]) {
    assert.equal(isVersionId(value), true, value);
  }

  for (const value of [
    '',
    '.',
    '..',
    '../escape',
    'a/b',
    'a\\b',
    '-leading',
    '_leading',
    '.hidden',
    'has space',
    'caf\u00e9',
    'line\nbreak',
    'line\n',
    'a'.repeat(129),
  ]) {
    assert.equal(isVersionId(value), false, JSON.stringify(value));
  }

  for (const value of [null, 1, {}, []]) {
    assert.equal(isVersionId(value), false);
  }
});

test('parses a valid frozen active backend manifest', () => {
  const value = Object.freeze({
    v: 1 as const,
    uv: 'uv-0.13.8',
    baseEnvironment: 'env-cp312',
  });

  assert.deepEqual(parseActiveBackendManifest(value), {
    v: 1,
    uv: 'uv-0.13.8',
    baseEnvironment: 'env-cp312',
  });
});

test('rejects invalid active backend manifests', () => {
  const valid = { v: 1, uv: 'uv-1', baseEnvironment: 'env-1' };

  for (const value of [null, [], new Date(), 'manifest', 1]) {
    rejectsProtocol(
      () => parseActiveBackendManifest(value),
      /must be a plain object/,
    );
  }

  rejectsProtocol(
    () => parseActiveBackendManifest({ ...valid, v: 2 }),
    /v must be 1/,
  );
  rejectsProtocol(
    () => parseActiveBackendManifest({ ...valid, uv: '../uv' }),
    /uv must be a valid version id/,
  );
  rejectsProtocol(
    () => parseActiveBackendManifest({ ...valid, baseEnvironment: 'env/1' }),
    /baseEnvironment must be a valid version id/,
  );
  rejectsProtocol(
    () => parseActiveBackendManifest({ ...valid, extra: true }),
    /unknown key extra/,
  );
});

test('parses active plugin manifests strictly', () => {
  assert.deepEqual(
    parseActivePluginManifest({ v: 1, environment: 'env-plugin-one' }),
    { v: 1, environment: 'env-plugin-one' },
  );

  for (const value of [
    null,
    { v: 2, environment: 'env-plugin-one' },
    { v: 1, environment: '../escape' },
    { v: 1, environment: 'env-plugin-one', extra: true },
  ]) {
    rejectsProtocol(
      () => parseActivePluginManifest(value),
      /active plugin manifest/,
    );
  }
});

test('rejects unsafe ABI and platform tokens', () => {
  for (const field of ['pythonAbi', 'platform'] as const) {
    for (const value of ['', '../cp312', 'cp312/..', 'cp 312', 'cp312\n']) {
      rejectsProtocol(
        () => environmentId({ ...fingerprint, [field]: value }),
        /must be a safe ASCII token/,
      );
    }
  }
});

test('rejects malformed lock hashes', () => {
  for (const lockHash of [
    '',
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(64),
    'g'.repeat(64),
    `${'a'.repeat(63)}\n`,
    `${'a'.repeat(64)}\n`,
  ]) {
    rejectsProtocol(
      () => environmentId({ ...fingerprint, lockHash }),
      /exactly 64 lowercase hex/,
    );
  }
});

test('rejects relative import paths', () => {
  for (const importPaths of [
    ['relative/path'],
    [...fingerprint.importPaths, 'relative/path'],
  ]) {
    rejectsProtocol(
      () => environmentId({ ...fingerprint, importPaths }),
      /must be absolute paths/,
    );
  }
});

test('rejects unsupported formats and extra identity inputs', () => {
  rejectsProtocol(
    () =>
      environmentId({
        ...fingerprint,
        format: 2,
      } as unknown as EnvironmentFingerprintInput),
    /format must be 1/,
  );
  rejectsProtocol(
    () =>
      environmentId({
        ...fingerprint,
        uv: 'uv-0.13.8',
      } as unknown as EnvironmentFingerprintInput),
    /unknown key uv/,
  );
  rejectsProtocol(
    () =>
      environmentId({
        ...fingerprint,
        python: '3.12.16',
      } as unknown as EnvironmentFingerprintInput),
    /unknown key python/,
  );
});

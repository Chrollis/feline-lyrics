import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'vitest';

import {
  assertWritableRoots,
  defaultSettings,
  ensureSettingsFile,
  loadSettings,
  resolveSettingsPath,
  ToolchainError,
  withTempDir,
} from '../../out/index.js';

const repoRoot = resolve('repo');
const userData = resolve('user-data');

async function loadText(text) {
  return withTempDir('felyrics-settings-', async (directory) => {
    const file = join(directory, 'settings.json');
    await writeFile(file, text, 'utf8');

    return await loadSettings(file);
  });
}

async function rejects(text, expectedPath) {
  await assert.rejects(loadText(text), (error) => {
    assert.ok(error instanceof ToolchainError);
    assert.equal(error.code, 'settings/invalid');
    assert.equal(error.context.path, expectedPath);

    return true;
  });
}

async function withSettingsFile(initial, fn) {
  await withTempDir('felyrics-settings-file-', async (directory) => {
    const file = join(directory, 'settings.json');

    if (initial !== undefined) {
      await writeFile(file, initial, 'utf8');
    }

    return await fn(file);
  });
}

async function assertNoStagingResidue(file) {
  const entries = await readdir(dirname(file));

  assert.deepEqual(
    entries.filter((entry) => entry.startsWith('.felyrics-stage-')),
    [],
  );
}

test('development defaults hang off the checkout', () => {
  assert.deepEqual(defaultSettings({ packaged: false, userData, repoRoot }), {
    backendRoot: join(repoRoot, 'python'),
    cacheDir: join(repoRoot, 'cache'),
    tempDir: join(repoRoot, '.temp'),
    userPluginsRoot: join(userData, 'plugins'),
  });

  assert.equal(
    resolveSettingsPath({ packaged: false, userData, repoRoot }),
    join(repoRoot, 'settings.json'),
  );
  assert.equal(
    resolveSettingsPath({ packaged: true, userData, repoRoot }),
    join(userData, 'settings.json'),
  );
});

test('packaged defaults keep everything under userData', () => {
  assert.deepEqual(defaultSettings({ packaged: true, userData, repoRoot }), {
    backendRoot: join(userData, 'backend'),
    cacheDir: join(userData, 'cache'),
    tempDir: join(userData, 'temp'),
    userPluginsRoot: join(userData, 'plugins'),
  });
});

test('a missing file means all defaults', async () => {
  await withTempDir('felyrics-settings-', async (directory) => {
    assert.deepEqual(await loadSettings(join(directory, 'settings.json')), {});
  });
});

test('accepts a UTF-8 BOM before the JSON', async () => {
  const cacheDir = resolve('bom-cache');

  assert.deepEqual(await loadText(`\uFEFF${JSON.stringify({ cacheDir })}`), {
    cacheDir,
  });

  await withSettingsFile(
    `\uFEFF${JSON.stringify({ cacheDir })}`,
    async (file) => {
      await ensureSettingsFile(file);
      const saved = JSON.parse(await readFile(file, 'utf8'));

      assert.equal(saved.cacheDir, cacheDir);
      assert.equal(saved.backendRoot, null);
      assert.equal(saved.tempDir, null);
      assert.equal(saved.userPluginsRoot, null);
      await assertNoStagingResidue(file);
    },
  );
});

test('creates a null-filled settings file when missing', async () => {
  await withSettingsFile(undefined, async (file) => {
    await ensureSettingsFile(file);
    assert.equal(
      await readFile(file, 'utf8'),
      '{\n  "backendRoot": null,\n  "cacheDir": null,\n  "tempDir": null,\n  "userPluginsRoot": null\n}\n',
    );
    await assertNoStagingResidue(file);
  });

  const backendRoot = resolve('existing-backend');
  const cacheDir = resolve('existing-cache');

  await withSettingsFile(
    JSON.stringify({ cacheDir, backendRoot }),
    async (file) => {
      await ensureSettingsFile(file);
      const saved = JSON.parse(await readFile(file, 'utf8'));

      assert.deepEqual(saved, {
        backendRoot,
        cacheDir,
        tempDir: null,
        userPluginsRoot: null,
      });
      assert.deepEqual(Object.keys(saved), [
        'backendRoot',
        'cacheDir',
        'tempDir',
        'userPluginsRoot',
      ]);
      assert.equal(
        await readFile(file, 'utf8'),
        `${JSON.stringify(
          {
            backendRoot,
            cacheDir,
            tempDir: null,
            userPluginsRoot: null,
          },
          null,
          2,
        )}\n`,
      );
      await assertNoStagingResidue(file);
    },
  );
});

test('treats null entries as unset', async () => {
  const cacheDir = resolve('null-cache');
  const settings = {
    backendRoot: null,
    cacheDir,
    tempDir: null,
    userPluginsRoot: null,
  };

  assert.deepEqual(await loadText(JSON.stringify(settings)), { cacheDir });
});

test('does not rewrite an all-null file', async () => {
  const source =
    '{"backendRoot": null, "cacheDir": null, "tempDir": null, "userPluginsRoot": null}';

  await withSettingsFile(source, async (file) => {
    await ensureSettingsFile(file);
    assert.equal(await readFile(file, 'utf8'), source);
    await assertNoStagingResidue(file);
  });
});

test('leaves an invalid file unchanged and throws', async () => {
  for (const [text, expectedPath] of [
    ['{"cacheDir":', 'settings.json'],
    ['{"cache-root":"C:\\\\cache"}', 'settings.json.cache-root'],
    ['{"cacheDir":42}', 'settings.json.cacheDir'],
  ]) {
    await withSettingsFile(text, async (file) => {
      await assert.rejects(ensureSettingsFile(file), (error) => {
        assert.ok(error instanceof ToolchainError);
        assert.equal(error.code, 'settings/invalid');
        assert.equal(error.context.path, expectedPath);

        return true;
      });
      assert.deepEqual(await readFile(file), Buffer.from(text));
      await assertNoStagingResidue(file);
    });
  }
});

test('refuses an unknown key', async () => {
  await rejects('{"cache-root":"C:\\\\cache"}', 'settings.json.cache-root');
});

test('refuses a relative path', async () => {
  await rejects('{"cacheDir":"cache"}', 'settings.json.cacheDir');
});

test('refuses a filesystem root for every writable setting', async () => {
  const value = process.platform === 'win32' ? 'C:\\' : '/';

  for (const key of [
    'backendRoot',
    'cacheDir',
    'tempDir',
    'userPluginsRoot',
  ]) {
    await rejects(JSON.stringify({ [key]: value }), `settings.json.${key}`);
  }
});

test(
  'refuses Windows roots and root-relative paths',
  { skip: process.platform !== 'win32' },
  async () => {
    for (const value of [
      'C:\\',
      'C:/',
      '\\',
      '\\foo',
      '/foo',
      '\\\\',
      '\\\\server\\share',
    ]) {
      await rejects(JSON.stringify({ tempDir: value }), 'settings.json.tempDir');
    }

    const settings = {
      backendRoot: 'C:\\Users\\x\\backend',
      cacheDir: 'C:\\Users\\x\\cache',
      tempDir: '\\\\server\\share\\dir',
      userPluginsRoot: 'C:\\Users\\x\\plugins',
    };

    assert.deepEqual(await loadText(JSON.stringify(settings)), settings);
  },
);

test(
  'accepts normal absolute paths on Windows',
  { skip: process.platform !== 'win32' },
  async () => {
    const settings = {
      backendRoot: 'C:\\Users\\x\\backend',
      cacheDir: 'C:\\Users\\x\\cache',
      tempDir: '\\\\server\\share\\dir',
      userPluginsRoot: 'C:\\Users\\x\\plugins',
    };

    assert.deepEqual(await loadText(JSON.stringify(settings)), settings);
  },
);

const writableRoot = resolve('writable-roots');
const settingsFile = join(writableRoot, 'settings.json');
const settingsUserData = join(writableRoot, 'user-data');

function mergedSettings(overrides = {}) {
  return {
    backendRoot: join(writableRoot, 'backend'),
    cacheDir: join(writableRoot, 'cache'),
    tempDir: join(writableRoot, 'temp'),
    userPluginsRoot: join(writableRoot, 'plugins'),
    ...overrides,
  };
}

function rejectsWritable(merged) {
  assert.throws(
    () => assertWritableRoots(merged, settingsFile, settingsUserData),
    (error) => {
      assert.ok(error instanceof ToolchainError);
      assert.equal(error.code, 'settings/invalid');
      assert.equal(error.context.path, 'settings.json.tempDir');

      return true;
    },
  );
}

test('accepts the packaged defaults', () => {
  const repoRoot = resolve('default-repo');
  const userData = resolve('default-user-data');

  assert.doesNotThrow(() =>
    assertWritableRoots(
      defaultSettings({ packaged: true, userData, repoRoot }),
      join(userData, 'settings.json'),
      userData,
    ),
  );

  assert.doesNotThrow(() =>
    assertWritableRoots(
      defaultSettings({ packaged: false, userData, repoRoot }),
      join(repoRoot, 'settings.json'),
      userData,
    ),
  );
});

test('accepts a temp directory inside userData', () => {
  assert.doesNotThrow(() =>
    assertWritableRoots(
      mergedSettings({ tempDir: join(settingsUserData, 'scratch') }),
      settingsFile,
      settingsUserData,
    ),
  );
});

test('accepts a temp directory inside the repository', () => {
  const repoRoot = resolve('inside-repo');
  const merged = mergedSettings({
    backendRoot: join(repoRoot, 'python'),
    cacheDir: join(repoRoot, 'cache'),
    tempDir: join(repoRoot, '.temp'),
  });

  assert.doesNotThrow(() =>
    assertWritableRoots(
      merged,
      join(repoRoot, 'settings.json'),
      resolve('outside-user-data'),
    ),
  );
});

test('does not confuse a sibling with a prefix match', () => {
  assert.doesNotThrow(() =>
    assertWritableRoots(
      mergedSettings({ cacheDir: join(writableRoot, 'tempest') }),
      settingsFile,
      settingsUserData,
    ),
  );
});

test('refuses a temp directory that overlaps another writable root', () => {
  for (const merged of [
    mergedSettings({ cacheDir: join(writableRoot, 'temp') }),
    mergedSettings({ tempDir: writableRoot }),
    mergedSettings({ tempDir: settingsFile }),
    mergedSettings({ tempDir: settingsUserData }),
    mergedSettings({ tempDir: join(writableRoot, 'cache', 'jobs') }),
    mergedSettings({ tempDir: join(writableRoot, 'backend', 'plugin-envs') }),
    mergedSettings({ tempDir: join(writableRoot, 'backend', 'venv') }),
    mergedSettings({ tempDir: join(settingsUserData, 'logs') }),
  ]) {
    rejectsWritable(merged);
  }
});

test('refuses a temp directory that is an existing file', async () => {
  await withTempDir('felyrics-settings-file-', async (directory) => {
    const file = join(directory, 'temp.txt');
    await writeFile(file, 'not a directory', 'utf8');
    rejectsWritable(mergedSettings({ tempDir: file }));
  });
});

test(
  'folds case on Windows',
  { skip: process.platform !== 'win32' },
  () => {
    const base = resolve('case-roots');

    rejectsWritable({
      backendRoot: join(base, 'backend'),
      cacheDir: join(base, 'CACHE'),
      tempDir: join(base, 'cache'),
      userPluginsRoot: join(base, 'plugins'),
    });
  },
);

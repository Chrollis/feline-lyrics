import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { test } from 'vitest';

import { commitStaged, stagingSibling, withTempDir } from '../../out/index.js';

function stagingEntries(dir: string): string[] {
  return readdirSync(dir).filter((entry) =>
    entry.startsWith('.felyrics-stage-'),
  );
}

test('stagingSibling returns an absolute hidden sibling', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'nested', 'result.txt');
    const staged = stagingSibling(target);

    assert.equal(isAbsolute(staged), true);
    assert.equal(dirname(staged), dirname(resolve(target)));
    assert.match(
      basename(staged),
      /^\.felyrics-stage-[a-f0-9]{12}-\d+-[a-f0-9-]+$/,
    );
  });
});
test('stagingSibling creates nothing and returns a new path each call', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'missing', 'result.txt');
    const first = stagingSibling(target);
    const second = stagingSibling(target);

    assert.notEqual(first, second);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(first), false);
    assert.equal(existsSync(second), false);
    assert.equal(existsSync(dirname(target)), false);
  });
});

test('replace-file creates and replaces a file and returns the build result', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'result.txt');

    const created = await commitStaged(
      target,
      'replace-file',
      async (staging) => {
        await writeFile(staging, 'created');
        return 'build result';
      },
    );

    assert.equal(created, 'build result');
    assert.equal(await readFile(target, 'utf8'), 'created');
    assert.deepEqual(stagingEntries(dir), []);

    await commitStaged(target, 'replace-file', async (staging) => {
      await writeFile(staging, 'replaced');
    });

    assert.equal(await readFile(target, 'utf8'), 'replaced');
    assert.deepEqual(stagingEntries(dir), []);
  });
});

test('create-directory creates a new directory', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'result');

    await commitStaged(target, 'create-directory', async (staging) => {
      await mkdir(staging);
      await writeFile(join(staging, 'item.txt'), 'content');
    });

    assert.equal(readFileSync(join(target, 'item.txt'), 'utf8'), 'content');
    assert.deepEqual(stagingEntries(dir), []);
  });
});

test('create-directory refuses an existing target without changing it', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'existing');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    let called = false;

    await assert.rejects(
      commitStaged(target, 'create-directory', async () => {
        called = true;
      }),
      (error) => {
        assert.equal((error as NodeJS.ErrnoException).code, 'EEXIST');
        return true;
      },
    );

    assert.equal(called, false);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
    assert.deepEqual(stagingEntries(dir), []);
  });
});

test('create-directory rechecks the target before the rename', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'appeared');

    await assert.rejects(
      commitStaged(target, 'create-directory', async (staging) => {
        await mkdir(staging);
        await writeFile(join(staging, 'staged.txt'), 'staged');
        await mkdir(target);
        await writeFile(join(target, 'keep.txt'), 'keep');
      }),
      (error) => {
        assert.equal((error as NodeJS.ErrnoException).code, 'EEXIST');
        return true;
      },
    );

    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(existsSync(join(target, 'staged.txt')), false);
    assert.deepEqual(stagingEntries(dir), []);
  });
});

test('build throw removes staging and preserves the original error', async () => {
  await withTempDir('felyrics-stage-', async (dir) => {
    const target = join(dir, 'failed.txt');
    const failure = new Error('build failed');
    let stagingSeen = '';

    await assert.rejects(
      commitStaged(target, 'replace-file', async (staging) => {
        stagingSeen = staging;
        await writeFile(staging, 'partial');
        throw failure;
      }),
      (error) => error === failure,
    );

    assert.equal(existsSync(target), false);
    assert.equal(existsSync(stagingSeen), false);
    assert.deepEqual(stagingEntries(dir), []);
  });
});

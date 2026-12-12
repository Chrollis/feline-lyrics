import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test } from 'vitest';

import { installPluginDirectory } from '../../../src/main/plugin/install.ts';
import { scratch, writePackage } from '../../support/fixtures.ts';

async function packageAt(root, name) {
  const directory = join(root, name);

  await writePackage(directory, {
    name: '@someone/echo',
    version: '1.0.0',
    author: 'someone',
    main: 'index.js',
    felyrics: {
      api: 1,
      contributes: { methods: ['echo'] },
    },
  });
  await writeFile(join(directory, 'index.js'), 'export {}\n');

  return directory;
}

test('refuses to overwrite an installed plugin', async (t) => {
  const root = await scratch(t);
  const source = await packageAt(join(root, 'source'), 'someone.echo');
  const target = join(root, 'plugins');
  let copied = false;

  await mkdir(join(target, 'someone.echo'), { recursive: true });

  await assert.rejects(
    () =>
      installPluginDirectory(source, target, {
        copy: async () => {
          copied = true;
        },
      }),
    (error) =>
      error.code === 'core/backend-failed' &&
      /already installed/.test(error.message),
  );
  assert.equal(copied, false);
});

test('a broken package is refused before anything is copied', async (t) => {
  const root = await scratch(t);
  const source = join(root, 'source', 'someone.broken');

  await writePackage(source, { name: '@someone/broken' });

  await assert.rejects(
    () => installPluginDirectory(source, join(root, 'plugins')),
    (error) => error.code === 'core/manifest-invalid',
  );
  await assert.rejects(() =>
    readFile(join(root, 'plugins', 'someone.broken', 'package.json')),
  );
});

test('an id that is already loaded is refused before it is copied', async (t) => {
  const root = await scratch(t);
  const source = await packageAt(join(root, 'source'), 'someone.echo');
  const target = join(root, 'plugins');

  await assert.rejects(
    () =>
      installPluginDirectory(source, target, {
        knownIds: new Set(['someone.echo']),
      }),
    (error) => error.code === 'core/duplicate-id',
  );
  await assert.rejects(() =>
    readFile(join(target, 'someone.echo', 'package.json')),
  );
});

test('a copy that fails leaves no half-installed directory', async (t) => {
  const root = await scratch(t);
  const source = await packageAt(join(root, 'source'), 'someone.echo');
  const target = join(root, 'plugins');
  let stagingSeen = '';

  await assert.rejects(
    () =>
      installPluginDirectory(source, target, {
        copy: async (_from, to) => {
          stagingSeen = to;
          assert.equal(dirname(to), target);
          assert.equal(basename(to).startsWith('.felyrics-stage-'), true);
          assert.equal(basename(to).includes('.installing-'), false);
          await mkdir(to, { recursive: true });
          await writeFile(join(to, 'half.txt'), 'half');
          throw new Error('disk full');
        },
      }),
    /disk full/,
  );

  await assert.rejects(() =>
    readFile(join(target, 'someone.echo', 'half.txt')),
  );
  await assert.rejects(() => readFile(stagingSeen));
  assert.deepEqual(await readdir(target), []);

  const manifest = await installPluginDirectory(source, target);

  assert.equal(manifest.directory, join(target, 'someone.echo'));
  assert.deepEqual(await readdir(target), ['someone.echo']);
});

test('a target that appears during copy is refused without replacing it', async (t) => {
  const root = await scratch(t);
  const source = await packageAt(join(root, 'source'), 'someone.echo');
  const target = join(root, 'plugins');
  const installed = join(target, 'someone.echo');
  let stagingSeen = '';

  await assert.rejects(
    () =>
      installPluginDirectory(source, target, {
        copy: async (_from, to) => {
          stagingSeen = to;
          await mkdir(to, { recursive: true });
          await writeFile(join(to, 'staged.txt'), 'staged');
          await mkdir(installed);
          await writeFile(join(installed, 'keep.txt'), 'keep');
        },
      }),
    (error) =>
      error.code === 'core/backend-failed' &&
      /already installed/.test(error.message),
  );

  assert.equal(await readFile(join(installed, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(() => readFile(stagingSeen));
  assert.deepEqual(await readdir(target), ['someone.echo']);
});

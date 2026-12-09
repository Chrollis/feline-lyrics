import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

import { isPluginId } from '@felyrics/plugin-api';

import {
  answerPluginRequest,
  PLUGIN_SCHEME,
} from '../../../src/main/protocol/plugin-protocol.ts';

const ID = 'felyrics.echo';

/** A package with one file of each interesting type, plus an outside sibling. */
async function packageFixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'felyrics-plugin-'));
  const directory = join(base, ID);
  const outside = join(base, 'outside');

  await mkdir(directory);
  await mkdir(join(directory, 'assets'));
  await mkdir(join(directory, 'empty'));
  await mkdir(outside);

  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><title>echo</title>',
  );
  await writeFile(
    join(directory, 'assets/app.js'),
    'export const value = 1;\n',
  );
  await writeFile(
    join(directory, 'module.wasm'),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );
  await writeFile(join(directory, 'notes.bin'), 'inside');
  await writeFile(join(outside, 'secret.txt'), 'outside');

  t.onTestFinished(() => rm(base, { recursive: true, force: true }));

  return { directory, outside };
}

function pluginUrl(path) {
  return `${PLUGIN_SCHEME}://${ID}${path}`;
}

test('names scripts and unknown files as themselves', async (t) => {
  const { directory } = await packageFixture(t);
  const packages = [{ id: ID, directory }];
  const options = { devOrigin: null };

  const script = await answerPluginRequest(
    pluginUrl('/assets/app.js'),
    packages,
    options,
  );
  assert.equal(
    script.headers.get('content-type'),
    'text/javascript; charset=utf-8',
  );

  const unknown = await answerPluginRequest(
    pluginUrl('/notes.bin'),
    packages,
    options,
  );
  assert.equal(unknown.headers.get('content-type'), 'application/octet-stream');
});

test('a package that is not active is a bodiless 404', async (t) => {
  const { directory } = await packageFixture(t);
  const response = await answerPluginRequest(
    pluginUrl('/index.html'),
    [{ id: 'someone.else', directory }],
    { devOrigin: null },
  );

  assert.equal(response.status, 404);
  assert.equal(response.body, null);
});

test('refuses a host that is not a manifest id', async (t) => {
  const { directory } = await packageFixture(t);
  const packages = [{ id: ID, directory }];
  const urls = [
    'plugin://FELYRICS.ECHO/index.html',
    'plugin://felyrics/index.html',
    'plugin://felyrics.echo:8080/index.html',
    'plugin://user@felyrics.echo/index.html',
    'plugin://felyrics..echo/index.html',
    'plugin://felyrics.echo./index.html',
    'plugin://-felyrics.echo/index.html',
    'plugin://felyrics.echo-/index.html',
  ];

  for (const url of urls) {
    const response = await answerPluginRequest(url, packages, {
      devOrigin: null,
    });

    assert.equal(response.status, 404, url);
  }
});

test('refuses a Windows reserved device name as the host', async (t) => {
  const { directory } = await packageFixture(t);

  for (const word of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt1']) {
    const id = `${word}.media`;
    const response = await answerPluginRequest(
      `plugin://${id}/index.html`,
      [{ id, directory }],
      { devOrigin: null },
    );

    assert.equal(response.status, 404, id);
  }
});

test('agrees with isPluginId about every URL host', async (t) => {
  const { directory } = await packageFixture(t);
  const ids = [
    'felyrics.media',
    'fixtures.echo',
    'a.b',
    'media-player.echo-tools',
    'Felyrics.Media',
    'felyrics',
    'felyrics.media.extra',
    'felyrics..media',
    '.felyrics.media',
    'felyrics.media.',
    '-media.echo',
    'media-.echo',
    'media.-echo',
    'con.media',
    'prn.media',
    'aux.media',
    'nul.media',
    'com1.media',
    'lpt9.media',
    'media_e.echo',
    'media!.echo',
  ];

  assert.equal(isPluginId('felyrics.media'), true);
  assert.equal(isPluginId('con.media'), false);

  for (const id of ids) {
    const valid = isPluginId(id);
    const response = await answerPluginRequest(
      `${PLUGIN_SCHEME}://${id}/index.html`,
      [{ id, directory }],
      { devOrigin: null },
    );

    assert.equal(
      response.status,
      valid ? 200 : 404,
      `${id} (isPluginId: ${valid})`,
    );
  }
});

test('refuses traversal, absolute paths, NUL and broken escapes', async (t) => {
  const { directory, outside } = await packageFixture(t);
  const packages = [{ id: ID, directory }];
  // The sibling exists, so a 404 below can only come from containment.
  await writeFile(join(outside, 'secret.txt'), 'outside');
  const urls = [
    pluginUrl('/..%2foutside%2fsecret.txt'),
    pluginUrl('/%2e%2e%2foutside%2fsecret.txt'),
    pluginUrl('/..%5c..%5coutside%5csecret.txt'),
    pluginUrl('//etc/passwd'),
    pluginUrl('/C:/Windows/win.ini'),
    pluginUrl('/%00'),
    pluginUrl('/%zz'),
  ];

  for (const url of urls) {
    const response = await answerPluginRequest(url, packages, {
      devOrigin: null,
    });

    assert.equal(response.status, 404, url);
  }
});

test('refuses a directory, the bare origin and the root slash', async (t) => {
  const { directory } = await packageFixture(t);
  const packages = [{ id: ID, directory }];
  const urls = [
    `${PLUGIN_SCHEME}://${ID}`,
    `${PLUGIN_SCHEME}://${ID}/`,
    pluginUrl('/empty'),
  ];

  for (const url of urls) {
    const response = await answerPluginRequest(url, packages, {
      devOrigin: null,
    });

    assert.equal(response.status, 404, url);
  }
});

test('refuses a symlink that leaves the package', async (t) => {
  const { directory, outside } = await packageFixture(t);

  try {
    await symlink(
      outside,
      join(directory, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch {
    t.skip('this platform does not let the test create a symlink');
    return;
  }

  const response = await answerPluginRequest(
    pluginUrl('/escape/secret.txt'),
    [{ id: ID, directory }],
    { devOrigin: null },
  );

  assert.equal(response.status, 404);
});

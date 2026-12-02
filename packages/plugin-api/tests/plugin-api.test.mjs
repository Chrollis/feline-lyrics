import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  exceedsPayload,
  isPluginId,
  MAX_PAYLOAD_BYTES,
  PLUGIN_API,
  PLUGIN_ID,
} from '../dist/index.js';

test('the plugin api version is one', () => {
  assert.equal(PLUGIN_API, 1);
});

test('accepts the canonical plugin ids', () => {
  for (const id of [
    'felyrics.media',
    'fixtures.echo',
    'console.media',
    'media.con',
    'com10.media',
  ]) {
    assert.equal(isPluginId(id), true, id);
    assert.equal(PLUGIN_ID.test(id), true, id);
  }
});

test('refuses ids outside the canonical grammar', () => {
  for (const id of [
    'con.media',
    'nul.media',
    'com1.media',
    'lpt9.media',
    'one',
    'three.segment.ids',
    'Felyrics.Media',
    '',
    '.media',
    'media.',
    'media..echo',
    '-media.echo',
    'media-.echo',
    'media.echo-',
    'media--echo',
    'media_.echo',
    'media.echo!',
    '/felyrics.media',
  ]) {
    assert.equal(isPluginId(id), false, id);
    assert.equal(PLUGIN_ID.test(id), false, id);
  }
});

test('refuses a non-string id', () => {
  for (const value of [
    undefined,
    null,
    1,
    true,
    {},
    [],
    ['felyrics.media'],
    new String('felyrics.media'),
  ]) {
    assert.equal(isPluginId(value), false, String(value));
  }
});

test('counts the utf8 bytes of the JSON against the payload bound', () => {
  assert.equal(MAX_PAYLOAD_BYTES, 1024 * 1024);

  const exact = 'a'.repeat(MAX_PAYLOAD_BYTES - 2);

  assert.equal(JSON.stringify(exact).length, MAX_PAYLOAD_BYTES);
  assert.equal(exceedsPayload(exact), false);
  assert.equal(exceedsPayload('a'.repeat(MAX_PAYLOAD_BYTES - 1)), true);

  // 524287 chars; JSON plus its quotes is exactly MAX_PAYLOAD_BYTES bytes.
  const wide = '\u00e9'.repeat((MAX_PAYLOAD_BYTES - 2) / 2);

  assert.equal(exceedsPayload(wide), false);
  // One more two-byte char: 1048578 UTF-8 bytes.
  assert.equal(exceedsPayload(wide + '\u00e9'), true);
});

test('treats an unstringifiable value as small', () => {
  const cyclic = {};

  cyclic.self = cyclic;

  assert.equal(exceedsPayload(cyclic), false);
  assert.equal(exceedsPayload(undefined), false);
});

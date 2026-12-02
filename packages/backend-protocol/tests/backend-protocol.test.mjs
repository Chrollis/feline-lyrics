import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BackendError,
  MAX_LINE_CHARS,
  PROTOCOL_VERSION,
} from '../dist/index.js';

test('the backend protocol version is one', () => {
  assert.equal(PROTOCOL_VERSION, 1);
});

test('a line holds a 1 MiB result plus 64 KiB of framing', () => {
  assert.equal(MAX_LINE_CHARS, 1024 * 1024 + 64 * 1024);
  assert.equal(MAX_LINE_CHARS, 1_114_112);
});

test('BackendError keeps its name, code and optional data', () => {
  const bare = new BackendError('protocol/bad-request', 'nope');

  assert.ok(bare instanceof Error);
  assert.equal(bare.name, 'BackendError');
  assert.equal(bare.code, 'protocol/bad-request');
  assert.equal(bare.message, 'nope');
  assert.equal(bare.data, undefined);

  const data = { declared: 2 };
  const withData = new BackendError('protocol/version-mismatch', 'stale', data);

  assert.equal(withData.data, data);
});

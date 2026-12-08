import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BackendError } from '../dist/index.js';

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

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { servePlugin } from '../dist/index.js';

test('the runner exposes the plugin entry point', () => {
  assert.equal(typeof servePlugin, 'function');
});

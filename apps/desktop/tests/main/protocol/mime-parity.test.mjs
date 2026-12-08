import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  contentTypeFor as appContentTypeFor,
  MIME_TYPES as APP_MIME_TYPES,
} from '../../../src/main/protocol/app-assets.ts';
import {
  contentTypeFor as pluginContentTypeFor,
  MIME_TYPES as PLUGIN_MIME_TYPES,
} from '../../../src/main/protocol/plugin-protocol.ts';

test('the app and plugin schemes name the same types', () => {
  assert.deepEqual(PLUGIN_MIME_TYPES, APP_MIME_TYPES);

  for (const [extension, type] of Object.entries(APP_MIME_TYPES)) {
    assert.equal(pluginContentTypeFor(`file${extension}`), type, extension);
    assert.equal(appContentTypeFor(`file${extension}`), type, extension);
  }
});

test('both schemes fall back to octet-stream for an unknown type', () => {
  for (const file of ['file.nothing', 'FILE.NOTHING', 'no-extension']) {
    assert.equal(pluginContentTypeFor(file), 'application/octet-stream', file);
    assert.equal(appContentTypeFor(file), 'application/octet-stream', file);
  }
});

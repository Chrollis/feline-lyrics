// The plugin's TS face, exercised against a fake context: what is asserted here
// is that the registration list matches the manifest and that only a still batch
// raises the call budget. The backend itself is covered by the Python suite.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  activate,
  FRAMES_BUDGET_MS,
  METHODS,
  PICKS,
} from '../dist/index.js';

// The manifest is the declaration the host compares against; reading it here is
// what keeps `METHODS` from drifting away from it.
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MANIFEST = JSON.parse(
  readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'),
);
const DECLARED = MANIFEST.felyrics.contributes;

function fakeContext() {
  const methods = new Map();
  const calls = [];
  const ctx = {
    pluginId: 'felyrics.media',
    api: 1,
    method(name, handler) {
      methods.set(name, handler);
    },
    backend: {
      async call(name, params, options) {
        calls.push([name, params, options]);
        return { name, params };
      },
    },
  };

  return { ctx, methods, calls };
}

test('activate registers every method the manifest declares', async () => {
  const { ctx, methods } = fakeContext();

  await activate(ctx);

  assert.deepEqual(
    [...METHODS, ...PICKS].sort(),
    [...DECLARED.methods].sort(),
  );
  assert.deepEqual([...PICKS].sort(), ['pick-audio', 'pick-video']);
  assert.deepEqual([...methods.keys()].sort(), [...DECLARED.methods].sort());
});

test('only a still batch raises the call budget', async () => {
  const { ctx, methods, calls } = fakeContext();

  await activate(ctx);

  await methods.get('decode')({ path: 'song.flac', rate: 44100 });
  await methods.get('video-frames')({ path: 'clip.mp4', count: 2 });

  assert.deepEqual(
    calls.map(([name, , options]) => [name, options]),
    [
      ['decode', undefined],
      ['video-frames', { timeoutMs: FRAMES_BUDGET_MS }],
    ],
  );
  assert.deepEqual(calls[0][1], { path: 'song.flac', rate: 44100 });
});

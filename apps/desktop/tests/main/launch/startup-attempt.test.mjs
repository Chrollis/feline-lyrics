import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BackendError } from '@felyrics/plugin-lifecycle';

import {
  beginStartup,
  settleStartup,
  withDeadline,
} from '../../../src/main/launch/startup-attempt.ts';

test('a timeout aborts the attempt and rejects with core/timeout', async () => {
  const attempt = beginStartup(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );

  await assert.rejects(
    withDeadline(attempt.work, () => attempt.controller.abort(), 20),
    (error) => {
      assert.ok(error instanceof BackendError);
      assert.equal(error.code, 'core/timeout');
      assert.equal(error.message, 'the startup did not finish');

      return true;
    },
  );

  assert.equal(attempt.controller.signal.aborted, true);
  await attempt.settled;
});

test('settleStartup reports work that settled, abort-aware or already finished', async () => {
  const attempt = beginStartup(
    (signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve('stopped'), {
          once: true,
        });
      }),
  );

  assert.equal(await settleStartup(attempt, 1_000), true);
  assert.equal(attempt.controller.signal.aborted, true);

  const finished = beginStartup(async () => 'done');

  assert.equal(await settleStartup(finished, 1_000), true);
  assert.equal(finished.controller.signal.aborted, true);
});

test('settleStartup returns false when the work ignores the abort', async () => {
  const attempt = beginStartup(() => new Promise(() => {}));
  const started = Date.now();

  assert.equal(await settleStartup(attempt, 20), false);
  assert.equal(attempt.controller.signal.aborted, true);
  assert.ok(Date.now() - started < 1_000);
});

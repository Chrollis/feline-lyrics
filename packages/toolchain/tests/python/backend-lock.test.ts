import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';

import { withBackendLock, withTempDir } from '../../out/index.js';

const OLD = new Date(1_000);

function lockRecord(token, { pid = process.pid, createdAt = Date.now() } = {}) {
  return JSON.stringify({
    version: 1,
    pid,
    token,
    createdAt,
    processStart: Date.now() - process.uptime() * 1_000,
  });
}

function lockDirectory(root, body = lockRecord('holder')) {
  const directory = join(root, 'backend.lock');
  mkdirSync(directory);

  if (body !== null) {
    writeFileSync(join(directory, 'owner.json'), body, 'utf8');
  }

  utimesSync(directory, OLD, OLD);
  return directory;
}

function quarantines(root) {
  return readdirSync(root).filter((entry) =>
    entry.startsWith('backend.lock.stale-'),
  );
}

test('two acquirers enter the critical section one at a time', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    let entered = 0;
    let maximum = 0;

    const run = () =>
      withBackendLock(
        root,
        async () => {
          entered += 1;
          maximum = Math.max(maximum, entered);
          await new Promise((resolve) => setTimeout(resolve, 20));
          entered -= 1;
        },
        { deadlineMs: 2_000, baseDelayMs: 1, maxDelayMs: 5 },
      );

    await Promise.all([run(), run()]);

    assert.equal(maximum, 1);
    assert.equal(existsSync(join(root, 'backend.lock')), false);
  });
});

test('reclaims stale empty and malformed lock directories', async () => {
  for (const body of [null, '{']) {
    await withTempDir('felyrics-lock-', async (root) => {
      lockDirectory(root, body);
      let called = false;

      await withBackendLock(
        root,
        async () => {
          called = true;
        },
        {
          staleAfterMs: 1,
          deadlineMs: 2_000,
          baseDelayMs: 1,
          maxDelayMs: 5,
        },
      );

      assert.equal(called, true);
      assert.equal(existsSync(join(root, 'backend.lock')), false);
      assert.deepEqual(quarantines(root), []);
    });
  }
});

test('quarantines and reclaims a stale legacy lock file', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    const path = join(root, 'backend.lock');
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        pid: 99_999,
        token: 'legacy',
        createdAt: 0,
      }),
      'utf8',
    );
    utimesSync(path, OLD, OLD);
    let called = false;

    await withBackendLock(
      root,
      async () => {
        called = true;
      },
      {
        staleAfterMs: 1,
        isProcessAlive: () => false,
      },
    );

    assert.equal(called, true);
    assert.equal(existsSync(path), false);
  });
});

test('a live old owner is restored rather than deleted', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    const directory = lockDirectory(root, lockRecord('live'));

    await assert.rejects(
      withBackendLock(root, async () => {}, {
        staleAfterMs: 1,
        deadlineMs: 20,
        baseDelayMs: 1,
        maxDelayMs: 2,
        isProcessAlive: () => true,
      }),
      /timed out waiting for backend lock/,
    );

    assert.equal(existsSync(directory), true);
    assert.match(
      readFileSync(join(directory, 'owner.json'), 'utf8'),
      /"token":"live"/,
    );
    assert.deepEqual(quarantines(root), []);
  });
});

test('release never deletes a lock directory with another token', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    const directory = join(root, 'backend.lock');
    const owner = join(directory, 'owner.json');

    await withBackendLock(
      root,
      async () => {
        writeFileSync(owner, lockRecord('other'), 'utf8');
      },
      { token: 'ours' },
    );

    assert.match(readFileSync(owner, 'utf8'), /"token":"other"/);
  });
});

test('young malformed locks time out without deletion', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    const directory = join(root, 'backend.lock');
    mkdirSync(directory);
    writeFileSync(join(directory, 'owner.json'), '{', 'utf8');

    await assert.rejects(
      withBackendLock(root, async () => {}, {
        deadlineMs: 20,
        staleAfterMs: 100,
        baseDelayMs: 2,
        maxDelayMs: 2,
      }),
      /timed out waiting for backend lock/,
    );

    assert.equal(existsSync(directory), true);
    assert.equal(readFileSync(join(directory, 'owner.json'), 'utf8'), '{');
  });
});

test('two stale recoverers never overlap critical sections', async () => {
  await withTempDir('felyrics-lock-', async (root) => {
    lockDirectory(root, null);
    let entered = 0;
    let maximum = 0;

    const run = () =>
      withBackendLock(
        root,
        async () => {
          entered += 1;
          maximum = Math.max(maximum, entered);
          await new Promise((resolve) => setTimeout(resolve, 30));
          entered -= 1;
        },
        {
          staleAfterMs: 1,
          deadlineMs: 2_000,
          baseDelayMs: 1,
          maxDelayMs: 5,
        },
      );

    await Promise.all([run(), run()]);

    assert.equal(maximum, 1);
    assert.equal(existsSync(join(root, 'backend.lock')), false);
    assert.deepEqual(quarantines(root), []);
  });
});

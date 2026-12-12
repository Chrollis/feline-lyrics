import assert from 'node:assert/strict';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { download, withTempDir } from '../../out/index.js';

function respondWith(bytes, { contentLength = bytes.length } = {}) {
  const headers =
    contentLength === null ? {} : { 'content-length': String(contentLength) };

  return new Response(bytes, { headers });
}

async function assertNoStagingResidue(dest) {
  let entries: string[];

  try {
    entries = await readdir(dirname(dest));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }

    throw error;
  }

  assert.deepEqual(
    entries.filter((entry) => entry.startsWith('.felyrics-stage-')),
    [],
  );
}

async function assertNoDestinationOrStaging(dest) {
  await assert.rejects(stat(dest));
  await assertNoStagingResidue(dest);
}

test('rejects a cancelled download without retrying it', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'uv.zip');
    let calls = 0;

    await assert.rejects(
      download({
        url: 'https://example.com/file',
        dest,
        minBytes: 1,
        attempts: 3,
        signal: AbortSignal.abort(new Error('the user cancelled the setup')),
        fetchImpl: async () => {
          calls += 1;

          return respondWith(new Uint8Array([1, 2, 3]));
        },
      }),
      (error) => {
        // The code is the stable half: a caller branches on it, not on a message.
        assert.equal(error.code, 'download/cancelled');
        assert.equal(error.message, 'the download was cancelled');
        assert.equal(error.context.url, 'https://example.com/file');
        assert.equal(error.cause.message, 'the user cancelled the setup');
        return true;
      },
    );

    // A cancellation is a decision, not a stall: nothing is even requested.
    assert.equal(calls, 0);
    await assertNoDestinationOrStaging(dest);
  });
});

test('keeps the query string out of the url it reports', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'uv.zip');

    await assert.rejects(
      download({
        url: 'https://example.com/releases/uv.zip?X-Amz-Signature=secret&X-Amz-Credential=key',
        dest,
        minBytes: 1,
        signal: AbortSignal.abort(new Error('cancelled')),
        fetchImpl: async () => respondWith(new Uint8Array([1, 2, 3])),
      }),
      (error) => {
        // A presigned link puts its credentials in the query, and this context
        // travels into logs and issue reports.
        assert.equal(error.context.url, 'https://example.com/releases/uv.zip');
        assert.equal(JSON.stringify(error.context).includes('secret'), false);
        return true;
      },
    );

    await assert.rejects(
      download({
        url: 'not a url',
        dest,
        minBytes: 1,
        signal: AbortSignal.abort(new Error('cancelled')),
        fetchImpl: async () => respondWith(new Uint8Array([1, 2, 3])),
      }),
      (error) => {
        // Building the error must never throw a second time.
        assert.equal(error.code, 'download/cancelled');
        assert.equal(error.context.url, '(unparsable url)');
        return true;
      },
    );

    await assertNoDestinationOrStaging(dest);
  });
});

test('stops even when the transport ignores the abort', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'uv.zip');
    const controller = new AbortController();
    let sent = 0;

    // A transport that never looks at its signal: it keeps producing chunks
    // until it is told to stop, which is what a misbehaving mock or a socket
    // that ignores the close looks like. Without the loop's own check these
    // bytes are written and renamed into place, so the cancelled file wins.
    const body = new ReadableStream({
      pull(stream) {
        if (sent >= 200) {
          return;
        }
        sent += 1;
        stream.enqueue(new Uint8Array(1024).fill(sent));
      },
    });
    const started = Date.now();

    const pending = download({
      url: 'https://example.com/file',
      dest,
      minBytes: 1,
      attempts: 3,
      idleMs: 5_000,
      signal: controller.signal,
      fetchImpl: async () => new Response(body),
    });

    setTimeout(() => {
      controller.abort(new Error('cancelled while the body streamed'));
    }, 20);

    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'download/cancelled');
      assert.equal(error.cause.message, 'cancelled while the body streamed');
      return true;
    });

    // The stall timer is 5 s, so a run that took longer than 1 s means the loop
    // only stopped because of the timer, not because of the caller.
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
    await assertNoDestinationOrStaging(dest);
  });
});

test('does not rename the file when the cancel lands while it closes', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'uv.zip');
    let bodySeen = false;
    let afterBody = 0;

    // Starts aborting on the second `aborted` read after the body has arrived:
    // the first is the loop's `done` check, the second is the one between
    // closing the handle and renaming. Counting from the body keeps the test
    // independent of how many checks the setup adds.
    const signal = {
      reason: new Error('cancelled while closing'),
      get aborted() {
        if (!bodySeen) {
          return false;
        }

        afterBody += 1;

        return afterBody >= 2;
      },
      addEventListener() {},
      removeEventListener() {},
    };

    await assert.rejects(
      download({
        url: 'https://example.com/file',
        dest,
        minBytes: 1,
        signal,
        onProgress: (received) => {
          if (received >= 2048) {
            bodySeen = true;
          }
        },
        // One chunk, always: a `Response` built from a buffer may split it, and
        // then the body is not finished where the test thinks it is.
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(2048).fill(7));
                controller.close();
              },
            }),
          ),
      }),
      (error) => {
        assert.equal(error.code, 'download/cancelled');
        return true;
      },
    );

    // Two reads after the body: `done`, then the one that refuses the rename.
    assert.ok(afterBody >= 2, `aborted was read ${afterBody} times`);
    await assertNoDestinationOrStaging(dest);
  });
});

test('rejects a body shorter than content-length and removes staging', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'runtime.tar.gz');

    await assert.rejects(
      download({
        url: 'https://example.com/file',
        dest,
        minBytes: 1,
        attempts: 1,
        fetchImpl: async () =>
          respondWith(new Uint8Array([1, 2, 3]), { contentLength: 1000 }),
      }),
      /truncated download/,
    );

    await assertNoDestinationOrStaging(dest);

    await assert.rejects(
      download({
        url: 'https://example.com/file',
        dest,
        minBytes: 64,
        attempts: 1,
        fetchImpl: async () =>
          respondWith(new Uint8Array(10), { contentLength: null }),
      }),
      /below the 64-byte floor/,
    );
    await assertNoDestinationOrStaging(dest);
  });
});

test('aborts and reports a stall when no bytes arrive', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'archive.tar.gz');
    const payload = new Uint8Array([1, 2, 3, 4, 5]);

    const fetchImpl = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(payload.slice(0, 1));
          },
        }),
        { headers: { 'content-length': String(payload.byteLength) } },
      );

    await assert.rejects(
      download({
        url: 'https://example.test/a',
        dest,
        minBytes: 1,
        fetchImpl,
        idleMs: 10,
        attempts: 1,
      }),
      (error) => {
        // A stall has no HTTP status, so the code is the only thing a caller
        // can branch on.
        assert.equal(error.code, 'download/failed');
        assert.match(error.message, /download stalled/);
        assert.equal(error.context.url, 'https://example.test/a');
        assert.equal(error.context.status, undefined);
        return true;
      },
    );
    await assertNoDestinationOrStaging(dest);
  });
});

test('does not retry a 404', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'archive.tar.gz');
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      return new Response('not found', { status: 404 });
    };

    await assert.rejects(
      download({ url: 'https://example.test/a', dest, minBytes: 1, fetchImpl }),
      (error) => {
        // The status is what tells a stuck mirror from an expired signature.
        assert.equal(error.code, 'download/failed');
        assert.match(error.message, /HTTP 404/);
        assert.equal(error.context.status, 404);
        return true;
      },
    );
    assert.equal(calls, 1);
    await assertNoDestinationOrStaging(dest);
  });
});

test('preserves an existing destination until a complete replacement', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'archive.tar.gz');
    const previous = Buffer.from('previous file');
    const bytes = new Uint8Array([1, 2, 3, 4]);

    await writeFile(dest, previous);
    await assert.rejects(
      download({
        url: 'https://example.test/a',
        dest,
        minBytes: 1,
        attempts: 1,
        fetchImpl: async () => new Response('busy', { status: 503 }),
      }),
      /HTTP 503/,
    );
    assert.deepEqual(await readFile(dest), previous);
    await assertNoStagingResidue(dest);

    let calls = 0;
    const progress: number[][] = [];
    const size = await download({
      url: 'https://example.test/a',
      dest,
      minBytes: 1,
      attempts: 2,
      retryDelay: () => 1,
      fetchImpl: async () => {
        calls += 1;

        if (calls === 1) {
          return new Response('busy', { status: 503 });
        }

        assert.deepEqual(await readFile(dest), previous);

        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          { headers: { 'content-length': String(bytes.byteLength) } },
        );
      },
      onProgress: (received, total) => {
        progress.push([received, total ?? 0]);
      },
    });

    assert.equal(size, bytes.byteLength);
    assert.deepEqual(await readFile(dest), Buffer.from(bytes));
    assert.deepEqual(progress, [[bytes.byteLength, bytes.byteLength]]);
    await assertNoStagingResidue(dest);
  });
});

test('retries a failed attempt and leaves no staging residue', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'archive.tar.gz');
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      return new Response('boom', { status: 503 });
    };

    await assert.rejects(
      download({
        url: 'https://example.test/a',
        dest,
        minBytes: 1,
        fetchImpl,
        attempts: 2,
        retryDelay: () => 1,
      }),
      /HTTP 503/,
    );

    assert.equal(calls, 2);
    await assertNoDestinationOrStaging(dest);
  });
});

test('classifies a TypeError by its cause', async () => {
  await withTempDir('felyrics-download-', async (dir) => {
    const dest = join(dir, 'archive.tar.gz');
    let calls = 0;

    const fetchImpl = async () => {
      calls += 1;
      throw new TypeError('programmer error');
    };

    await assert.rejects(
      download({
        url: 'https://example.test/a',
        dest,
        minBytes: 1,
        fetchImpl,
        attempts: 3,
        retryDelay: () => 1,
      }),
      /programmer error/,
    );
    assert.equal(calls, 1);
    await assertNoDestinationOrStaging(dest);
  });
});

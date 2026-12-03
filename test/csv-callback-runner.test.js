import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallbackRunner, defaultBrowserSend } from '../csv-callback-runner.js';

function deferred() {
  return Promise.withResolvers();
}

function item(id) {
  return { record: id, row: [`row-${id}`], transaction: { id } };
}

function harness(items, options = {}) {
  const outcomes = [];
  const sent = [];
  const updates = [];
  const finishes = [];
  let reads = 0;
  const runner = new CallbackRunner({
    total: items.length,
    nextItem: async () => items[reads++] ?? null,
    send: async (transaction) => {
      sent.push(transaction);
      return { status: 200 };
    },
    recordResult: async (outcome) => { outcomes.push(outcome); },
    onUpdate: (snapshot) => { updates.push(snapshot); },
    onFinish: (snapshot) => { finishes.push(snapshot); },
    now: () => 0,
    ...options,
  });
  return { runner, outcomes, sent, updates, finishes, reads: () => reads };
}

test('sends all rows once, including duplicate transactions; accepts every 2xx including 204', async () => {
  const duplicate = { id: 'duplicate' };
  const items = [item(1), item(2), item(3)];
  items[0].transaction = duplicate;
  items[1].transaction = duplicate;
  const statuses = [200, 204, 299];
  const sent = [];
  const run = harness(items, {
    send: async (transaction) => {
      sent.push(transaction);
      return new Response(null, { status: statuses[sent.length - 1] });
    },
  });
  await run.runner.start();
  assert.deepEqual(sent, items.map((entry) => entry.transaction));
  assert.deepEqual(run.outcomes, items.map((entry, index) => ({
    ...entry, success: true, status: statuses[index], error: null, uncertain: false,
  })));
  assert.deepEqual(run.runner.snapshot(), {
    state: 'completed', total: 3, processed: 3, success: 3, failed: 0,
    remaining: 0, durationSeconds: 0, error: null,
  });
  assert.equal(run.finishes.length, 1);
});

test('non-2xx and network failures are recorded once without retries', async () => {
  const replies = [199, 300, 500, new TypeError('Network unavailable'), new DOMException('Timed out', 'TimeoutError'), 204];
  let sends = 0;
  const run = harness(replies.map((_, index) => item(index)), {
    send: async () => {
      const result = replies[sends++];
      if (result instanceof Error) throw result;
      return { status: result };
    },
  });
  await run.runner.start();
  await run.runner.start();
  await run.runner.resume();
  assert.equal(sends, replies.length);
  assert.deepEqual(run.outcomes.map(({ success, status, uncertain }) => ({ success, status, uncertain })), [
    { success: false, status: 199, uncertain: false },
    { success: false, status: 300, uncertain: false },
    { success: false, status: 500, uncertain: false },
    { success: false, status: null, uncertain: true },
    { success: false, status: null, uncertain: true },
    { success: true, status: 204, uncertain: false },
  ]);
  assert.equal(run.runner.snapshot().failed, 5);
  assert.equal(run.runner.snapshot().state, 'completed');
  assert.equal(run.finishes.length, 1);
});

test('zero rows completes without sending or recording', async () => {
  const run = harness([]);
  await run.runner.start();
  assert.equal(run.runner.snapshot().state, 'completed');
  assert.equal(run.runner.snapshot().remaining, 0);
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.outcomes, []);
  assert.equal(run.finishes.length, 1);
});

test('pause waits for in-flight result and persistence; resume processes remaining rows', async () => {
  const entered = deferred();
  const reply = deferred();
  const recording = deferred();
  const saved = deferred();
  let sends = 0;
  let records = 0;
  const run = harness([item(1), item(2)], {
    send: async () => {
      sends += 1;
      if (sends === 1) {
        entered.resolve();
        return reply.promise;
      }
      return { status: 204 };
    },
    recordResult: async () => {
      records += 1;
      if (records === 1) {
        recording.resolve();
        await saved.promise;
      }
    },
  });
  const running = run.runner.start();
  await entered.promise;
  const pausing = run.runner.pause();
  assert.equal(run.runner.snapshot().state, 'pausing');
  reply.resolve({ status: 200 });
  await recording.promise;
  assert.equal(run.runner.snapshot().processed, 1);
  assert.equal(run.runner.snapshot().state, 'pausing');
  assert.equal(sends, 1);
  saved.resolve();
  await pausing;
  await running;
  assert.equal(run.runner.snapshot().state, 'paused');
  assert.equal(run.reads(), 1);
  assert.equal(run.finishes.length, 0);
  await run.runner.resume();
  assert.equal(sends, 2);
  assert.equal(run.runner.snapshot().state, 'completed');
  assert.equal(run.finishes.length, 1);
});

test('pause during source read holds the retrieved row for resume without another source read', async () => {
  const entered = deferred();
  const source = deferred();
  let reads = 0;
  const run = harness([item(1)], {
    nextItem: async () => {
      reads += 1;
      if (reads === 1) {
        entered.resolve();
        return source.promise;
      }
      return null;
    },
  });
  const running = run.runner.start();
  await entered.promise;
  run.runner.pause();
  source.resolve(item(1));
  await running;
  assert.equal(run.runner.snapshot().state, 'paused');
  assert.deepEqual(run.sent, []);
  assert.equal(reads, 1);
  await run.runner.resume();
  assert.deepEqual(run.sent, [{ id: 1 }]);
  assert.equal(reads, 2);
});

test('repeated start and resume while pausing cannot create duplicate consumers', async () => {
  const entered = deferred();
  const source = deferred();
  let reads = 0;
  const run = harness([item(1)], {
    nextItem: async () => {
      reads += 1;
      if (reads === 1) {
        entered.resolve();
        return source.promise;
      }
      return null;
    },
  });
  const running = run.runner.start();
  assert.equal(run.runner.start(), running);
  await entered.promise;
  run.runner.pause();
  assert.equal(run.runner.resume(), running);
  assert.equal(run.runner.resume(), running);
  assert.equal(run.runner.start(), running);
  source.resolve(item(1));
  await running;
  assert.equal(reads, 2);
  assert.deepEqual(run.sent, [{ id: 1 }]);
  assert.equal(run.finishes.length, 1);
});

test('stop waits for in-flight request, records it, and never reads or sends another row', async () => {
  const entered = deferred();
  const reply = deferred();
  let sends = 0;
  const run = harness([item(1), item(2)], {
    send: async () => {
      sends += 1;
      entered.resolve();
      return reply.promise;
    },
  });
  run.runner.start();
  await entered.promise;
  const stopped = run.runner.stop();
  assert.equal(run.runner.snapshot().state, 'stopping');
  assert.equal(run.runner.stop(), stopped);
  assert.equal(run.runner.resume(), stopped);
  reply.resolve({ status: 204 });
  await stopped;
  assert.equal(run.runner.snapshot().state, 'stopped');
  assert.equal(run.runner.snapshot().processed, 1);
  assert.equal(run.runner.snapshot().remaining, 1);
  assert.equal(run.outcomes.length, 1);
  assert.equal(run.reads(), 1);
  assert.equal(sends, 1);
  await run.runner.start();
  await run.runner.resume();
  await run.runner.stop();
  assert.equal(sends, 1);
  assert.equal(run.finishes.length, 1);
});

test('stop during source read waits for it but does not send the retrieved item', async () => {
  const entered = deferred();
  const source = deferred();
  const run = harness([item(1)], {
    nextItem: async () => {
      entered.resolve();
      return source.promise;
    },
  });
  run.runner.start();
  await entered.promise;
  const stopped = run.runner.stop();
  assert.equal(run.finishes.length, 0);
  source.resolve(item(1));
  await stopped;
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.outcomes, []);
  assert.equal(run.runner.snapshot().state, 'stopped');
  assert.equal(run.finishes.length, 1);
});

test('recording error retains the attempted outcome count and stops further requests', async () => {
  let counted;
  const run = harness([item(1), item(2)], {
    recordResult: async () => {
      counted = run.runner.snapshot();
      throw new Error('IndexedDB write failed');
    },
  });
  await run.runner.start();
  assert.equal(counted.processed, 1);
  assert.equal(counted.success, 1);
  assert.equal(run.runner.snapshot().state, 'error');
  assert.equal(run.runner.snapshot().error, 'IndexedDB write failed');
  assert.deepEqual(run.sent, [{ id: 1 }]);
  assert.equal(run.reads(), 1);
  assert.equal(run.finishes.length, 1);
  await run.runner.start();
  await run.runner.resume();
  assert.equal(run.sent.length, 1);
});

test('source and sender programming errors are terminal rather than retried or skipped', async () => {
  for (const options of [
    { nextItem: async () => { throw new Error('Source failed'); } },
    { send: async () => { throw new ReferenceError('Sender bug'); } },
    { send: async () => ({}) },
  ]) {
    const run = harness([item(1), item(2)], options);
    await run.runner.start();
    assert.equal(run.runner.snapshot().state, 'error');
    assert.equal(run.runner.snapshot().processed, 0);
    assert.deepEqual(run.outcomes, []);
    assert.equal(run.finishes.length, 1);
  }
});

test('wall duration freezes paused and terminal, includes the pause after resume', async () => {
  let clock = 1000;
  const entered = deferred();
  const reply = deferred();
  const run = harness([item(1)], {
    now: () => clock,
    send: async () => {
      entered.resolve();
      return reply.promise;
    },
  });
  assert.equal(run.runner.snapshot().durationSeconds, 0);
  const running = run.runner.start();
  await entered.promise;
  clock = 3000;
  run.runner.pause();
  reply.resolve({ status: 200 });
  await running;
  assert.equal(run.runner.snapshot().durationSeconds, 2);
  clock = 10_000;
  assert.equal(run.runner.snapshot().durationSeconds, 2);
  await run.runner.resume();
  assert.equal(run.runner.snapshot().durationSeconds, 9);
  clock = 20_000;
  assert.equal(run.runner.snapshot().durationSeconds, 9);
});

test('stop before start does not read or send; finishes once with zero duration', async () => {
  const run = harness([item(1)], { now: () => 123_000 });
  await run.runner.stop();
  await run.runner.stop();
  await run.runner.start();
  assert.equal(run.reads(), 0);
  assert.deepEqual(run.sent, []);
  assert.equal(run.runner.snapshot().durationSeconds, 0);
  assert.equal(run.finishes.length, 1);
});

test('default sender posts the exact payload and releases the response without reading a body', async (t) => {
  let request;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, options };
    options.signal.addEventListener('abort', () => { cancelled = true; });
    return { status: 204 };
  });
  const transaction = { id: 'test-only', amount: 100 };
  assert.deepEqual(await defaultBrowserSend(transaction), { status: 204 });
  assert.equal(request.url, 'https://ext.umkms.com/nobu/callback/payment-in');
  assert.deepEqual(request.options.headers, {
    'Content-Type': 'application/json', 'x-partner-id': '5e9b0de6328fc22463c0c38f7b58063c',
  });
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.mode, 'cors');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.body, JSON.stringify(transaction));
  assert.equal(cancelled, true);
});

test('default sender timeout is uncertain and never retried', async (t) => {
  const entered = deferred();
  let expire;
  let timeoutDelay;
  let cleared;
  let sends = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    expire = callback;
    timeoutDelay = delay;
    return 123;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { cleared = timer; });
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    sends += 1;
    entered.resolve();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const run = harness([item(1)], { send: defaultBrowserSend });
  const running = run.runner.start();
  await entered.promise;
  assert.equal(timeoutDelay, 30_000);
  expire();
  await running;
  assert.equal(cleared, 123);
  assert.equal(sends, 1);
  assert.equal(run.outcomes[0].uncertain, true);
  assert.equal(run.outcomes[0].success, false);
  assert.equal(run.outcomes[0].status, null);
  assert.equal(run.runner.snapshot().state, 'completed');
});

test('default sender serialization errors terminate without a fetch', async (t) => {
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => { sends += 1; });
  const entry = item(1);
  entry.transaction.self = entry.transaction;
  const run = harness([entry], { send: defaultBrowserSend });
  await run.runner.start();
  assert.equal(sends, 0);
  assert.equal(run.runner.snapshot().state, 'error');
  assert.equal(run.runner.snapshot().processed, 0);
});

test('resume while an in-flight request is pausing preserves the single loop', async () => {
  const entered = deferred();
  const reply = deferred();
  let sends = 0;
  const run = harness([item(1), item(2)], {
    send: async () => {
      sends += 1;
      if (sends === 1) {
        entered.resolve();
        return reply.promise;
      }
      return { status: 200 };
    },
  });
  const running = run.runner.start();
  await entered.promise;
  run.runner.pause();
  run.runner.pause();
  assert.equal(run.runner.resume(), running);
  assert.equal(run.runner.resume(), running);
  assert.equal(run.runner.snapshot().state, 'running');
  reply.resolve({ status: 200 });
  await running;
  assert.equal(sends, 2);
  assert.equal(run.outcomes.length, 2);
  assert.equal(run.finishes.length, 1);
});

test('stop while paused discards a held source item without sending', async () => {
  const entered = deferred();
  const source = deferred();
  const run = harness([item(1)], {
    nextItem: async () => {
      entered.resolve();
      return source.promise;
    },
  });
  const running = run.runner.start();
  await entered.promise;
  run.runner.pause();
  source.resolve(item(1));
  await running;
  assert.equal(run.runner.snapshot().state, 'paused');
  await run.runner.stop();
  assert.equal(run.runner.snapshot().state, 'stopped');
  assert.deepEqual(run.sent, []);
  assert.equal(run.finishes.length, 1);
});

test('response body cleanup failure does not change an established HTTP success', async () => {
  const run = harness([item(1)], {
    send: async () => ({
      status: 204,
      body: { cancel: async () => { throw new Error('Body stream already closed'); } },
    }),
  });
  await run.runner.start();
  assert.equal(run.runner.snapshot().state, 'completed');
  assert.equal(run.outcomes[0].success, true);
  assert.equal(run.outcomes[0].status, 204);
});

test('onFinish runs only after the last result has been persisted', async () => {
  const recording = deferred();
  const saved = deferred();
  let persisted = false;
  let finished = false;
  const run = harness([item(1)], {
    recordResult: async () => {
      recording.resolve();
      await saved.promise;
      persisted = true;
    },
    onFinish: () => {
      assert.equal(persisted, true);
      finished = true;
    },
  });
  const running = run.runner.start();
  await recording.promise;
  assert.equal(finished, false);
  assert.equal(run.runner.snapshot().processed, 1);
  saved.resolve();
  await running;
  assert.equal(finished, true);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const ORIGIN = 'https://support-tools-nine.vercel.app';
const PAGE = `${ORIGIN}/payout.html`;
const UUID = 'a12b34567890abcdef1234567890abcd';
const REQUEST_SOURCE = 'support-tools-inquiry-page';
const RESPONSE_SOURCE = 'support-tools-inquiry-extension';
const REQUEST_ID = 'a12b3456-7890-abcd-ef12-34567890abcd';
const [workerCode, contentCode, manifestText] = await Promise.all([
  readFile(new URL('../extension/nobu-inquiry/background.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/nobu-inquiry/content.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/nobu-inquiry/manifest.json', import.meta.url), 'utf8'),
]);

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function sender(overrides = {}) {
  return { id: 'test-extension', frameId: 0, url: PAGE, tab: { id: 7, url: PAGE }, ...overrides };
}

function worker(fetchImpl = () => { throw new Error('Unexpected mocked fetch'); }) {
  let listener;
  let nextTimer = 0;
  const timers = new Map();
  const cleared = [];
  const calls = [];
  const context = vm.createContext({
    URL, AbortController, TextDecoder,
    chrome: { runtime: { id: 'test-extension', onMessage: { addListener(fn) { listener = fn; } } } },
    fetch(url, options) {
      calls.push({ url, options });
      return fetchImpl(url, options);
    },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) {
      cleared.push(id);
      timers.delete(id);
    },
  });
  vm.runInContext(workerCode, context, { filename: 'background.js' });
  return {
    calls, timers, cleared,
    dispatch(message, from = sender()) {
      const responses = [];
      let resolve;
      const result = new Promise((done) => { resolve = done; });
      const keepAlive = listener(message, from, (response) => {
        responses.push(plain(response));
        resolve(plain(response));
      });
      return { result, keepAlive, responses };
    },
  };
}

function content({ href = PAGE, framed = false, sendImpl } = {}) {
  let listener;
  const posts = [];
  const sent = [];
  const callbacks = [];
  const runtime = {
    lastError: undefined,
    sendMessage(message, callback) {
      sent.push(plain(message));
      callbacks.push(callback);
      if (sendImpl) sendImpl(message, callback, runtime);
    },
  };
  const window = {
    location: { href },
    addEventListener(type, fn) { if (type === 'message') listener = fn; },
    postMessage(message, targetOrigin) { posts.push({ message: plain(message), targetOrigin }); },
  };
  window.top = framed ? {} : window;
  vm.runInNewContext(contentCode, { window, chrome: { runtime }, URL }, { filename: 'content.js' });
  return {
    window, runtime, posts, sent, callbacks,
    emit(data, overrides = {}) {
      listener?.({ data, source: window, origin: ORIGIN, ...overrides });
    },
  };
}

function pageRequest(overrides = {}) {
  return { source: REQUEST_SOURCE, id: REQUEST_ID, type: 'inquiry', uuid: UUID, ...overrides };
}

function pingRequest(overrides = {}) {
  return { source: REQUEST_SOURCE, id: REQUEST_ID, type: 'ping', ...overrides };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('extension limits installation privileges and uses an isolated module worker', () => {
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(manifest.host_permissions, ['http://35.240.247.180/*']);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.permissions, undefined);
  assert.equal(manifest.content_scripts.length, 1);
  const script = manifest.content_scripts[0];
  assert.deepEqual(script.matches, [PAGE, `${PAGE}?*`]);
  assert.equal(script.run_at, 'document_idle');
  assert.equal(script.all_frames, false);
  assert.ok(script.world === undefined || script.world === 'ISOLATED');
});

test('worker ping never fetches; query, hash, default port and optional tab URL are accepted', async () => {
  const instance = worker();
  for (const from of [sender(), sender({ url: `${PAGE}?view=inquiry#result` }),
    sender({ url: 'https://support-tools-nine.vercel.app:443/payout.html', tab: { id: 7 } })]) {
    const request = instance.dispatch({ type: 'ping' }, from);
    assert.equal(request.keepAlive, false);
    assert.deepEqual(await request.result, { ok: true, result: { version: '1.0.0' } });
  }
  assert.equal(instance.calls.length, 0);
  assert.equal(instance.timers.size, 0);
});

test('worker rejects untrusted extension, origin, path, frame and tab senders before fetching', async () => {
  const instance = worker();
  const invalid = [null, undefined, {}, sender({ id: 'another-extension' }),
    sender({ frameId: 1 }), sender({ frameId: undefined }), sender({ tab: undefined }),
    sender({ tab: { id: -1 } }), sender({ tab: { id: '7' } }), sender({ tab: { id: 7, url: `${ORIGIN}/` } }),
    ...['https://evil.test/payout.html', `${ORIGIN}.evil.test/payout.html`,
      'http://support-tools-nine.vercel.app/payout.html', `${ORIGIN}:444/payout.html`,
      `${ORIGIN}/payout.html/`, `${ORIGIN}/payout.htmlx`, `${ORIGIN}/other.html`,
      `https://user@support-tools-nine.vercel.app/payout.html`, 'null', '', undefined]
      .map((url) => sender({ url }))];
  for (const from of invalid) {
    // Explicit undefined must reach the listener rather than the helper's default.
    const request = instance.dispatch({ type: 'inquiry', uuid: UUID }, from === undefined ? {} : from);
    assert.equal((await request.result).ok, false);
  }
  assert.equal(instance.calls.length, 0);
});

test('worker rejects arbitrary commands, noncompact UUIDs and every extra request field', async () => {
  const instance = worker();
  const invalid = [null, [], 'inquiry', {}, { type: 'callback', uuid: UUID },
    { type: 'inquiry' }, { type: 'ping', uuid: UUID },
    ...['', UUID.toUpperCase(), REQUEST_ID, `${UUID}0`, `${UUID}\n`, `g${UUID.slice(1)}`, 1, null]
      .map((uuid) => ({ type: 'inquiry', uuid })),
    ...['url', 'method', 'headers', 'header', 'body', 'source', 'id']
      .flatMap((key) => [{ type: 'inquiry', uuid: UUID, [key]: 'untrusted' }, { type: 'ping', [key]: 'untrusted' }])];
  for (const message of invalid) assert.equal((await instance.dispatch(message).result).ok, false);
  assert.equal(instance.calls.length, 0);
});

test('worker makes exactly one fixed GET and preserves parsed JSON, including non-2xx', async () => {
  for (const status of [200, 422]) {
    const body = '{"responseCode":"2003600","message":"<script>untrusted</script>"}';
    const instance = worker(async () => new Response(body, { status }));
    const request = instance.dispatch({ type: 'inquiry', uuid: UUID });
    assert.equal(request.keepAlive, true);
    assert.deepEqual(await request.result, {
      ok: true,
      result: { status, ok: status === 200, text: body, json: JSON.parse(body) },
    });
    assert.equal(request.responses.length, 1);
    assert.equal(instance.calls.length, 1);
    const { url, options } = instance.calls[0];
    assert.equal(url, 'http://35.240.247.180:6666/nobu/inquiry-status/a12b3456-7890-abcd-ef12-34567890abcd');
    assert.deepEqual(plain({ ...options, signal: undefined }), {
      method: 'GET', headers: { 'X-Partner-Id': '5e9b0de6328fc22463c0c38f7b58063c' },
      credentials: 'omit', redirect: 'error', cache: 'no-store',
    });
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    assert.equal(instance.timers.size, 0);
    assert.deepEqual(instance.cleared, [1]);
  }
});

test('worker formats the reported compact UUID with hyphens in the actual request path', async () => {
  const instance = worker(async () => new Response('{}', { status: 200 }));
  await instance.dispatch({ type: 'inquiry', uuid: 'c310ef5bfedc4932a738d80c2c6c5047' }).result;
  assert.equal(instance.calls[0].url,
    'http://35.240.247.180:6666/nobu/inquiry-status/c310ef5b-fedc-4932-a738-d80c2c6c5047');
});

test('worker preserves non-JSON HTTP errors, JSON primitives and empty responses', async () => {
  for (const [body, status, json] of [['upstream <b>failed</b>', 503, null],
    ['null', 200, null], ['false', 200, false], ['"ok"', 200, 'ok'], [null, 204, null]]) {
    const instance = worker(async () => new Response(body, { status }));
    assert.deepEqual(await instance.dispatch({ type: 'inquiry', uuid: UUID }).result, {
      ok: true, result: { status, ok: status < 300, text: body ?? '', json },
    });
  }
});

test('worker streaming decoder preserves UTF-8 split across chunks', async () => {
  const bytes = new TextEncoder().encode('đồng 日本語');
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }));
  const instance = worker(async () => response);
  assert.equal((await instance.dispatch({ type: 'inquiry', uuid: UUID }).result).result.text, 'đồng 日本語');
});

test('worker rejects oversized streamed bytes without reading the remaining body and releases the tab', async () => {
  let reads = 0;
  let released = 0;
  let first = true;
  const instance = worker(async () => {
    if (!first) return new Response('recovered');
    first = false;
    return {
      status: 200, ok: true,
      body: { getReader() {
        return {
          async read() { reads++; return { done: false, value: new Uint8Array(1024 * 1024 + 1) }; },
          releaseLock() { released++; },
        };
      } },
    };
  });
  const result = await instance.dispatch({ type: 'inquiry', uuid: UUID }).result;
  assert.deepEqual(result, { ok: false, error: 'Respons inquiry melebihi batas 1 MiB.' });
  assert.equal(reads, 1);
  assert.equal(released, 1);
  assert.equal(instance.calls[0].options.signal.aborted, true);
  assert.equal(instance.timers.size, 0);
  assert.equal((await instance.dispatch({ type: 'inquiry', uuid: UUID }).result).ok, true);
});

test('worker accepts a response at the exact byte limit', async () => {
  const body = 'x'.repeat(1024 * 1024);
  const instance = worker(async () => new Response(body));
  const response = await instance.dispatch({ type: 'inquiry', uuid: UUID }).result;
  assert.equal(response.ok, true);
  assert.equal(response.result.text, body);
});

test('network and stream errors expose no upstream details, never retry and release the tab', async () => {
  for (const fail of [() => { throw new Error('secret network details'); },
    () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('secret body details')); } }))]) {
    let first = true;
    const instance = worker(async () => {
      if (first) { first = false; return fail(); }
      return new Response('{}');
    });
    assert.deepEqual(await instance.dispatch({ type: 'inquiry', uuid: UUID }).result,
      { ok: false, error: 'Permintaan inquiry gagal. Hasil inquiry belum diketahui; tidak ada retry otomatis.' });
    assert.equal(instance.calls.length, 1);
    assert.equal(instance.calls[0].options.signal.aborted, true);
    assert.equal(instance.timers.size, 0);
    assert.equal((await instance.dispatch({ type: 'inquiry', uuid: UUID }).result).ok, true);
    assert.equal(instance.calls.length, 2);
  }
});

test('worker times out fetch or body at 20 seconds, even if a mock ignores abort, without retry', async () => {
  for (const stallBody of [false, true]) {
    let first = true;
    const instance = worker(async () => {
      if (!first) return new Response('{}');
      first = false;
      if (!stallBody) return new Promise(() => {});
      return { status: 200, ok: true, body: { getReader() {
        return { read: () => new Promise(() => {}), releaseLock() {} };
      } } };
    });
    const request = instance.dispatch({ type: 'inquiry', uuid: UUID });
    await Promise.resolve();
    const timer = [...instance.timers.values()][0];
    assert.equal(timer.delay, 20_000);
    timer.callback();
    assert.deepEqual(await request.result, { ok: false, error: 'Inquiry melewati batas waktu. Hasil inquiry belum diketahui; tidak ada retry otomatis.' });
    assert.equal(instance.calls.length, 1);
    assert.equal(instance.calls[0].options.signal.aborted, true);
    assert.equal(instance.timers.size, 0);
    assert.equal((await instance.dispatch({ type: 'inquiry', uuid: UUID }).result).ok, true);
    assert.equal(request.responses.length, 1);
  }
});

test('worker rejects tab overlaps while allowing ping and independent tabs, then accepts later inquiries', async () => {
  const pending = [];
  const instance = worker(() => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  });
  const first = instance.dispatch({ type: 'inquiry', uuid: UUID });
  assert.equal((await instance.dispatch({ type: 'inquiry', uuid: UUID }).result).ok, false);
  assert.equal((await instance.dispatch({ type: 'ping' }).result).ok, true);
  const other = instance.dispatch({ type: 'inquiry', uuid: UUID }, sender({ tab: { id: 8 } }));
  assert.equal(instance.calls.length, 2);
  pending[0].resolve(new Response('{}'));
  pending[1].resolve(new Response('{}'));
  assert.equal((await first.result).ok, true);
  assert.equal((await other.result).ok, true);
  const later = instance.dispatch({ type: 'inquiry', uuid: UUID });
  assert.equal(instance.calls.length, 3);
  pending[2].resolve(new Response('{}'));
  assert.equal((await later.result).ok, true);
});

test('content accepts only top-level production payout URLs, including query and hash', () => {
  for (const href of [PAGE, `${PAGE}?view=1#inquiry`, 'https://support-tools-nine.vercel.app:443/payout.html']) {
    const bridge = content({ href });
    bridge.emit(pingRequest());
    assert.deepEqual(bridge.sent, [{ type: 'ping' }]);
  }
  for (const options of [{ framed: true }, ...[`${ORIGIN}/`, `${PAGE}x`, `${PAGE}/`,
    `${ORIGIN}.evil.test/payout.html`, 'http://support-tools-nine.vercel.app/payout.html',
    `${ORIGIN}:444/payout.html`, 'https://user@support-tools-nine.vercel.app/payout.html']
    .map((href) => ({ href }))]) {
    const bridge = content(options);
    bridge.emit(pageRequest());
    assert.equal(bridge.sent.length, 0);
    assert.equal(bridge.posts.length, 0);
  }
});

test('content rejects foreign window, origin, namespace and unsafe IDs without forwarding', () => {
  const bridge = content();
  for (const overrides of [{ origin: 'null' }, { origin: 'https://evil.test' },
    { origin: `${ORIGIN}.evil.test` }, { source: {} }]) bridge.emit(pageRequest(), overrides);
  for (const id of ['', 'x'.repeat(65), '<script>', 'with space', 'x\ny', 'x\n', 'x\r', 1, null, undefined]) {
    bridge.emit(pageRequest({ id }));
  }
  for (const data of [null, [], 'ping', {}, pageRequest({ source: RESPONSE_SOURCE }),
    pageRequest({ source: 'evil' })]) bridge.emit(data);
  assert.equal(bridge.sent.length, 0);
  assert.equal(bridge.posts.length, 0);
});

test('content rejects unsupported types, UUID forms and URL/method/header/body extras', () => {
  const bridge = content();
  const invalid = [pageRequest({ type: 'callback' }), pageRequest({ type: 'fetch' }),
    pingRequest({ uuid: UUID }),
    ...[undefined, '', UUID.toUpperCase(), REQUEST_ID, `${UUID}\n`, 42, null]
      .map((uuid) => pageRequest({ uuid })),
    ...['url', 'method', 'headers', 'header', 'body', 'extra']
      .flatMap((key) => [pageRequest({ [key]: 'untrusted' }), pingRequest({ [key]: 'untrusted' })])];
  for (const data of invalid) bridge.emit(data);
  assert.equal(bridge.sent.length, 0);
  assert.equal(bridge.posts.length, invalid.length);
  for (const { message, targetOrigin } of bridge.posts) {
    assert.deepEqual(message, { source: RESPONSE_SOURCE, id: REQUEST_ID, ok: false, error: 'Pesan inquiry tidak valid.' });
    assert.equal(targetOrigin, ORIGIN);
  }
});

test('content forwards only command and compact UUID, preserving response envelope and target origin', () => {
  const bridge = content();
  bridge.emit(pageRequest());
  assert.deepEqual(bridge.sent, [{ type: 'inquiry', uuid: UUID }]);
  const result = { status: 503, ok: false, text: '<script>untrusted</script>', json: null };
  bridge.callbacks[0]({ ok: true, result });
  assert.deepEqual(bridge.posts, [{ targetOrigin: ORIGIN,
    message: { source: RESPONSE_SOURCE, id: REQUEST_ID, ok: true, result } }]);
  bridge.emit(pingRequest({ id: 'ping-1' }));
  assert.deepEqual(bridge.sent[1], { type: 'ping' });
  bridge.callbacks[1]({ ok: true, result: { version: '1.0.0' } });
  assert.deepEqual(bridge.posts[1].message,
    { source: RESPONSE_SOURCE, id: 'ping-1', ok: true, result: { version: '1.0.0' } });
});

test('content ignores duplicate pending IDs and permits reuse after completion', () => {
  const bridge = content();
  bridge.emit(pageRequest());
  bridge.emit(pageRequest());
  assert.equal(bridge.sent.length, 1);
  assert.equal(bridge.posts.length, 0);
  bridge.callbacks[0]({ ok: false, error: 'Inquiry masih berlangsung di tab ini.' });
  assert.deepEqual(bridge.posts[0].message, { source: RESPONSE_SOURCE, id: REQUEST_ID,
    ok: false, error: 'Inquiry masih berlangsung di tab ini.' });
  bridge.emit(pageRequest());
  assert.equal(bridge.sent.length, 2);
});

test('content reports runtime disconnects without leaking details and clears pending IDs', () => {
  for (const sendImpl of [(_message, callback, runtime) => {
    runtime.lastError = { message: 'secret runtime details' };
    callback();
    runtime.lastError = undefined;
  }, () => { throw new Error('secret synchronous details'); }, (_message, callback) => callback()]) {
    const bridge = content({ sendImpl });
    bridge.emit(pageRequest());
    bridge.emit(pageRequest());
    assert.equal(bridge.sent.length, 2);
    assert.equal(bridge.posts.length, 2);
    for (const { message } of bridge.posts) {
      assert.equal(message.ok, false);
      assert.equal(message.error, 'Ekstensi inquiry tidak tersedia. Muat ulang halaman. Hasil inquiry belum diketahui; tidak ada retry otomatis.');
    }
  }
});

test('content rechecks the current path before forwarding after same-document navigation', () => {
  const bridge = content();
  bridge.window.location.href = `${ORIGIN}/other.html`;
  bridge.emit(pageRequest());
  assert.equal(bridge.sent.length, 0);
});

test('page, isolated content and worker complete the real message chain with mocked fetch only', async () => {
  const instance = worker(async () => new Response('{"status":"pending"}', { status: 200 }));
  let completion;
  const bridge = content({ sendImpl(message, callback) {
    completion = instance.dispatch(message, sender({ url: `${PAGE}?mode=http#result` })).result.then(callback);
  } });
  bridge.emit(pageRequest());
  await completion;
  assert.equal(instance.calls.length, 1);
  assert.deepEqual(bridge.posts, [{ targetOrigin: ORIGIN, message: {
    source: RESPONSE_SOURCE, id: REQUEST_ID, ok: true,
    result: { status: 200, ok: true, text: '{"status":"pending"}', json: { status: 'pending' } },
  } }]);
});

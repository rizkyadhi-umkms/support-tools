import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { normalizeUuid } from '../payout-core.js';

const source = (await readFile(new URL('../payout-extension.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/, '').replaceAll('export async function', 'async function');

function bridge() {
  let listener;
  let nextId = 0;
  const requests = [];
  const timers = new Map();
  const origin = 'https://support-tools-nine.vercel.app';
  const window = {
    addEventListener(type, handler) { assert.equal(type, 'message'); listener = handler; },
    postMessage(message, target) { assert.equal(target, origin); requests.push(message); },
  };
  const context = vm.createContext({
    window, location: { origin }, normalizeUuid,
    crypto: { randomUUID: () => `request-${++nextId}` },
    setTimeout(callback, delay) { const token = {}; timers.set(token, { callback, delay }); return token; },
    clearTimeout(token) { timers.delete(token); },
  });
  vm.runInContext(source, context);
  const reply = (request, result, overrides = {}) => listener({
    source: window, origin,
    data: { source: 'support-tools-inquiry-extension', id: request.id, ok: true, result },
    ...overrides,
  });
  return { context, requests, timers, reply, window };
}

test('extension ping ignores wrong origins/windows and correlates response IDs', async () => {
  const b = bridge();
  const promise = b.context.checkInquiryExtension();
  const request = b.requests[0];
  b.reply(request, { version: '1.0.0' }, { origin: 'https://evil.example' });
  b.reply(request, { version: '1.0.0' }, { source: {} });
  b.reply({ id: 'unknown' }, { version: '1.0.0' });
  assert.equal(b.timers.size, 1);
  b.reply(request, { version: '1.0.0' });
  assert.equal((await promise).version, '1.0.0');
  assert.equal(b.timers.size, 0);
});

test('inquiry validates UUID before bridge, pings without network, sends compact UUID only', async () => {
  const b = bridge();
  await assert.rejects(b.context.inquiryViaExtension('invalid'), /UUID/);
  assert.equal(b.requests.length, 0);
  const promise = b.context.inquiryViaExtension('21C9084C-5D37-4BC5-8697-9C2A5E4E3EAE');
  assert.equal(b.requests[0].type, 'ping');
  b.reply(b.requests[0], { version: '1.0.0' });
  await Promise.resolve(); await Promise.resolve();
  const request = b.requests[1];
  assert.equal(request.type, 'inquiry');
  assert.equal(request.uuid, '21c9084c5d374bc586979c2a5e4e3eae');
  assert.deepEqual(Object.keys(request).sort(), ['id', 'source', 'type', 'uuid']);
  b.reply(request, { status: 502, ok: false, text: '<upstream error>' });
  const response = await promise;
  assert.equal(response.text, '<upstream error>');
  assert.equal(response.json, null);
  assert.equal(response.ok, false);
  assert.equal(b.timers.size, 0);
});

test('missing extension and lost inquiry reply expire without retry', async () => {
  const b = bridge();
  const ping = b.context.checkInquiryExtension();
  const rejection = assert.rejects(ping, /belum terhubung/);
  const [timer] = b.timers.values();
  assert.equal(timer.delay, 2000);
  timer.callback();
  await rejection;
  assert.equal(b.requests.length, 1);

  const c = bridge();
  const inquiry = c.context.inquiryViaExtension('21c9084c5d374bc586979c2a5e4e3eae');
  c.reply(c.requests[0], { version: '1.0.0' });
  await Promise.resolve(); await Promise.resolve();
  const failed = assert.rejects(inquiry, /belum diketahui/);
  const [deadline] = c.timers.values();
  assert.equal(deadline.delay, 25000);
  deadline.callback();
  await failed;
  assert.equal(c.requests.length, 2);
});

test('extension errors and incompatible versions do not dispatch inquiry', async () => {
  const b = bridge();
  const promise = b.context.inquiryViaExtension('21c9084c5d374bc586979c2a5e4e3eae');
  b.reply(b.requests[0], { version: '0.0.0' });
  await assert.rejects(promise, /Versi/);
  assert.equal(b.requests.length, 1);
  const c = bridge();
  const failure = c.context.checkInquiryExtension();
  c.reply(c.requests[0], undefined, { data: { source: 'support-tools-inquiry-extension', id: c.requests[0].id, ok: false, error: 'Extension dinonaktifkan' } });
  await assert.rejects(failure, /dinonaktifkan/);
});

test('bridge preserves JSON body and rejects malformed transport results', async () => {
  for (const result of [
    { status: 200, ok: true, text: '{"data":{"network_data":{"latestTransactionStatus":"03"}}}' },
    { status: 0, ok: true, text: '{}' },
  ]) {
    const b = bridge();
    const promise = b.context.inquiryViaExtension('21c9084c5d374bc586979c2a5e4e3eae');
    b.reply(b.requests[0], { version: '1.0.0' });
    await Promise.resolve(); await Promise.resolve();
    b.reply(b.requests[1], result);
    if (result.status === 0) await assert.rejects(promise, /tidak valid/);
    else assert.equal((await promise).json.data.network_data.latestTransactionStatus, '03');
    assert.equal(b.timers.size, 0);
  }
});

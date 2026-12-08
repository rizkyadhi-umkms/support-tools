import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizeUuid, inquiryUrl, requestJson, createCallbackPayload, fieldsFromInquiry,
} from '../payout-core.js';

const UUID = 'A12B3456-7890-ABCD-EF12-34567890ABCD';
const COMPACT = 'a12b34567890abcdef1234567890abcd';
const OTHER = '00000000000000000000000000000000';
const BASE = 'https://example.test/nobu/inquiry-status';

function fields(overrides = {}) {
  return {
    responseCode: '2003600',
    responseMessage: 'Successful',
    originalPartnerReferenceNo: UUID,
    serviceCode: '36',
    currency: 'IDR',
    value: '12345678901234567890.00100',
    beneficiaryAccountNo: '00123456789',
    beneficiaryBankCode: 'NOU',
    sourceAccountNo: '10*6',
    latestTransactionStatus: '03',
    transactionStatusDesc: 'Pending',
    referenceNumber: '000987654321',
    beneficiaryAccountName: 'Nama Penerima',
    referenceNo: '000987654321',
    ...overrides,
  };
}

function inquiry(overrides = {}) {
  const input = fields();
  return {
    data: {
      transaction_id: UUID,
      amount: 0,
      network_data: {
        responseCode: input.responseCode,
        responseMessage: input.responseMessage,
        originalPartnerReferenceNo: input.originalPartnerReferenceNo,
        serviceCode: input.serviceCode,
        amount: { currency: input.currency, value: input.value },
        beneficiaryAccountNo: input.beneficiaryAccountNo,
        beneficiaryBankCode: input.beneficiaryBankCode,
        sourceAccountNo: input.sourceAccountNo,
        latestTransactionStatus: input.latestTransactionStatus,
        transactionStatusDesc: input.transactionStatusDesc,
        referenceNumber: input.referenceNumber,
        additionalInfo: {
          beneficiaryAccountName: input.beneficiaryAccountName,
          referenceNo: input.referenceNo,
        },
        ...overrides,
      },
    },
  };
}

function mockDeadline(t) {
  const state = { callbacks: [], delays: [], cleared: [] };
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    state.callbacks.push(callback);
    state.delays.push(delay);
    return state.callbacks.length;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { state.cleared.push(timer); });
  return state;
}

test('UUID normalization accepts both forms, casing, and surrounding whitespace', () => {
  assert.equal(normalizeUuid(UUID), COMPACT);
  assert.equal(normalizeUuid(COMPACT.toUpperCase()), COMPACT);
  assert.equal(normalizeUuid(` \n${UUID}\t `), COMPACT);
  for (const invalid of [null, undefined, 123, {}, '', ' ', COMPACT.slice(1), `${COMPACT}0`,
    `g${COMPACT.slice(1)}`, 'a12b34567890-abcd-ef12-34567890abcd', `{${UUID}}`, `urn:uuid:${UUID}`, `${UUID}\nx`]) {
    assert.throws(() => normalizeUuid(invalid), /UUID transaksi tidak valid/);
  }
});

test('inquiry URL uses canonical hyphenated UUID for compact and dashed input', () => {
  const canonical = UUID.toLowerCase();
  assert.equal(inquiryUrl(`${BASE}///`, UUID), `${BASE}/${canonical}`);
  assert.equal(inquiryUrl('https://example.test', COMPACT), `https://example.test/${canonical}`);
  assert.equal(inquiryUrl('http://example.test:6666/nobu/inquiry-status/', UUID, 'http:'),
    `http://example.test:6666/nobu/inquiry-status/${canonical}`);
  assert.equal(inquiryUrl('https://example.test/nobu/inquiry-status', UUID, 'http:'), `${BASE}/${canonical}`);
  for (const input of ['c310ef5bfedc4932a738d80c2c6c5047', 'C310EF5B-FEDC-4932-A738-D80C2C6C5047']) {
    assert.equal(inquiryUrl(BASE, input), `${BASE}/c310ef5b-fedc-4932-a738-d80c2c6c5047`);
  }
});

test('inquiry URL rejects malformed URLs, credentials, query, and fragments', () => {
  for (const invalid of [undefined, '', '/nobu/inquiry-status', 'example.test/path',
    'ftp://example.test/path', 'javascript:alert(1)', 'https://user@example.test/path',
    'https://user:secret@example.test/path', `${BASE}?x=1`, `${BASE}#part`, `${BASE}?`, `${BASE}#`]) {
    assert.throws(() => inquiryUrl(invalid, UUID));
  }
  assert.throws(() => inquiryUrl(BASE, 'not-a-uuid'), /UUID transaksi tidak valid/);
});

test('HTTPS page blocks HTTP inquiry explicitly before a request can be built', () => {
  assert.throws(() => inquiryUrl('http://example.test/nobu/inquiry-status', UUID),
    /Mixed content: halaman HTTPS.*endpoint HTTP.*Tidak ada permintaan yang dikirim/);
});

test('callback payload has exact nesting, retains pending status, precision, and leading zeros', () => {
  const input = fields();
  const before = structuredClone(input);
  assert.deepEqual(createCallbackPayload(input), {
    responseCode: '2003600',
    responseMessage: 'Successful',
    originalPartnerReferenceNo: COMPACT,
    serviceCode: '36',
    amount: { currency: 'IDR', value: '12345678901234567890.00100' },
    beneficiaryAccountNo: '00123456789',
    beneficiaryBankCode: 'NOU',
    sourceAccountNo: '10*6',
    latestTransactionStatus: '03',
    transactionStatusDesc: 'Pending',
    referenceNumber: '000987654321',
    additionalInfo: { beneficiaryAccountName: 'Nama Penerima', referenceNo: '000987654321' },
  });
  assert.deepEqual(input, before);
});

test('every callback field must be supplied as a nonempty string', () => {
  for (const name of Object.keys(fields())) {
    for (const value of [undefined, null, '', ' \t ', 0, {}, []]) {
      assert.throws(() => createCallbackPayload(fields({ [name]: value })), new RegExp(name));
    }
  }
  assert.throws(() => createCallbackPayload(), /responseCode/);
  assert.throws(() => createCallbackPayload(fields({ originalPartnerReferenceNo: 'not-a-uuid' })), /UUID/);
});

test('amount validates decimal syntax without coercion or precision loss', () => {
  for (const value of ['0', '0.00', '0001.2300', '999999999999999999999999999999.00000000001']) {
    assert.equal(createCallbackPayload(fields({ value })).amount.value, value);
  }
  for (const value of ['-1', '-0', '+1', '1e3', '1E+3', 'NaN', 'Infinity', '.5', '1.', '1,000', '1_000', ' 1', '1 ', '1\n', '0x10']) {
    assert.throws(() => createCallbackPayload(fields({ value })), /Nominal/);
  }
});

test('inquiry mapping preserves network values, pending status, and original response', () => {
  const json = inquiry();
  const before = structuredClone(json);
  assert.deepEqual(fieldsFromInquiry(json, UUID), fields({ originalPartnerReferenceNo: COMPACT }));
  assert.deepEqual(json, before);
});

test('missing and null inquiry values remain empty; only sample metadata has defaults', () => {
  const json = { data: { amount: 0, network_data: {} } };
  const expected = {
    responseCode: '', responseMessage: '', originalPartnerReferenceNo: COMPACT,
    serviceCode: '36', currency: 'IDR', value: '', beneficiaryAccountNo: '',
    beneficiaryBankCode: 'NOU', sourceAccountNo: '10*6', latestTransactionStatus: '',
    transactionStatusDesc: '', referenceNumber: '', beneficiaryAccountName: '', referenceNo: '',
  };
  assert.deepEqual(fieldsFromInquiry(json, UUID), expected);
  assert.deepEqual(fieldsFromInquiry({ data: { amount: 0, network_data: {
    responseCode: null, responseMessage: null, amount: null, additionalInfo: null,
    latestTransactionStatus: null, transactionStatusDesc: null,
  } } }, UUID), expected);
  assert.throws(() => createCallbackPayload(fieldsFromInquiry(json, UUID)), /responseCode/);
});

test('inquiry requires an actual network_data object, never substituting outer amount', () => {
  for (const json of [null, undefined, {}, { data: null }, { data: { amount: 0 } },
    ...[null, false, 'network', 12, []].map((network_data) => ({ data: { amount: 0, network_data } }))]) {
    assert.throws(() => fieldsFromInquiry(json, UUID), /data\.network_data/);
  }
});

test('reference fields cross-fill only from actual returned reference values', () => {
  const noTop = inquiry({ referenceNumber: null });
  assert.equal(fieldsFromInquiry(noTop, UUID).referenceNumber, '000987654321');
  const noAdditional = inquiry({ additionalInfo: { beneficiaryAccountName: 'Nama' } });
  assert.equal(fieldsFromInquiry(noAdditional, UUID).referenceNo, '000987654321');
  const distinct = inquiry({ referenceNumber: 'top', additionalInfo: { referenceNo: 'nested' } });
  assert.equal(fieldsFromInquiry(distinct, UUID).referenceNumber, 'top');
  assert.equal(fieldsFromInquiry(distinct, UUID).referenceNo, 'nested');
});

test('numeric inquiry values are strings, including zero without outer-amount fallback', () => {
  const result = fieldsFromInquiry(inquiry({ amount: { value: 0 }, referenceNumber: 123,
    additionalInfo: { referenceNo: 456 }, responseCode: 2003600 }), UUID);
  assert.equal(result.value, '0');
  assert.equal(result.currency, 'IDR');
  assert.equal(result.referenceNumber, '123');
  assert.equal(result.referenceNo, '456');
  assert.equal(result.responseCode, '2003600');
  assert.equal(fieldsFromInquiry(inquiry({ amount: { value: false } }), UUID).value, '');
});

test('transaction_id and every present original partner reference must match requested UUID', () => {
  const matching = inquiry({ originalPartnerReferenceNo: COMPACT.toUpperCase() });
  matching.data.transaction_id = COMPACT;
  matching.originalPartnerReferenceNo = UUID;
  matching.data.originalPartnerReferenceNo = COMPACT;
  assert.equal(fieldsFromInquiry(matching, UUID).originalPartnerReferenceNo, COMPACT);
  for (const invalid of [OTHER, 'invalid', '', null, undefined, 1]) {
    const transaction = inquiry();
    transaction.data.transaction_id = invalid;
    assert.throws(() => fieldsFromInquiry(transaction, UUID), /tidak cocok.*Callback diblokir/);
    for (const level of ['root', 'data', 'network']) {
      const response = inquiry();
      const target = level === 'root' ? response : level === 'data' ? response.data : response.data.network_data;
      target.originalPartnerReferenceNo = invalid;
      assert.throws(() => fieldsFromInquiry(response, UUID), /tidak cocok.*Callback diblokir/);
    }
  }
  const absent = inquiry();
  delete absent.data.transaction_id;
  delete absent.data.network_data.originalPartnerReferenceNo;
  assert.equal(fieldsFromInquiry(absent, UUID).originalPartnerReferenceNo, COMPACT);
});

test('request sends GET once with partner header, no cookies, no redirects, and parses JSON', async (t) => {
  const timer = mockDeadline(t);
  let sends = 0;
  const result = await requestJson('https://example.test/inquiry', {
    partnerId: 'inquiry-partner',
    fetchImpl: async (url, options) => {
      sends += 1;
      assert.equal(url, 'https://example.test/inquiry');
      assert.equal(options.method, 'GET');
      assert.deepEqual(options.headers, { 'X-Partner-Id': 'inquiry-partner' });
      assert.equal(options.credentials, 'omit');
      assert.equal(options.mode, 'cors');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      assert.equal(Object.hasOwn(options, 'body'), false);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.signal.aborted, false);
      return new Response('{"status":"03"}', { status: 200 });
    },
  });
  assert.deepEqual(result, { status: 200, ok: true, text: '{"status":"03"}', json: { status: '03' } });
  assert.equal(sends, 1);
  assert.deepEqual(timer.delays, [30_000]);
  assert.deepEqual(timer.cleared, [1]);
});

test('POST serializes exact callback payload with JSON content type', async (t) => {
  mockDeadline(t);
  const body = createCallbackPayload(fields());
  const result = await requestJson('https://example.test/callback', {
    method: 'POST', body, partnerId: 'callback-partner',
    fetchImpl: async (_url, options) => {
      assert.equal(options.method, 'POST');
      assert.deepEqual(options.headers, {
        'X-Partner-Id': 'callback-partner', 'Content-Type': 'application/json',
      });
      assert.equal(options.body, JSON.stringify(body));
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, { status: 204, ok: true, text: '', json: null });
});

test('non-2xx and non-JSON response bodies are preserved, never retried', async (t) => {
  const timer = mockDeadline(t);
  for (const [status, text, json] of [
    [422, '{"message":"invalid"}', { message: 'invalid' }],
    [500, '<html>upstream error</html>', null],
    [200, '{invalid', null], [200, 'null', null], [200, 'false', false],
  ]) {
    let sends = 0;
    const result = await requestJson('https://example.test/response', {
      partnerId: 'partner', fetchImpl: async () => {
        sends += 1;
        return new Response(text, { status });
      },
    });
    assert.deepEqual(result, { status, ok: status >= 200 && status < 300, text, json });
    assert.equal(sends, 1);
  }
  assert.deepEqual(timer.cleared, [1, 2, 3, 4, 5]);
});

test('network and response-read failures report uncertain outcome and clean timers without retry', async (t) => {
  const timer = mockDeadline(t);
  for (const duringRead of [false, true]) {
    const cause = new TypeError('mock connection failure');
    let sends = 0;
    await assert.rejects(requestJson('https://example.test/failure', {
      partnerId: 'partner', fetchImpl: async () => {
        sends += 1;
        if (!duringRead) throw cause;
        return { status: 200, ok: true, text: async () => { throw cause; } };
      },
    }), (error) => {
      assert.match(error.message, /Hasil transaksi belum diketahui.*tidak ada percobaan ulang otomatis/);
      assert.equal(error.uncertain, true);
      assert.equal(error.cause, cause);
      return true;
    });
    assert.equal(sends, 1);
  }
  assert.deepEqual(timer.cleared, [1, 2]);
});

test('30-second timeout aborts its own signal, reports unknown outcome, and never retries', async (t) => {
  const timer = mockDeadline(t);
  let sends = 0;
  let signal;
  const running = requestJson('https://example.test/timeout', {
    partnerId: 'partner', fetchImpl: async (_url, options) => {
      sends += 1;
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  assert.deepEqual(timer.delays, [30_000]);
  timer.callbacks[0]();
  await assert.rejects(running, (error) => {
    assert.match(error.message, /batas waktu 30 detik.*Hasil transaksi belum diketahui.*tidak ada percobaan ulang otomatis/);
    assert.equal(error.uncertain, true);
    assert.equal(error.cause.name, 'TimeoutError');
    return true;
  });
  assert.equal(signal.aborted, true);
  assert.equal(sends, 1);
  assert.deepEqual(timer.cleared, [1]);
});

test('deadline remains active while reading the response body', async (t) => {
  const timer = mockDeadline(t);
  let signal;
  let reading;
  const entered = new Promise((resolve) => { reading = resolve; });
  const running = requestJson('https://example.test/slow-body', {
    partnerId: 'partner', fetchImpl: async (_url, options) => {
      signal = options.signal;
      return { status: 200, ok: true, text: () => {
        reading();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      } };
    },
  });
  await entered;
  assert.deepEqual(timer.cleared, []);
  timer.callbacks[0]();
  await assert.rejects(running, /batas waktu 30 detik/);
  assert.deepEqual(timer.cleared, [1]);
});

test('each request owns a distinct controller and clears its deadline after success', async (t) => {
  const timer = mockDeadline(t);
  const signals = [];
  const fetchImpl = async (_url, { signal }) => {
    signals.push(signal);
    return new Response('{}');
  };
  await Promise.all([
    requestJson('https://example.test/one', { partnerId: 'partner', fetchImpl }),
    requestJson('https://example.test/two', { partnerId: 'partner', fetchImpl }),
  ]);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(timer.cleared, [1, 2]);
});

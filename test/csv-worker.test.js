import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

const source = await readFile(new URL('../csv-worker.js', import.meta.url), 'utf8');
const headers = [
  'No. Referensi Pengambilan', 'Kode Transaksi', 'Merchant Transaction Number',
  'Nominal Transaksi (Rp)', 'Jumlah (Rp)', 'Penerbit', 'Diterima Dari', 'MPAN', 'MID', 'NMID',
  'Tanggal Transaksi',
];
const paymentDate = '2026-12-03T12:34:56+07:00';
const databaseName = 'csv-worker-test';

function dataRow(date = '2024-02-29', overrides = {}) {
  const values = ['ref-1', 'code-1', 'merchant-1', '10000.00', '9900.00', 'Issuer', 'Payer', 'mpan-1', 'mid-1', 'nmid-1', date];
  for (const [name, value] of Object.entries(overrides)) values[headers.indexOf(name)] = value;
  return values;
}

function csvRecord(row) {
  return row.map((value) => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value).join(',');
}

function csv(rows, names = headers) {
  return new Blob([[names, ...rows].map(csvRecord).join('\r\n')], { type: 'text/csv' });
}

function worker(t) {
  const indexedDB = new IDBFactory();
  const connections = [];
  const messages = [];
  const self = { postMessage: (message) => messages.push(structuredClone(message)) };
  const context = vm.createContext({
    self,
    TextDecoder,
    IDBKeyRange,
    indexedDB: {
      open(...args) {
        const request = indexedDB.open(...args);
        request.addEventListener('success', () => connections.push(request.result));
        return request;
      },
    },
  });
  vm.runInContext(`${source}\nnobuCsvWorker();`, context);
  t.after(() => { for (const connection of connections) connection.close(); });
  return {
    indexedDB,
    messages,
    async send(data) {
      const start = messages.length;
      await self.onmessage({ data });
      return messages.slice(start).filter((message) => message.type !== 'progress');
    },
    async batch(rows, options = {}) {
      return this.send({
        mode: 'batch', file: csv(rows), paymentDate, dateColumn: 'Tanggal Transaksi',
        dateFormat: 'iso', databaseName, ...options,
      });
    },
    async next() {
      const messages = await this.send({ mode: 'batch-next' });
      assert.equal(messages.length, 1);
      return messages[0];
    },
  };
}

function openDatabase(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

test('batch sorts newest first, keeps stable original records and every duplicate', async (t) => {
  const instance = worker(t);
  const duplicate = dataRow('2024-03-01T10:20:30');
  const rows = [dataRow('2024-02-29'), duplicate, [...duplicate], dataRow('2024-03-01 10:20:30')];
  assert.deepEqual(await instance.batch(rows), [{ type: 'batch-ready', rows: 4, headers }]);
  const items = [];
  for (let index = 0; index < rows.length; index++) {
    const message = await instance.next();
    assert.equal(message.type, 'batch-item');
    items.push(message.item);
  }
  assert.deepEqual(items.map((item) => item.record), [2, 3, 4, 1]);
  for (const item of items) {
    assert.deepEqual(item.row, rows[item.record - 1]);
    assert.equal(item.transaction.additionalInfo.paymentDate, paymentDate);
  }
  assert.deepEqual(items[0].transaction, items[1].transaction);
  assert.deepEqual(await instance.next(), { type: 'batch-end' });
  assert.deepEqual(await instance.next(), { type: 'batch-end' });

  // The queue remains available for the main thread's outcome/export connection.
  const database = await openDatabase(instance.indexedDB);
  t.after(() => database.close());
  await new Promise((resolve, reject) => {
    const transaction = database.transaction('outcomes', 'readwrite');
    transaction.objectStore('outcomes').add({ record: 2, status: 200 });
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
  const outcome = await new Promise((resolve, reject) => {
    const request = database.transaction('outcomes').objectStore('outcomes').get(2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.deepEqual(outcome, { record: 2, status: 200 });
});

test('Nobu export DD-MM-YYYY dates sort by calendar date and time, not text', async (t) => {
  const instance = worker(t);
  const dates = ['03-12-2026 17:00:08', '30-11-2026 23:59:59', '03-12-2026 17:00:12', '03-12-2026 17:00:10', '03-12-2026 17:00:08'];
  const result = await instance.batch(dates.map((date) => dataRow(date)), { dateFormat: 'dmy-dash' });
  assert.equal(result[0].type, 'batch-ready');
  const records = [];
  for (const date of dates) records.push((await instance.next()).item.record);
  assert.deepEqual(records, [3, 4, 1, 5, 2]);
  assert.deepEqual(await instance.next(), { type: 'batch-end' });
});

test('strict calendar dates accept leap years, date-only, minutes and seconds', async (t) => {
  for (const [dateFormat, dates] of [
    ['iso', ['2000-02-29', '2024-02-29T23:59:59', '2024-02-29 00:00:00', '0001-01-01', '2024-02-29T12:30', '2024-02-29 00:00']],
    ['dmy', ['29/02/2000', '29/02/2024T23:59:59', '29/02/2024 00:00:00', '01/01/0001', '29/02/2024T12:30', '29/02/2024 00:00']],
    ['dmy-dash', ['29-02-2000', '29-02-2024T23:59:59', '29-02-2024 00:00:00', '01-01-0001', '29-02-2024T12:30', '29-02-2024 00:00']],
  ]) {
    await t.test(dateFormat, async (t) => {
      const instance = worker(t);
      assert.deepEqual(await instance.batch(dates.map((date) => dataRow(date)), { dateFormat }), [
        { type: 'batch-ready', rows: dates.length, headers },
      ]);
      const records = [];
      for (let index = 0; index < dates.length; index++) records.push((await instance.next()).item.record);
      assert.deepEqual(records, [2, 5, 3, 6, 1, 4]);
    });
  }
});

test('invalid calendar and time values reject the complete file before exposing an item', async (t) => {
  const invalid = {
    iso: [
      '2023-02-29', '1900-02-29', '2024-02-30', '2024-04-31', '2024-00-01', '2024-13-01',
      '2024-01-00', '0000-01-01', '2024-02-29T24:00:00', '2024-02-29 23:60:00',
      '2024-02-29 23:59:60', '2024-02-29T12:', '2024-02-29T12:30:00Z',
      '2024-02-29T12:30:00+07:00', '2024-02-29T12:30:00.001', '2024-2-29',
      '29/02/2024', ' 2024-02-29', '2024-02-29 ', '',
      '2024-02-29\n', '2024-02-29\r\n',
      '2024-02-29T', '2024-02-29T12', '2024-02-29T:30', '2024-02-29T12:3',
      '2024-02-29T1:30', '2024-02-29T12:30:', '2024-02-29T12:30:0', '2024-02-29T12:60', '2024-02-29T24:00',
    ],
    dmy: ['29/02/2023', '29/02/1900', '31/04/2024', '00/01/2024', '01/13/2024',
      '01/01/0000', '29/02/2024 24:00:00', '29/02/2024T23:60:00', '29/02/2024T23:59:60',
      '29/02/2024 12:', '29/02/2024T12:30:00Z', '1/02/2024', '2024-02-29', '29/02/2024\n',
      '29/02/2024T', '29/02/2024T12', '29/02/2024T:30', '29/02/2024T12:3',
      '29/02/2024T1:30', '29/02/2024T12:30:', '29/02/2024T12:30:0', '29/02/2024T12:60', '29/02/2024T24:00'],
    'dmy-dash': ['29-02-2023', '29-02-1900', '31-04-2024', '00-01-2024', '01-13-2024',
      '01-01-0000', '29-02-2024 24:00:00', '29-02-2024T23:60:00', '29-02-2024T23:59:60',
      '29-02-2024 12:', '29-02-2024T12:30:00Z', '1-02-2024', '2024-02-29', '29/02/2024',
      '29-02-2024T12:30:', '29-02-2024T12:60', '29-02-2024T24:00', '29-02-2024\n', ''],
  };
  for (const [dateFormat, dates] of Object.entries(invalid)) {
    for (const date of dates) {
      await t.test(`${dateFormat}: ${JSON.stringify(date)}`, async (t) => {
        const instance = worker(t);
        const valid = { iso: '2024-02-29', dmy: '29/02/2024', 'dmy-dash': '29-02-2024' }[dateFormat];
        const result = await instance.batch([dataRow(valid), dataRow(date)], { dateFormat });
        assert.equal(result.length, 1);
        assert.equal(result[0].type, 'error');
        assert.match(result[0].message, /Record data 2: tanggal tidak valid/);
        assert.equal((await instance.next()).type, 'error');
        assert.equal(instance.messages.some((message) => message.type === 'batch-ready' || message.type === 'batch-item'), false);
      });
    }
  }
});

test('late invalid rows cannot expose earlier persisted chunks', async (t) => {
  const instance = worker(t);
  const rows = Array.from({ length: 600 }, () => dataRow());
  rows.push(dataRow('2024-02-30'));
  const [message] = await instance.batch(rows);
  assert.equal(message.type, 'error');
  assert.match(message.message, /Record data 601: tanggal tidak valid/);
  assert.equal((await instance.next()).type, 'error');
  assert.equal(instance.messages.some((message) => message.type === 'batch-ready'), false);
});

test('multiple persisted chunks return all duplicate rows exactly once', async (t) => {
  const instance = worker(t);
  const rows = Array.from({ length: 520 }, () => dataRow());
  assert.deepEqual(await instance.batch(rows), [{ type: 'batch-ready', rows: 520, headers }]);
  for (let record = 1; record <= rows.length; record++) {
    const message = await instance.next();
    assert.equal(message.type, 'batch-item');
    assert.equal(message.item.record, record);
    assert.deepEqual(message.item.row, rows[record - 1]);
  }
  assert.deepEqual(await instance.next(), { type: 'batch-end' });
});

test('quoted CSV preserves commas, doubled quotes, embedded CRLF and UTF-8', async (t) => {
  const instance = worker(t);
  const payer = 'Toko "Maju", café\r\nJakarta 🚀';
  const row = dataRow('2024-02-29', { 'Diterima Dari': payer });
  assert.deepEqual(await instance.batch([row]), [{ type: 'batch-ready', rows: 1, headers }]);
  const { item } = await instance.next();
  assert.deepEqual(item.row, row);
  assert.equal(item.transaction.destinationAccountName, payer);
  assert.equal(item.transaction.additionalInfo.payerName, payer);
});

test('UTF-8 and quoted fields survive file chunk boundaries', async (t) => {
  const instance = worker(t);
  const row = dataRow();
  const prefix = `${csvRecord(headers)}\r\n${csvRecord(row.slice(0, 6))},"`;
  const payer = `${'a'.repeat(256 * 1024 - 1 - Buffer.byteLength(prefix))}🚀,"quoted"\nend`;
  row[6] = payer;
  assert.deepEqual(await instance.batch([row]), [{ type: 'batch-ready', rows: 1, headers }]);
  const { item } = await instance.next();
  assert.deepEqual(item.row, row);
  assert.equal(item.transaction.destinationAccountName, payer);
});

test('batch requires the selected date header, skips empty lines, rejects missing dates', async (t) => {
  await t.test('missing selected header', async (t) => {
    const instance = worker(t);
    const [message] = await instance.batch([dataRow()], { dateColumn: 'Missing Date' });
    assert.equal(message.type, 'error');
    assert.match(message.message, /Header tanggal tidak ditemukan: Missing Date/);
  });
  await t.test('empty physical lines', async (t) => {
    const instance = worker(t);
    const file = new Blob([`\r\n${csvRecord(headers)}\r\n\r\n${csvRecord(dataRow())}\r\n\r\n${csvRecord(dataRow())}\r\n\r\n`]);
    assert.deepEqual(await instance.batch([], { file }), [{ type: 'batch-ready', rows: 2, headers }]);
    assert.equal((await instance.next()).item.record, 1);
    assert.equal((await instance.next()).item.record, 2);
    assert.deepEqual(await instance.next(), { type: 'batch-end' });
  });
  await t.test('missing date cell', async (t) => {
    const instance = worker(t);
    const [message] = await instance.batch([dataRow(), dataRow('')]);
    assert.equal(message.type, 'error');
    assert.match(message.message, /Record data 2: tanggal tidak valid/);
  });
  await t.test('quoted empty record is not an empty physical line', async (t) => {
    const instance = worker(t);
    const file = new Blob([`${csvRecord(headers)}\r\n${csvRecord(dataRow())}\r\n""\r\n`]);
    const [message] = await instance.batch([], { file });
    assert.equal(message.type, 'error');
    assert.match(message.message, /Record data 2: jumlah kolom 1/);
  });
});

test('validate supplies headers without imposing batch date parsing', async (t) => {
  const instance = worker(t);
  const rows = [dataRow('not a date'), dataRow('not a date')];
  assert.deepEqual(await instance.send({ mode: 'validate', file: csv(rows) }), [
    { type: 'done', rows: 2, matched: 0, results: [], offset: 0, headers },
  ]);
});

test('search preserves its payload, matching, offset and ten-result page', async (t) => {
  const instance = worker(t);
  const rows = Array.from({ length: 14 }, (_, index) => dataRow('not a date', {
    'No. Referensi Pengambilan': `ref-${index + 1}`,
  }));
  const [message] = await instance.send({
    mode: 'search', file: csv(rows), column: 'Kode Transaksi', query: ' code-1 ', paymentDate, offset: 2,
  });
  assert.equal(message.type, 'done');
  assert.equal(message.rows, 14);
  assert.equal(message.matched, 14);
  assert.equal(message.offset, 2);
  assert.deepEqual(message.results.map((result) => result.record), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(message.results[0], {
    record: 3,
    transaction: {
      amount: { value: '10000.00', currency: 'IDR' },
      additionalInfo: {
        issuerId: 'Issuer', payerName: 'Payer', merchantId: 'mpan-1', nettAmount: '9900.00',
        callbackUrl: 'https://ext.umkms.com/nobu/v1.0/qr/qr-mpm-notify/', paymentDate,
        subMerchantId: 'mid-1', payerPhoneNumber: 'ref-3', paymentReferenceNo: 'code-1', retrievalReferenceNo: 'ref-3',
      },
      externalStoreId: 'nmid-1', destinationNumber: 'ref-3', originalReferenceNo: 'merchant-1',
      transactionStatusDesc: 'Success', destinationAccountName: 'Payer', latestTransactionStatus: '00',
      originalPartnerReferenceNo: 'merchant-1',
    },
  });
});

/* Loaded as a function so a Blob worker also works when opened via file://. */
function nobuCsvWorker() {
  'use strict';
  const searchColumns = ['No. Referensi Pengambilan', 'Kode Transaksi', 'Merchant Transaction Number'];
  const required = [...searchColumns, 'Nominal Transaksi (Rp)', 'Jumlah (Rp)', 'Penerbit', 'Diterima Dari', 'MPAN', 'MID', 'NMID'];
  let database;
  let batchReady = false;
  let lastKey;
  const datePatterns = {
    iso: /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/,
    dmy: /^(\d{2})\/(\d{2})\/(\d{4})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/,
    'dmy-dash': /^(\d{2})-(\d{2})-(\d{4})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  };

  function dateSortTime(value, format, record) {
    const parts = datePatterns[format].exec(value);
    if (parts && parts[0].length === value.length) {
      const year = Number(parts[format === 'iso' ? 1 : 3]);
      const month = Number(parts[2]);
      const day = Number(parts[format === 'iso' ? 3 : 1]);
      const hour = Number(parts[4] ?? 0);
      const minute = Number(parts[5] ?? 0);
      const second = Number(parts[6] ?? 0);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = month === 2 ? (leap ? 29 : 28) : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
      if (year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days
        && hour <= 23 && minute <= 59 && second <= 59) {
        // Negative calendar keys put newest first without reversing equal-date records.
        return -(((((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute) * 100 + second);
      }
    }
    throw new Error(`Record data ${record}: tanggal tidak valid (${value}).`);
  }

  function openDatabase(name) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        const rows = request.result.createObjectStore('rows', { keyPath: 'record' });
        rows.createIndex('ordered', ['sortTime', 'record'], { unique: true });
        request.result.createObjectStore('outcomes', { keyPath: 'record' });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
    });
  }

  function writeRows(rows) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('rows', 'readwrite');
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Penyimpanan CSV dibatalkan.'));
      const store = transaction.objectStore('rows');
      for (const item of rows) store.add(item);
    });
  }

  function nextBatchItem() {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('rows', 'readonly');
      const range = lastKey ? IDBKeyRange.lowerBound(lastKey, true) : undefined;
      const request = transaction.objectStore('rows').index('ordered').openCursor(range);
      let item;
      let key;
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          const { record, row, transaction: payload } = cursor.value;
          item = { record, row, transaction: payload };
          key = cursor.key;
        }
      };
      transaction.onabort = () => reject(transaction.error || new Error('Pembacaan CSV dibatalkan.'));
      transaction.oncomplete = () => {
        if (key) lastKey = key;
        resolve(item);
      };
    });
  }

  function payload(row, columns, paymentDate) {
    const get = (name) => row[columns.get(name)];
    const reference = get('No. Referensi Pengambilan');
    return {
      amount: { value: get('Nominal Transaksi (Rp)'), currency: 'IDR' },
      additionalInfo: {
        issuerId: get('Penerbit'),
        payerName: get('Diterima Dari'),
        merchantId: get('MPAN'),
        nettAmount: get('Jumlah (Rp)'),
        callbackUrl: 'https://ext.umkms.com/nobu/v1.0/qr/qr-mpm-notify/',
        paymentDate,
        subMerchantId: get('MID'),
        payerPhoneNumber: reference,
        paymentReferenceNo: get('Kode Transaksi'),
        retrievalReferenceNo: reference,
      },
      externalStoreId: get('NMID'),
      destinationNumber: reference,
      originalReferenceNo: get('Merchant Transaction Number'),
      transactionStatusDesc: 'Success',
      destinationAccountName: get('Diterima Dari'),
      latestTransactionStatus: '00',
      originalPartnerReferenceNo: get('Merchant Transaction Number'),
    };
  }

  self.onmessage = async ({ data }) => {
    try {
      const { file, mode, column, query, paymentDate, offset = 0, dateColumn, dateFormat, databaseName } = data;
      if (mode === 'batch-next') {
        if (!batchReady) throw new Error('Antrean batch belum siap.');
        const item = await nextBatchItem();
        self.postMessage(item ? { type: 'batch-item', item } : { type: 'batch-end' });
        return;
      }
      if (!['validate', 'search', 'batch'].includes(mode)) throw new Error('Operasi tidak valid.');
      if (mode === 'batch') {
        if (!dateColumn || !Object.hasOwn(datePatterns, dateFormat) || !databaseName) throw new Error('Pengaturan batch tidak valid.');
        batchReady = false;
        lastKey = undefined;
        database = await openDatabase(databaseName);
      }
      if (mode === 'search' && (!searchColumns.includes(column) || !query.trim())) throw new Error('Pencarian tidak valid.');
      let columns;
      let width = 0;
      let count = 0;
      let matched = 0;
      const results = [];
      let pending = [];

      async function flushRows() {
        if (!pending.length) return;
        await writeRows(pending);
        pending = [];
      }
      let row = [];
      let field = '';
      let state = 'plain';
      let skipLF = false;
      let recordSize = 0;
      let lastProgress = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });

      function emit() {
        const emptyLine = row.length === 0 && field === '' && state === 'plain';
        row.push(field);
        field = '';
        recordSize = 0;
        if (emptyLine || (mode !== 'batch' && row.length === 1 && row[0] === '')) { row = []; return; }
        if (!columns) {
          if (new Set(row).size !== row.length) throw new Error('Header CSV duplikat.');
          columns = new Map(row.map((name, index) => [name, index]));
          const missing = required.filter((name) => !columns.has(name));
          if (missing.length) throw new Error(`Header wajib tidak ditemukan: ${missing.join(', ')}`);
          if (mode === 'batch' && !columns.has(dateColumn)) throw new Error(`Header tanggal tidak ditemukan: ${dateColumn}`);
          width = row.length;
        } else {
          count++;
          if (row.length !== width) throw new Error(`Record data ${count}: jumlah kolom ${row.length}, seharusnya ${width}.`);
          if (mode === 'batch') {
            pending.push({
              record: count,
              row,
              transaction: payload(row, columns, paymentDate),
              sortTime: dateSortTime(row[columns.get(dateColumn)], dateFormat, count),
            });
          }
          if (mode === 'search' && row[columns.get(column)].trim() === query.trim()) {
            if (matched >= offset && results.length < 10) {
              results.push({ record: count, transaction: payload(row, columns, paymentDate) });
            }
            matched++;
          }
        }
        row = [];
      }

      async function parse(text) {
        for (const character of text) {
          if (skipLF) { skipLF = false; if (character === '\n') continue; }
          if (++recordSize > 1024 * 1024) throw new Error('Record CSV melebihi 1.048.576 karakter; periksa delimiter atau tanda kutip.');
          if (state === 'quoted') {
            if (character === '"') state = 'after-quote';
            else field += character;
          } else if (state === 'after-quote' && character === '"') {
            field += '"';
            state = 'quoted';
          } else if (character === ',') {
            row.push(field); field = ''; state = 'plain';
          } else if (character === '\r' || character === '\n') {
            emit(); state = 'plain'; skipLF = character === '\r';
            if (mode === 'batch' && pending.length >= 256) await flushRows();
          } else if (state === 'after-quote') {
            throw new Error(`Record ${count + 1}: karakter setelah tanda kutip penutup.`);
          } else if (character === '"') {
            if (field !== '') throw new Error(`Record ${count + 1}: tanda kutip di field tanpa pembungkus.`);
            state = 'quoted';
          } else {
            field += character;
          }
        }
      }

      const chunkSize = 256 * 1024;
      for (let start = 0; start < file.size; start += chunkSize) {
        const end = Math.min(start + chunkSize, file.size);
        await parse(decoder.decode(await file.slice(start, end).arrayBuffer(), { stream: true }));
        if (mode === 'batch') await flushRows();
        if (Date.now() - lastProgress >= 100) {
          self.postMessage({ type: 'progress', percent: Math.floor(end / file.size * 100), rows: count });
          lastProgress = Date.now();
        }
      }
      await parse(decoder.decode());
      if (state === 'quoted') throw new Error('Tanda kutip CSV tidak ditutup.');
      if (field !== '' || row.length || state === 'after-quote') emit();
      if (!columns) throw new Error('CSV kosong atau tidak memiliki header.');
      const headers = [...columns.keys()];
      if (mode === 'batch') {
        await flushRows();
        batchReady = true;
        self.postMessage({ type: 'batch-ready', rows: count, headers });
      } else {
        self.postMessage({ type: 'done', rows: count, matched, results, offset, ...(mode === 'validate' ? { headers } : {}) });
      }
    } catch (error) {
      batchReady = false;
      if (database) database.close();
      self.postMessage({ type: 'error', message: error.message });
    }
  };
}

/* Loaded as a function so a Blob worker also works when opened via file://. */
function nobuCsvWorker() {
  'use strict';
  const searchColumns = ['No. Referensi Pengambilan', 'Kode Transaksi', 'Merchant Transaction Number'];
  const required = [...searchColumns, 'Nominal Transaksi (Rp)', 'Jumlah (Rp)', 'Penerbit', 'Diterima Dari', 'MPAN', 'MID', 'NMID'];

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
      const { file, mode, column, query, paymentDate, offset = 0 } = data;
      if (mode !== 'validate' && mode !== 'search') throw new Error('Operasi tidak valid.');
      if (mode === 'search' && (!searchColumns.includes(column) || !query.trim())) throw new Error('Pencarian tidak valid.');
      let columns;
      let width = 0;
      let count = 0;
      let matched = 0;
      const results = [];
      let row = [];
      let field = '';
      let state = 'plain';
      let skipLF = false;
      let recordSize = 0;
      let lastProgress = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });

      function emit() {
        row.push(field);
        field = '';
        recordSize = 0;
        if (row.length === 1 && row[0] === '') { row = []; return; }
        if (!columns) {
          if (new Set(row).size !== row.length) throw new Error('Header CSV duplikat.');
          columns = new Map(row.map((name, index) => [name, index]));
          const missing = required.filter((name) => !columns.has(name));
          if (missing.length) throw new Error(`Header wajib tidak ditemukan: ${missing.join(', ')}`);
          width = row.length;
        } else {
          count++;
          if (row.length !== width) throw new Error(`Record data ${count}: jumlah kolom ${row.length}, seharusnya ${width}.`);
          if (mode === 'search' && row[columns.get(column)].trim() === query.trim()) {
            if (matched >= offset && results.length < 10) {
              results.push({ record: count, transaction: payload(row, columns, paymentDate) });
            }
            matched++;
          }
        }
        row = [];
      }

      function parse(text) {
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
        parse(decoder.decode(await file.slice(start, end).arrayBuffer(), { stream: true }));
        if (Date.now() - lastProgress >= 100) {
          self.postMessage({ type: 'progress', percent: Math.floor(end / file.size * 100), rows: count });
          lastProgress = Date.now();
        }
      }
      parse(decoder.decode());
      if (state === 'quoted') throw new Error('Tanda kutip CSV tidak ditutup.');
      if (field !== '' || row.length || state === 'after-quote') emit();
      if (!columns) throw new Error('CSV kosong atau tidak memiliki header.');
      self.postMessage({ type: 'done', rows: count, matched, results, offset });
    } catch (error) {
      self.postMessage({ type: 'error', message: error.message });
    }
  };
}

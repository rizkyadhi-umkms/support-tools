import { CallbackRunner, defaultBrowserSend } from './csv-callback-runner.js';

const element = (id) => document.getElementById(id);
const start = element('callback-start');
const pause = element('callback-pause');
const stop = element('callback-stop');
const dateColumn = element('callback-date-column');
const dateFormat = element('callback-date-format');
const confirm = element('callback-confirm');
const status = element('callback-status');
const summary = element('callback-summary');
const progress = element('callback-progress');
const logButton = element('callback-log');
const failedButton = element('callback-failed');
const fileInput = element('csv-file');
const date = element('payment-date');
let file;
let total = 0;
let headers = [];
let worker;
let database;
let databaseName;
let runner;
let pendingItem;
let preparing = false;
let finished = false;
let exporting = false;
let snapshot;
let cleanup = Promise.resolve();
let generation = 0;
let runConfig;
const singleDialog = element('single-callback-confirm');
const singlePreview = element('single-callback-preview');
const singleStatus = element('single-callback-status');
const attemptedRecords = new Set();
const singleOutcomes = new Map();
let singleSelection;
let singleBusy = false;

function active() {
  return preparing || (runner && !['stopped', 'completed', 'error'].includes(runner.snapshot().state));
}

function controls() {
  const busy = active() || singleBusy;
  fileInput.disabled = Boolean(busy || exporting);
  date.disabled = Boolean(busy);
  element('payment-date-now').disabled = Boolean(busy);
  dateColumn.disabled = !file || Boolean(busy) || finished;
  dateFormat.disabled = Boolean(busy) || finished;
  confirm.disabled = Boolean(busy) || finished;
  start.disabled = !file || !confirm.checked || Boolean(busy) || finished || exporting;
  pause.disabled = !runner || !['running', 'pausing', 'paused'].includes(runner.snapshot().state);
  pause.textContent = runner && ['paused', 'pausing'].includes(runner.snapshot().state) ? 'Lanjutkan' : 'Pause';
  stop.disabled = !active() || runner?.snapshot().state === 'stopping';
  logButton.disabled = !database || !finished || exporting;
  failedButton.disabled = logButton.disabled || !snapshot?.failed;
  element('search-form').inert = singleBusy;
  for (const button of document.querySelectorAll('[data-callback-record]')) {
    button.disabled = !file || Boolean(busy) || attemptedRecords.has(Number(button.dataset.callbackRecord));
    const outcome = singleOutcomes.get(Number(button.dataset.callbackRecord));
    if (outcome) button.closest('article').querySelector('.single-callback-feedback').textContent = outcome;
  }
}

function draw(value) {
  snapshot = value;
  const labels = { idle: 'Siap', running: 'Berjalan', pausing: 'Menunggu request selesai untuk Pause', paused: 'Dijeda', stopping: 'Menunggu request selesai untuk Stop', stopped: 'STOPPED', completed: 'PROSES SELESAI', error: 'ERROR' };
  status.textContent = `${labels[value.state]}${value.error ? `: ${value.error}` : ''}`;
  progress.max = Math.max(1, value.total);
  progress.value = value.processed;
  summary.textContent = [
    `=== ${labels[value.state]} ===`,
    `Durasi Proses       : ${value.durationSeconds.toFixed(2)}s`,
    `Total Data          : ${value.total}`,
    `Total Data Diproses : ${value.processed}`,
    `Berhasil Callback   : ${value.success}`,
    `Dilewati (Skip)     : 0 (seluruh baris data diproses)`,
    `Gagal / Error       : ${value.failed}`,
    `Belum Diproses      : ${value.remaining}`,
    `Sempat di-retry     : 0 (tanpa retry)`,
    `Log JSON            : callback-transactions.json${finished && database ? ' — tersedia untuk diunduh' : ' — belum diunduh'}`,
    `CSV gagal           : failed-transactions.csv${finished && database && value.failed ? ' — tersedia untuk diunduh' : ' — tidak ada file diunduh'}`,
  ].join('\n');
  controls();
}

function dispose() {
  worker?.terminate();
  worker = undefined;
  database?.close();
  database = undefined;
  const name = databaseName;
  databaseName = undefined;
  if (!name) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error);
    request.onblocked = () => { status.textContent = 'Menunggu penyimpanan antrean lama ditutup.'; };
  });
}

fileInput.addEventListener('change', () => {
  singleSelection = undefined;
  if (singleDialog.open) singleDialog.close();
  attemptedRecords.clear();
  singleOutcomes.clear();
  singleStatus.textContent = '';
  generation++;
  file = undefined;
  runner = undefined;
  finished = false;
  total = 0;
  confirm.checked = false;
  snapshot = undefined;
  dateColumn.replaceChildren();
  summary.textContent = 'Total Data: 0';
  progress.value = 0;
  status.textContent = 'Memeriksa CSV…';
  cleanup = dispose();
  cleanup.catch((error) => { status.textContent = `Pembersihan antrean gagal: ${error.message}`; });
  controls();
});

document.addEventListener('csv-ready', ({ detail }) => {
  file = detail.file;
  total = detail.rows;
  headers = detail.headers;
  dateColumn.replaceChildren(new Option('Pilih kolom tanggal', ''), ...headers.map((header) => new Option(header, header)));
  if (headers.includes('Tanggal')) dateColumn.value = 'Tanggal';
  summary.textContent = `Total Data: ${total}`;
  status.textContent = 'Siap. Pilih kolom/format tanggal, periksa paymentDate, lalu konfirmasi pengiriman.';
  controls();
});
confirm.addEventListener('change', controls);

document.addEventListener('csv-results-rendered', controls);
document.addEventListener('csv-single-callback', ({ detail }) => {
  if (!file || singleBusy || active() || singleDialog.open || attemptedRecords.has(detail.record)) return;
  singleSelection = { ...detail, file };
  singlePreview.textContent = `Record data ${detail.record}\n\n${JSON.stringify(singleSelection.transaction, null, 4)}`;
  singleDialog.returnValue = '';
  singleDialog.showModal();
});
singleDialog.addEventListener('close', async () => {
  const accepted = singleDialog.returnValue === 'send';
  singleDialog.returnValue = '';
  const selected = singleSelection;
  singleSelection = undefined;
  if (!accepted || !selected || selected.file !== file || singleBusy || active() || attemptedRecords.has(selected.record)) return;
  singleBusy = true;
  attemptedRecords.add(selected.record);
  const show = (text) => {
    singleStatus.textContent = `Record data ${selected.record}: ${text}`;
    selected.feedback.textContent = text;
    singleOutcomes.set(selected.record, text);
  };
  show('Mengirim callback tunggal… Jangan tutup/refresh tab.');
  controls();
  try {
    const response = await defaultBrowserSend(selected.transaction);
    show(`HTTP ${response.status} · ${response.status >= 200 && response.status < 300 ? 'request diterima' : 'request gagal'}. Status HTTP bukan bukti status bisnis final. Satu percobaan selesai; tidak ada retry otomatis.`);
  } catch (error) {
    show(`Hasil callback belum diketahui: ${error.message}. Periksa status transaksi sebelum memutuskan pengiriman ulang; tidak ada retry otomatis.`);
  } finally {
    singleBusy = false;
    controls();
  }
});

function saveOutcome(outcome) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('outcomes', 'readwrite');
    transaction.objectStore('outcomes').add(outcome);
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('Log tidak dapat disimpan.'));
    transaction.onerror = () => {};
  });
}

async function preparationError(error, token) {
  if (token !== generation) return;
  preparing = false;
  finished = true;
  worker?.terminate();
  worker = undefined;
  if (pendingItem) { pendingItem.reject(error); pendingItem = undefined; }
  else {
    status.textContent = `Persiapan gagal: ${error.message}. Tidak ada callback dikirim. Pilih ulang CSV untuk mencoba lagi.`;
    controls();
  }
}

start.addEventListener('click', async () => {
  if (start.disabled || !date.reportValidity() || !dateColumn.reportValidity()) return;
  preparing = true;
  const token = ++generation;
  runConfig = { dateColumn: dateColumn.value, dateFormat: dateFormat.value, paymentDate: date.value };
  controls();
  try {
    await cleanup;
    if (token !== generation || !preparing) return;
    databaseName = `nobu-callback-${crypto.randomUUID()}`;
    const url = URL.createObjectURL(new Blob([`(${globalThis.nobuCsvWorker.toString()})();`], { type: 'text/javascript' }));
    try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
    worker.onerror = () => preparationError(new Error('Worker CSV gagal.'), token);
    worker.onmessage = async ({ data }) => {
      if (token !== generation) return;
      try {
        if (data.type === 'progress') {
          status.textContent = `Menyiapkan antrean terbaru dahulu: ${data.percent}% · ${data.rows} record. Belum mengirim callback.`;
        } else if (data.type === 'error') {
          await preparationError(new Error(data.message), token);
        } else if (data.type === 'batch-ready') {
          const open = indexedDB.open(databaseName);
          const opened = await new Promise((resolve, reject) => {
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
          });
          if (token !== generation || !preparing) { opened.close(); return; }
          database = opened;
          preparing = false;
          runner = new CallbackRunner({
            total: data.rows,
            nextItem: () => new Promise((resolve, reject) => {
              pendingItem = { resolve, reject };
              worker.postMessage({ mode: 'batch-next' });
            }),
            recordResult: saveOutcome,
            onUpdate: draw,
            onFinish: (value) => {
              finished = true;
              worker?.terminate();
              worker = undefined;
              draw(value);
            },
          });
          runner.start();
        } else if (data.type === 'batch-item' || data.type === 'batch-end') {
          const pending = pendingItem;
          pendingItem = undefined;
          pending.resolve(data.type === 'batch-end' ? null : data.item);
        }
      } catch (error) {
        await preparationError(error, token);
      }
    };
    const paymentDate = date.value.replace('T', ' ');
    worker.postMessage({ mode: 'batch', file, paymentDate: paymentDate.length === 16 ? `${paymentDate}:00` : paymentDate, dateColumn: dateColumn.value, dateFormat: dateFormat.value, databaseName });
  } catch (error) {
    await preparationError(error, token);
  }
});

pause.addEventListener('click', () => {
  if (!runner) return;
  if (['paused', 'pausing'].includes(runner.snapshot().state)) runner.resume();
  else runner.pause();
});
stop.addEventListener('click', () => {
  if (preparing) {
    generation++;
    preparing = false;
    finished = true;
    worker?.terminate();
    worker = undefined;
    draw({ state: 'stopped', total, processed: 0, success: 0, failed: 0, remaining: total, durationSeconds: 0, error: null });
  } else runner?.stop();
});

async function exportFile(kind) {
  if (!database || exporting) return;
  exporting = true;
  controls();
  try {
    const parts = [];
    const csv = (row) => row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(',') + '\r\n';
    const failed = kind === 'csv';
    parts.push(failed ? '\uFEFF' + csv(headers) : JSON.stringify({ version: 1, sourceFile: file.name, ...runConfig, summary: snapshot }).slice(0, -1) + ',"transactions":[\n');
    let first = true;
    let chunk = '';
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('outcomes', 'readonly');
      const cursor = transaction.objectStore('outcomes').openCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (!entry) return;
        if (!failed || !entry.value.success) {
          chunk += failed ? csv(entry.value.row) : `${first ? '' : ',\n'}${JSON.stringify(entry.value)}`;
          first = false;
          if (chunk.length >= 256 * 1024) { parts.push(chunk); chunk = ''; }
        }
        entry.continue();
      };
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Log tidak dapat dibaca.'));
      transaction.onerror = () => {};
    });
    parts.push(chunk);
    if (!failed) parts.push('\n]}');
    const url = URL.createObjectURL(new Blob(parts, { type: failed ? 'text/csv;charset=utf-8' : 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = failed ? 'failed-transactions.csv' : 'callback-transactions.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    status.textContent = `Unduhan ${link.download} diminta. Periksa folder unduhan browser.`;
  } catch (error) {
    status.textContent = `Unduhan gagal: ${error.message}`;
  } finally {
    exporting = false;
    controls();
  }
}
logButton.addEventListener('click', () => exportFile('json'));
failedButton.addEventListener('click', () => exportFile('csv'));
window.addEventListener('beforeunload', (event) => {
  if (!active() && !singleBusy) return;
  event.preventDefault();
  event.returnValue = '';
});
window.addEventListener('pagehide', () => { dispose().catch(() => {}); });
controls();

(() => {
  'use strict';
  const element = (id) => document.getElementById(id);
  const fileInput = element('csv-file');
  const form = element('search-form');
  const searchButton = element('search-button');
  const column = element('search-column');
  const query = element('search-value');
  const date = element('payment-date');
  const status = element('status');
  const progress = element('progress');
  const cancel = element('cancel');
  const results = element('results');
  const list = element('result-list');
  const summary = element('result-summary');
  const previous = element('previous');
  const next = element('next');
  let worker;
  let selectedFile;
  let ready = false;
  let currentSearch;
  let pageOffset = 0;

  function message(text, error = false) {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  }

  function stop() {
    if (worker) worker.terminate();
    worker = undefined;
    progress.hidden = true;
    cancel.hidden = true;
    searchButton.disabled = !ready;
    previous.disabled = next.disabled = true;
  }

  function clearResults() {
    results.hidden = true;
    list.replaceChildren();
    currentSearch = undefined;
    pageOffset = 0;
  }

  function render(data) {
    results.hidden = false;
    list.replaceChildren();
    pageOffset = data.offset;
    summary.textContent = data.matched
      ? `${data.matched.toLocaleString('id-ID')} transaksi cocok. Menampilkan ${data.offset + 1}–${data.offset + data.results.length}.`
      : 'Transaksi tidak ditemukan.';
    for (const result of data.results) {
      const container = document.createElement('article');
      container.className = 'field';
      const label = document.createElement('label');
      const output = document.createElement('textarea');
      output.id = `json-record-${result.record}`;
      output.readOnly = true;
      output.spellcheck = false;
      output.value = JSON.stringify(result.transaction, null, 4);
      label.htmlFor = output.id;
      label.textContent = `Record data ${result.record}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Copy JSON';
      const callbackButton = document.createElement('button');
      callbackButton.type = 'button';
      callbackButton.textContent = 'Request callback';
      callbackButton.dataset.callbackRecord = String(result.record);
      const callbackFeedback = document.createElement('span');
      callbackFeedback.className = 'hint single-callback-feedback';
      callbackFeedback.setAttribute('role', 'status');
      callbackButton.addEventListener('click', () => {
        if (callbackButton.disabled) return;
        document.dispatchEvent(new CustomEvent('csv-single-callback', {
          detail: { record: result.record, transaction: result.transaction, feedback: callbackFeedback },
        }));
      });
      const feedback = document.createElement('span');
      feedback.className = 'hint';
      feedback.setAttribute('role', 'status');
      button.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(output.value);
          feedback.textContent = 'JSON disalin.';
        } catch {
          output.focus();
          output.select();
          feedback.textContent = 'Clipboard tidak tersedia. JSON dipilih; gunakan Ctrl+C / Cmd+C.';
        }
      });
      const actions = document.createElement('div');
      actions.className = 'row';
      actions.append(button, callbackButton);
      container.append(label, output, actions, feedback, callbackFeedback);
      list.append(container);
    }
    previous.disabled = data.offset === 0;
    next.disabled = data.offset + data.results.length >= data.matched;
    document.dispatchEvent(new Event('csv-results-rendered'));
  }

  function run(request) {
    stop();
    searchButton.disabled = true;
    previous.disabled = next.disabled = true;
    progress.value = 0;
    progress.hidden = false;
    cancel.hidden = false;
    message(request.mode === 'validate' ? 'Memeriksa header dan struktur CSV…' : 'Mencari transaksi…');
    try {
      const url = URL.createObjectURL(new Blob([`(${nobuCsvWorker.toString()})();`], { type: 'text/javascript' }));
      try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          progress.value = data.percent;
          message(`${request.mode === 'validate' ? 'Memeriksa' : 'Mencari'}: ${data.percent}% · ${data.rows.toLocaleString('id-ID')} record.`);
        } else if (data.type === 'error') {
          stop();
          ready = false;
          searchButton.disabled = true;
          clearResults();
          message(`Gagal: ${data.message} Pilih ulang file untuk memulai.`, true);
        } else if (data.type === 'done') {
          ready = true;
          stop();
          message(`${selectedFile.name} · ${data.rows.toLocaleString('id-ID')} record. ${request.mode === 'validate' ? 'Siap dicari.' : 'Pencarian selesai.'}`);
          if (request.mode === 'validate') document.dispatchEvent(new CustomEvent('csv-ready', { detail: { file: selectedFile, rows: data.rows, headers: data.headers } }));
          if (request.mode === 'search') render(data);
        }
      };
      worker.onerror = () => {
        stop();
        ready = false;
        searchButton.disabled = true;
        clearResults();
        message('Worker gagal. Pastikan browser mendukung Web Worker dan mengizinkan worker Blob. Pilih ulang file untuk mencoba lagi.', true);
      };
      worker.postMessage({ ...request, file: selectedFile });
    } catch (error) {
      stop();
      ready = false;
      searchButton.disabled = true;
      clearResults();
      message(`Tidak dapat memulai pembacaan: ${error.message}`, true);
    }
  }

  fileInput.addEventListener('change', () => {
    ready = false;
    stop();
    clearResults();
    selectedFile = fileInput.files[0];
    if (!selectedFile) { message('Belum ada file dipilih.'); return; }
    run({ mode: 'validate' });
  });

  function resetSearch() {
    clearResults();
    if (!ready) return;
    stop();
    message('Parameter berubah. Klik Cari transaksi untuk hasil baru.');
  }

  function setCurrentDate() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    date.value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }
  setCurrentDate();
  element('payment-date-now').addEventListener('click', () => {
    setCurrentDate();
    resetSearch();
  });
  column.addEventListener('change', resetSearch);
  query.addEventListener('input', resetSearch);
  date.addEventListener('input', resetSearch);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!ready) return;
    query.setCustomValidity(query.value.trim() ? '' : 'Isi nilai pencarian.');
    if (!form.reportValidity()) return;
    const paymentDate = date.value.replace('T', ' ');
    clearResults();
    currentSearch = {
      mode: 'search', column: column.value, query: query.value.trim(),
      paymentDate: paymentDate.length === 16 ? paymentDate + ':00' : paymentDate,
    };
    run({ ...currentSearch, offset: 0 });
  });
  query.addEventListener('input', () => query.setCustomValidity(''));
  previous.addEventListener('click', () => run({ ...currentSearch, offset: Math.max(0, pageOffset - 10) }));
  next.addEventListener('click', () => run({ ...currentSearch, offset: pageOffset + 10 }));
  cancel.addEventListener('click', () => {
    stop();
    clearResults();
    message(ready ? 'Pencarian dibatalkan. File tetap siap dicari.' : 'Pemeriksaan dibatalkan. Pilih ulang file untuk memulai.');
  });
})();

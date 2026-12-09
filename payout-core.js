const UUID_PATTERN = /^(?:[\da-f]{32}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;
const AMOUNT_PATTERN = /^\d+(?:\.\d+)?$/;
const CALLBACK_FIELDS = [
  'responseCode', 'responseMessage', 'originalPartnerReferenceNo', 'serviceCode',
  'currency', 'value', 'beneficiaryAccountNo', 'beneficiaryBankCode', 'sourceAccountNo',
  'latestTransactionStatus', 'transactionStatusDesc', 'referenceNumber',
  'beneficiaryAccountName', 'referenceNo',
];

export function normalizeUuid(input) {
  if (typeof input !== 'string' || !UUID_PATTERN.test(input.trim())) {
    throw new Error('UUID transaksi tidak valid. Gunakan format UUID 8-4-4-4-12 atau 32 karakter heksadesimal.');
  }
  return input.trim().replaceAll('-', '').toLowerCase();
}

export function inquiryUrl(base, uuid, pageProtocol = 'https:') {
  const compact = normalizeUuid(uuid);
  let url;
  try {
    if (typeof base !== 'string' || !base.trim()) throw new TypeError('URL kosong');
    url = new URL(base.trim());
  } catch (cause) {
    throw new Error('URL dasar inquiry tidak valid. Gunakan URL HTTP atau HTTPS lengkap.', { cause });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(base)) {
    throw new Error('URL dasar inquiry harus HTTP atau HTTPS tanpa kredensial, query, atau fragmen.');
  }
  if (pageProtocol === 'https:' && url.protocol === 'http:') {
    throw new Error('Mixed content: halaman HTTPS tidak dapat mengirim inquiry ke endpoint HTTP. Gunakan URL inquiry HTTPS atau buka alat melalui HTTP. Tidak ada permintaan yang dikirim.');
  }
  const canonical = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${canonical}`;
  return url.href;
}

export async function requestJson(url, {
  method = 'GET', body, partnerId, fetchImpl = globalThis.fetch,
} = {}) {
  const headers = { 'X-Partner-Id': partnerId };
  const options = {
    method, headers, credentials: 'omit', mode: 'cors', cache: 'no-store', redirect: 'error',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const controller = new AbortController();
  options.signal = controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Batas waktu permintaan 30 detik terlampaui.', 'TimeoutError'));
  }, 30_000);
  try {
    const response = await fetchImpl(url, options);
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Keep the original response body when the endpoint does not return valid JSON.
    }
    return { status: response.status, ok: response.ok, text, json };
  } catch (cause) {
    const timedOut = controller.signal.aborted || cause?.name === 'TimeoutError';
    const error = new Error(timedOut
      ? 'Permintaan melewati batas waktu 30 detik. Hasil transaksi belum diketahui; tidak ada percobaan ulang otomatis. Periksa status transaksi sebelum mengirim ulang.'
      : 'Permintaan gagal karena jaringan, CORS, atau pengalihan. Hasil transaksi belum diketahui; tidak ada percobaan ulang otomatis. Periksa status transaksi sebelum mengirim ulang.', { cause });
    error.uncertain = true;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function createCallbackPayload(fields) {
  for (const name of CALLBACK_FIELDS) {
    if (typeof fields?.[name] !== 'string' || !fields[name].trim()) {
      throw new Error(`Kolom ${name} wajib diisi dengan teks.`);
    }
  }
  if (!AMOUNT_PATTERN.test(fields.value) || fields.value !== fields.value.trim()) {
    throw new Error('Nominal harus berupa angka desimal nonnegatif tanpa notasi eksponen.');
  }
  return {
    responseCode: fields.responseCode,
    responseMessage: fields.responseMessage,
    originalPartnerReferenceNo: normalizeUuid(fields.originalPartnerReferenceNo),
    serviceCode: fields.serviceCode,
    amount: { currency: fields.currency, value: fields.value },
    beneficiaryAccountNo: fields.beneficiaryAccountNo,
    beneficiaryBankCode: fields.beneficiaryBankCode,
    sourceAccountNo: fields.sourceAccountNo,
    latestTransactionStatus: fields.latestTransactionStatus,
    transactionStatusDesc: fields.transactionStatusDesc,
    referenceNumber: fields.referenceNumber,
    additionalInfo: {
      beneficiaryAccountName: fields.beneficiaryAccountName,
      referenceNo: fields.referenceNo,
    },
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fieldText(value) {
  return typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function checkReference(value, compact) {
  try {
    if (normalizeUuid(value) === compact) return;
  } catch {
    // Invalid response references are also unsafe to use for a callback.
  }
  const error = new Error('Referensi transaksi pada respons inquiry tidak cocok dengan UUID yang diminta. Callback diblokir.');
  error.code = 'INQUIRY_REFERENCE_MISMATCH';
  throw error;
}

export function fieldsFromInquiry(json, uuid) {
  const compact = normalizeUuid(uuid);
  const data = json?.data;
  const network = data?.network_data;
  if (!isObject(network)) {
    throw new Error('Respons inquiry tidak memiliki objek data.network_data. Kolom callback tidak dapat diisi.');
  }
  if (Object.hasOwn(data, 'transaction_id')) checkReference(data.transaction_id, compact);
  for (const source of [json, data, network]) {
    if (Object.hasOwn(source, 'originalPartnerReferenceNo')) {
      checkReference(source.originalPartnerReferenceNo, compact);
    }
  }
  const amount = isObject(network.amount) ? network.amount : {};
  const additionalInfo = isObject(network.additionalInfo) ? network.additionalInfo : {};
  const referenceNumber = fieldText(network.referenceNumber);
  const referenceNo = fieldText(additionalInfo.referenceNo);
  return {
    responseCode: fieldText(network.responseCode),
    responseMessage: fieldText(network.responseMessage),
    originalPartnerReferenceNo: compact,
    serviceCode: fieldText(network.serviceCode) || '36',
    currency: fieldText(amount.currency) || 'IDR',
    value: fieldText(amount.value),
    beneficiaryAccountNo: fieldText(network.beneficiaryAccountNo),
    beneficiaryBankCode: fieldText(network.beneficiaryBankCode) || 'NOU',
    sourceAccountNo: fieldText(network.sourceAccountNo) || '10*6',
    latestTransactionStatus: fieldText(network.latestTransactionStatus),
    transactionStatusDesc: fieldText(network.transactionStatusDesc),
    referenceNumber: referenceNumber || referenceNo,
    beneficiaryAccountName: fieldText(additionalInfo.beneficiaryAccountName),
    referenceNo: referenceNo || referenceNumber,
  };
}

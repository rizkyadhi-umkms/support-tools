import { normalizeUuid, inquiryUrl, requestJson, fieldsFromInquiry, createCallbackPayload } from './payout-core.js';
import { checkInquiryExtension, inquiryViaExtension } from './payout-extension.js';

const element = (id) => document.getElementById(id);
const inquiryForm = element('inquiry-form');
const payloadForm = element('payload-form');
const uuid = element('transaction-uuid');
const INQUIRY_BASE = 'http://35.240.247.180:6666/nobu/inquiry-status';
const INQUIRY_PARTNER_ID = '5e9b0de6328fc22463c0c38f7b58063c';
const curlButton = element('inquiry-copy-curl');
const curlFallback = element('inquiry-curl-fallback');
const curlText = element('inquiry-curl-text');
const status = element('payout-status');
const dialog = element('callback-confirm');
const callbackButton = element('callback-send');
const copyButton = element('payload-copy');
const fields = [...payloadForm.querySelectorAll('input[name]')];
let generated;
let confirmed;
let busy = false;
let referenceMismatch = false;

function message(text, error = false) {
  status.textContent = text;
  status.toggleAttribute('data-error', error);
}

function controls() {
  for (const input of [uuid, ...fields]) input.disabled = busy;
  element('inquiry-send').disabled = busy;
  curlButton.disabled = busy;
  element('payload-generate').disabled = busy;
  callbackButton.disabled = busy || !generated;
  copyButton.disabled = busy || !generated;
}

function invalidate() {
  generated = undefined;
  element('payload-preview').textContent = 'Field berubah. Generate JSON untuk meninjau payload terbaru.';
  controls();
}

function resetPayload() {
  referenceMismatch = false;
  payloadForm.reset();
  for (const field of fields) field.setCustomValidity('');
  invalidate();
}

function updateUrl() {
  uuid.setCustomValidity('');
  try {
    const compact = normalizeUuid(uuid.value);
    // Preview and cURL do not send a request; HTTP runs only in the extension.
    element('inquiry-url').textContent = inquiryUrl(INQUIRY_BASE, compact, 'http:');
    element('originalPartnerReferenceNo').value = compact;
  } catch {
    element('inquiry-url').textContent = 'Isi UUID transaksi yang valid.';
  }
}

uuid.addEventListener('input', () => {
  curlFallback.hidden = true;
  curlText.value = '';
  resetPayload();
  updateUrl();
  element('inquiry-response').textContent = 'UUID berubah. Request inquiry diperlukan untuk UUID ini.';
});
payloadForm.addEventListener('input', (event) => {
  event.target.setCustomValidity?.('');
  invalidate();
});

curlButton.addEventListener('click', async () => {
  if (busy) return;
  let command;
  try {
    const url = inquiryUrl(INQUIRY_BASE, uuid.value, 'http:');
    command = `curl --request GET '${url}' --header 'X-Partner-Id: ${INQUIRY_PARTNER_ID}'`;
  } catch (error) {
    message(error.message, true);
    return;
  }
  try {
    await navigator.clipboard.writeText(command);
    curlFallback.hidden = true;
    message('cURL inquiry disalin. Tidak ada request dikirim.');
  } catch {
    curlText.value = command;
    curlFallback.hidden = false;
    curlText.focus();
    curlText.select();
    message('Clipboard tidak tersedia. cURL dipilih; gunakan Ctrl+C / Cmd+C untuk menyalin.', true);
  }
});

function showResponse(id, response) {
  element(id).textContent = `HTTP ${response.status}\n${response.json !== null ? JSON.stringify(response.json, null, 4) : response.text || '(respons kosong)'}`;
}

inquiryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  let compact;
  try {
    compact = normalizeUuid(uuid.value);
  } catch (error) {
    message(error.message, true);
    return;
  }
  resetPayload();
  element('originalPartnerReferenceNo').value = compact;
  busy = true;
  controls();
  element('inquiry-response').textContent = 'Menunggu respons inquiry…';
  message('Menghubungkan extension dan menjalankan inquiry.');
  try {
    const response = await inquiryViaExtension(compact);
    showResponse('inquiry-response', response);
    if (!response.ok) {
      message(`Inquiry HTTP ${response.status}. Respons tetap ditampilkan; field callback belum diisi.`, true);
      return;
    }
    const mapped = fieldsFromInquiry(response.json, compact);
    for (const field of fields) field.value = mapped[field.name] ?? '';
    message('Respons inquiry diterima. Periksa status dan lengkapi field kosong sebelum Generate JSON.');
  } catch (error) {
    if (error.code === 'INQUIRY_REFERENCE_MISMATCH') referenceMismatch = true;
    message(error.message, true);
    if (element('inquiry-response').textContent === 'Menunggu respons inquiry…') element('inquiry-response').textContent = `Tidak ada respons yang dapat dibaca: ${error.message}`;
  } finally {
    busy = false;
    controls();
  }
});

payloadForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy) return;
  try {
    if (referenceMismatch) throw new Error('Callback diblokir: respons inquiry berbeda transaksi. Ulangi inquiry yang sesuai sebelum melanjutkan.');
    const compact = normalizeUuid(uuid.value);
    if (normalizeUuid(element('originalPartnerReferenceNo').value) !== compact) throw new Error('originalPartnerReferenceNo harus sama dengan UUID transaksi.');
    generated = JSON.stringify(createCallbackPayload(Object.fromEntries(new FormData(payloadForm))), null, 4);
    element('payload-preview').textContent = generated;
    message('JSON dibuat. Periksa seluruh payload sebelum mengirim callback.');
  } catch (error) {
    generated = undefined;
    message(error.message, true);
  }
  controls();
});

copyButton.addEventListener('click', async () => {
  if (!generated || busy) return;
  try {
    await navigator.clipboard.writeText(generated);
    message('JSON disalin.');
  } catch {
    message('Clipboard tidak tersedia. Salin teks dari preview JSON.', true);
  }
});

callbackButton.addEventListener('click', () => {
  if (!generated || busy || dialog.open) return;
  confirmed = generated;
  dialog.returnValue = '';
  element('confirm-payload').textContent = confirmed;
  dialog.showModal();
});

dialog.addEventListener('close', async () => {
  const decision = dialog.returnValue;
  dialog.returnValue = '';
  const body = confirmed;
  confirmed = undefined;
  if (decision !== 'send' || !body || busy) return;
  if (body !== generated) { message('Payload berubah. Generate JSON dan konfirmasi ulang.', true); return; }
  busy = true;
  controls();
  element('callback-response').textContent = 'Menunggu respons callback…';
  message('Callback manual sedang dikirim. Tidak ada retry otomatis.');
  // A second submission always needs a newly generated payload and confirmation.
  generated = undefined;
  try {
    const response = await requestJson('https://ext.umkms.com/nobu/callback/payment-out', {
      method: 'POST', body: JSON.parse(body), partnerId: '80ae49508d9e4393a2adc2d29d1eaa09',
    });
    showResponse('callback-response', response);
    message(`Callback selesai: HTTP ${response.status}. Periksa respons dan status transaksi sebelum tindakan berikutnya.`, !response.ok);
  } catch (error) {
    element('callback-response').textContent = error.message;
    message(error.message, true);
  } finally {
    busy = false;
    controls();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (!busy) return;
  event.preventDefault();
  event.returnValue = '';
});
controls();

element('extension-check').addEventListener('click', async () => {
  const button = element('extension-check');
  button.disabled = true;
  element('extension-status').textContent = 'Memeriksa koneksi extension…';
  try {
    const result = await checkInquiryExtension();
    element('extension-status').textContent = `Extension inquiry v${result.version} terhubung. Tidak ada request ke endpoint.`;
  } catch (error) {
    element('extension-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

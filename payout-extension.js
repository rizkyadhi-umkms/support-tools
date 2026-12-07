import { normalizeUuid } from './payout-core.js';

const PAGE_SOURCE = 'support-tools-inquiry-page';
const EXTENSION_SOURCE = 'support-tools-inquiry-extension';
const pending = new Map();

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || event.origin === 'null') return;
  const message = event.data;
  if (!message || message.source !== EXTENSION_SOURCE || typeof message.id !== 'string') return;
  const request = pending.get(message.id);
  if (!request || typeof message.ok !== 'boolean') return;
  pending.delete(message.id);
  clearTimeout(request.timer);
  if (message.ok) request.resolve(message.result);
  else request.reject(new Error(typeof message.error === 'string' ? message.error : 'Extension gagal memproses inquiry.'));
});

function send(type, uuid) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(type === 'ping'
        ? 'Extension inquiry belum terhubung. Install/aktifkan extension di Chrome desktop, lalu muat ulang halaman.'
        : 'Extension tidak merespons. Hasil inquiry belum diketahui; tidak ada retry otomatis. Periksa extension sebelum mencoba lagi.'));
    }, type === 'ping' ? 2000 : 25000);
    pending.set(id, { resolve, reject, timer });
    window.postMessage({ source: PAGE_SOURCE, id, type, ...(uuid ? { uuid } : {}) }, location.origin);
  });
}

export async function checkInquiryExtension() {
  const result = await send('ping');
  if (result?.version !== '1.0.0') throw new Error('Versi extension inquiry tidak sesuai. Install paket terbaru lalu muat ulang halaman.');
  return result;
}

export async function inquiryViaExtension(uuid) {
  const compact = normalizeUuid(uuid);
  await checkInquiryExtension();
  const response = await send('inquiry', compact);
  if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599 || typeof response.ok !== 'boolean' || typeof response.text !== 'string') {
    throw new Error('Respons extension inquiry tidak valid.');
  }
  // Parse the raw body here, preserving non-JSON errors exactly as returned.
  let json = null;
  try { json = JSON.parse(response.text); } catch { /* Display the original text. */ }
  return { status: response.status, ok: response.ok, text: response.text, json };
}

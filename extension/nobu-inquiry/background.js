const PAGE_ORIGIN = 'https://support-tools-nine.vercel.app';
const PAGE_PATH = '/payout.html';
const INQUIRY_BASE = 'http://35.240.247.180:6666/nobu/inquiry-status/';
const PARTNER_ID = '5e9b0de6328fc22463c0c38f7b58063c';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const activeTabs = new Set();

function isAllowedPage(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === PAGE_ORIGIN && url.pathname === PAGE_PATH
      && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isAllowedSender(sender) {
  return sender?.id === chrome.runtime.id && sender.frameId === 0
    && Number.isInteger(sender.tab?.id) && sender.tab.id >= 0
    && isAllowedPage(sender.url)
    && (sender.tab.url === undefined || isAllowedPage(sender.tab.url));
}

function isValidMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const keys = Object.keys(message);
  if (message.type === 'ping') return keys.length === 1 && keys[0] === 'type';
  return message.type === 'inquiry' && keys.length === 2
    && keys.includes('type') && keys.includes('uuid')
    && typeof message.uuid === 'string' && message.uuid.length === 32
    && /^[0-9a-f]{32}$/.test(message.uuid);
}

async function readBoundedText(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('Respons inquiry melebihi batas 1 MiB.');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

async function inquire(uuid, tabId) {
  activeTabs.add(tabId);
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error('Inquiry melewati batas waktu.'));
    }, TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      (async () => {
        const canonical = `${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`;
        const response = await fetch(`${INQUIRY_BASE}${canonical}`, {
          method: 'GET',
          headers: { 'X-Partner-Id': PARTNER_ID },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        });
        const text = await readBoundedText(response);
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // Preserve non-JSON bodies, including HTTP error responses.
        }
        return { status: response.status, ok: response.ok, text, json };
      })(),
      deadline,
    ]);
    return { ok: true, result };
  } catch (error) {
    controller.abort();
    return {
      ok: false,
      error: timedOut ? 'Inquiry melewati batas waktu. Hasil inquiry belum diketahui; tidak ada retry otomatis.'
        : error?.message === 'Respons inquiry melebihi batas 1 MiB.' ? error.message
          : 'Permintaan inquiry gagal. Hasil inquiry belum diketahui; tidak ada retry otomatis.',
    };
  } finally {
    clearTimeout(timer);
    activeTabs.delete(tabId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAllowedSender(sender)) {
    sendResponse({ ok: false, error: 'Pengirim inquiry tidak diizinkan.' });
    return false;
  }
  if (!isValidMessage(message)) {
    sendResponse({ ok: false, error: 'Pesan inquiry tidak valid.' });
    return false;
  }
  if (message.type === 'ping') {
    sendResponse({ ok: true, result: { version: '1.0.0' } });
    return false;
  }
  if (activeTabs.has(sender.tab.id)) {
    sendResponse({ ok: false, error: 'Inquiry masih berlangsung di tab ini.' });
    return false;
  }
  inquire(message.uuid, sender.tab.id).then(sendResponse);
  return true;
});

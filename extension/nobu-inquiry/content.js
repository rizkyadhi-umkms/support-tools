(() => {
  const PAGE_ORIGIN = 'https://support-tools-nine.vercel.app';
  const PAGE_SOURCE = 'support-tools-inquiry-page';
  const EXTENSION_SOURCE = 'support-tools-inquiry-extension';
  const pendingIds = new Set();

  function isAllowedPage() {
    const url = new URL(window.location.href);
    return window === window.top && url.origin === PAGE_ORIGIN
      && url.pathname === '/payout.html' && !url.username && !url.password;
  }

  function respond(id, response) {
    window.postMessage({ source: EXTENSION_SOURCE, id, ...response }, PAGE_ORIGIN);
  }

  if (!isAllowedPage()) return;

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== PAGE_ORIGIN || !isAllowedPage()) return;
    const message = event.data;
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || message.source !== PAGE_SOURCE || typeof message.id !== 'string'
      || message.id.length < 1 || message.id.length > 64 || /[^A-Za-z0-9_-]/.test(message.id)) return;
    const { id } = message;
    if (pendingIds.has(id)) return;
    const keys = Object.keys(message);
    const validPing = message.type === 'ping' && keys.length === 3;
    const validInquiry = message.type === 'inquiry' && keys.length === 4
      && Object.hasOwn(message, 'uuid') && typeof message.uuid === 'string'
      && message.uuid.length === 32 && /^[0-9a-f]{32}$/.test(message.uuid);
    if (!keys.includes('source') || !keys.includes('id') || !keys.includes('type')
      || (!validPing && !validInquiry)) {
      respond(id, { ok: false, error: 'Pesan inquiry tidak valid.' });
      return;
    }
    pendingIds.add(id);
    const request = message.type === 'ping'
      ? { type: 'ping' } : { type: 'inquiry', uuid: message.uuid };
    try {
      chrome.runtime.sendMessage(request, (response) => {
        pendingIds.delete(id);
        if (chrome.runtime.lastError || !response) {
          respond(id, { ok: false, error: 'Ekstensi inquiry tidak tersedia. Muat ulang halaman. Hasil inquiry belum diketahui; tidak ada retry otomatis.' });
          return;
        }
        respond(id, response.ok === true
          ? { ok: true, result: response.result }
          : { ok: false, error: response.error });
      });
    } catch {
      pendingIds.delete(id);
      respond(id, { ok: false, error: 'Ekstensi inquiry tidak tersedia. Muat ulang halaman. Hasil inquiry belum diketahui; tidak ada retry otomatis.' });
    }
  });
})();

(() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const ui = {
    form: byId('inquiryForm'), input: byId('uuidInput'), inputMenu: byId('uuidMenuButton'),
    request: byId('requestButton'), requestLabel: byId('requestButtonLabel'),
    reset: byId('resetButton'), curl: byId('copyCurlButton'), urlCopy: byId('copyUrlButton'),
    url: byId('urlPreview'), error: byId('uuidError'), environment: byId('environmentBadge'),
    inquiry: byId('inquiryResponse'), inquiryEmpty: byId('inquiryEmpty'), inquiryHttp: byId('inquiryHttp'),
    inquiryMeta: byId('inquiryMeta'), responseCopy: byId('copyResponseButton'),
    payload: byId('callbackPayload'), payloadEmpty: byId('payloadEmpty'), payloadCopy: byId('copyPayloadButton'),
    callback: byId('callbackResponse'), callbackEmpty: byId('callbackEmpty'), callbackHttp: byId('callbackHttp'),
    callbackCopy: byId('copyCallbackResponseButton'), send: byId('sendCallbackButton'), sendLabel: byId('sendCallbackLabel'),
    gate: byId('gateBadge'), gateLabel: byId('gateLabel'), gateMessage: byId('gateMessage'),
    status: byId('operationStatus'), statusText: byId('statusText'), clipboard: byId('clipboardStatus'),
    minimise: byId('minimiseButton'), maximise: byId('maximiseButton'), close: byId('closeButton'),
  };
  const bindings = window.go?.main?.App;
  const requiredMethods = ['Describe', 'Inquire', 'Reset', 'SendCallback', 'CopyText', 'Minimise', 'ToggleMaximise', 'Close'];
  const desktop = !!bindings && requiredMethods.every((method) => typeof bindings[method] === 'function');
  const state = {
    revision: 0, resetTarget: 0, resetHandled: 0, synchronising: false,
    busy: '', description: null, token: '', inquiry: '', payload: '', callback: '',
  };
  const errorText = (error) => error instanceof Error ? error.message : String(error || 'Kesalahan aplikasi tidak diketahui.');

  function status(message, tone = 'neutral') {
    ui.statusText.textContent = message;
    ui.status.dataset.tone = tone;
  }

  function gate(label, message, tone = 'neutral') {
    ui.gateLabel.textContent = label;
    ui.gateMessage.textContent = message;
    ui.gate.dataset.tone = tone;
  }

  function inputError(message = '') {
    ui.error.textContent = message;
    ui.error.hidden = !message;
    ui.input.setAttribute('aria-invalid', message ? 'true' : 'false');
  }

  function updateControls() {
    const locked = !desktop || !!state.busy;
    ui.input.disabled = !desktop;
    ui.input.readOnly = !!state.busy;
    ui.inputMenu.disabled = !desktop;
    ui.request.disabled = locked || state.synchronising || !state.description;
    ui.reset.disabled = locked || state.synchronising;
    ui.curl.disabled = !desktop || !state.description?.curl || state.synchronising;
    ui.urlCopy.disabled = !desktop || !state.description?.url || state.synchronising;
    ui.responseCopy.disabled = !desktop || !state.inquiry;
    ui.payloadCopy.disabled = !desktop || !state.payload;
    ui.callbackCopy.disabled = !desktop || !state.callback;
    ui.send.disabled = locked || state.synchronising || !state.token;
    ui.requestLabel.textContent = state.busy === 'inquiry' ? 'Meminta inquiry…' : 'Request inquiry';
    ui.sendLabel.textContent = state.busy === 'callback' ? 'Konfirmasi / mengirim…' : 'Kirim callback…';
    ui.form.setAttribute('aria-busy', String(state.busy === 'inquiry' || state.synchronising));
    byId('callbackHeading').closest('section').setAttribute('aria-busy', String(state.busy === 'callback'));
  }

  function setData(element, emptyElement, text) {
    element.textContent = text;
    element.hidden = !text;
    emptyElement.hidden = !!text;
    element.scrollTop = 0;
    element.scrollLeft = 0;
  }

  function httpBadge(element, code) {
    element.hidden = !code;
    element.textContent = code ? `HTTP ${code}` : '';
    element.dataset.tone = code >= 200 && code < 300 ? 'success' : 'error';
  }

  function clearResults() {
    state.token = '';
    state.inquiry = '';
    state.payload = '';
    state.callback = '';
    state.description = null;
    ui.url.textContent = 'URL tampil setelah UUID valid';
    setData(ui.inquiry, ui.inquiryEmpty, '');
    setData(ui.payload, ui.payloadEmpty, '');
    setData(ui.callback, ui.callbackEmpty, '');
    ui.callbackEmpty.textContent = 'Belum ada callback dikirim.';
    ui.inquiryMeta.textContent = 'Respons HTTP lengkap ditampilkan di sini.';
    httpBadge(ui.inquiryHttp, 0);
    httpBadge(ui.callbackHttp, 0);
    gate('Terkunci', 'Jalankan inquiry baru untuk menyiapkan callback.');
    inputError();
    ui.clipboard.textContent = '';
    closeMenu(false);
  }

  // All resets are drained before Request is enabled. A changed UUID invalidates
  // local data immediately; older Describe/Reset resolutions cannot unlock it.
  function synchronise() {
    state.resetTarget = state.revision;
    if (state.synchronising) return;
    state.synchronising = true;
    updateControls();
    void drainResets();
  }

  async function drainResets() {
    try {
      while (state.resetHandled < state.resetTarget) {
        const revision = state.resetTarget;
        const uuid = ui.input.value.trim();
        state.resetHandled = revision;
        try {
          await bindings.Reset();
        } catch (error) {
          if (revision === state.revision) {
            status(`Reset gagal: ${errorText(error)}`, 'error');
            gate('Reset gagal', 'Callback dinonaktifkan. Tekan Reset sebelum melanjutkan.', 'error');
          }
          continue;
        }
        if (revision !== state.revision) continue;
        if (!uuid) {
          status('Siap · masukkan UUID transaksi.');
          continue;
        }
        try {
          const description = await bindings.Describe(uuid);
          if (revision !== state.revision) continue;
          state.description = description;
          ui.url.textContent = description.url;
          status('UUID valid · siap menjalankan inquiry.', 'success');
        } catch (error) {
          if (revision !== state.revision) continue;
          inputError(errorText(error));
          status('UUID tidak valid · tidak ada permintaan dikirim.', 'error');
        }
      }
    } finally {
      state.synchronising = false;
      updateControls();
    }
  }

  function uuidChanged() {
    if (!desktop || state.busy) return;
    state.revision += 1;
    clearResults();
    status('Menyiapkan UUID…', 'pending');
    synchronise();
  }

  async function inquire() {
    if (ui.request.disabled) return;
    const revision = state.revision;
    const uuid = ui.input.value.trim();
    state.busy = 'inquiry';
    state.token = '';
    state.inquiry = '';
    state.payload = '';
    state.callback = '';
    closeMenu(false);
    setData(ui.inquiry, ui.inquiryEmpty, '');
    setData(ui.payload, ui.payloadEmpty, '');
    setData(ui.callback, ui.callbackEmpty, '');
    ui.callbackEmpty.textContent = 'Belum ada callback dikirim.';
    httpBadge(ui.inquiryHttp, 0);
    httpBadge(ui.callbackHttp, 0);
    ui.inquiryMeta.textContent = 'Menunggu respons inquiry…';
    gate('Menunggu', 'Callback terkunci selama inquiry berlangsung.', 'pending');
    status('Inquiry berlangsung · menunggu respons HTTP.', 'pending');
    updateControls();
    try {
      const result = await bindings.Inquire(uuid);
      if (revision !== state.revision) return;
      state.inquiry = result.body;
      state.payload = result.payload;
      state.token = result.gateError ? '' : result.callbackToken;
      setData(ui.inquiry, ui.inquiryEmpty, state.inquiry);
      setData(ui.payload, ui.payloadEmpty, state.payload);
      httpBadge(ui.inquiryHttp, result.status);
      ui.inquiryMeta.textContent = 'Respons HTTP · bukan penetapan status akhir transaksi';
      if (result.url) ui.url.textContent = result.url;
      if (result.gateError) {
        gate('Tidak tersedia', result.gateError, 'error');
      } else if (state.token) {
        gate('Siap dikonfirmasi', 'Payload siap. Klik Kirim callback untuk membuka konfirmasi native.', 'success');
      } else {
        gate('Tidak tersedia', 'Hasil inquiry tidak menyediakan izin callback. Jalankan inquiry baru.', 'error');
      }
      const ok = result.status >= 200 && result.status < 300;
      status(`Inquiry selesai · HTTP ${result.status}. Status HTTP bukan status akhir transaksi.`, ok ? 'success' : 'error');
    } catch (error) {
      if (revision !== state.revision) return;
      state.token = '';
      state.inquiry = errorText(error);
      setData(ui.inquiry, ui.inquiryEmpty, state.inquiry);
      ui.inquiryMeta.textContent = 'Inquiry gagal / respons tidak lengkap · lihat rincian';
      gate('Inquiry gagal', 'Tidak ada callback tersedia. Jalankan inquiry baru.', 'error');
      status(`Inquiry gagal: ${errorText(error)}`, 'error');
    } finally {
      state.busy = '';
      updateControls();
    }
  }

  async function sendCallback() {
    if (ui.send.disabled) return;
    const token = state.token;
    const revision = state.revision;
    state.busy = 'callback';
    closeMenu(false);
    state.callback = '';
    setData(ui.callback, ui.callbackEmpty, '');
    ui.callbackEmpty.textContent = 'Menunggu konfirmasi native / respons callback…';
    httpBadge(ui.callbackHttp, 0);
    gate('Konfirmasi / proses', 'Selesaikan dialog native. Callback hanya dikirim setelah Anda mengonfirmasi.', 'pending');
    status('Menunggu konfirmasi native / pengiriman callback.', 'pending');
    updateControls();
    try {
      const result = await bindings.SendCallback(token);
      if (revision !== state.revision) return;
      if (result.cancelled) {
        ui.callbackEmpty.textContent = 'Pengiriman dibatalkan. Tidak ada callback dikirim.';
        gate('Siap dikonfirmasi', 'Pengiriman dibatalkan. Payload dan izin callback tetap tersedia.', 'success');
        status('Callback dibatalkan · tidak ada pengiriman.');
        return;
      }
      state.token = '';
      state.callback = result.body;
      setData(ui.callback, ui.callbackEmpty, state.callback);
      ui.callbackEmpty.textContent = 'Callback selesai tanpa isi respons.';
      httpBadge(ui.callbackHttp, result.status);
      gate('Izin terpakai', 'Callback telah diproses. Jalankan inquiry baru sebelum pengiriman berikutnya.');
      const ok = result.status >= 200 && result.status < 300;
      status(`Callback selesai · HTTP ${result.status}. Status HTTP bukan status akhir transaksi.`, ok ? 'success' : 'error');
    } catch (error) {
      if (revision !== state.revision) return;
      state.token = '';
      state.callback = errorText(error);
      setData(ui.callback, ui.callbackEmpty, state.callback);
      gate('Izin dibuang', 'Pengiriman gagal. Jangan menganggap transaksi gagal; periksa hasil dengan inquiry baru.', 'error');
      status(`Callback gagal: ${errorText(error)}`, 'error');
    } finally {
      state.busy = '';
      updateControls();
    }
  }

  async function copy(text, label) {
    if (!desktop || !text) return false;
    try {
      await bindings.CopyText(text);
      ui.clipboard.textContent = `${label} disalin.`;
      ui.clipboard.dataset.tone = 'success';
      return true;
    } catch (error) {
      ui.clipboard.textContent = `Gagal menyalin: ${errorText(error)}`;
      ui.clipboard.dataset.tone = 'error';
      return false;
    }
  }

  // Separate menus preserve distinct accessible names and selection snapshots.
  const contextTargets = {
    uuid: { target: ui.input, label: 'UUID', text: () => ui.input.value },
    inquiry: { target: ui.inquiry, label: 'Respons inquiry', text: () => state.inquiry },
    payload: { target: ui.payload, label: 'Payload', text: () => state.payload },
    callback: { target: ui.callback, label: 'Respons callback', text: () => state.callback },
    url: { target: ui.url, label: 'URL', text: () => state.description?.url || '' },
  };
  const nativePopover = 'popover' in HTMLElement.prototype;
  const nativeFocusgroup = 'focusGroup' in HTMLElement.prototype;
  let activeMenu = null;

  function selectedText(target) {
    if (target === ui.input) return target.value.slice(target.selectionStart, target.selectionEnd);
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount || !target.contains(selection.anchorNode) || !target.contains(selection.focusNode)) return '';
    return selection.toString();
  }

  function closeMenu(restoreFocus = true) {
    if (!activeMenu) return;
    const opened = activeMenu;
    activeMenu = null;
    ui.inputMenu.setAttribute('aria-expanded', 'false');
    if (restoreFocus && opened.target.isConnected) opened.target.focus({ preventScroll: true });
    if (nativePopover && opened.menu.matches(':popover-open')) opened.menu.hidePopover();
    opened.menu.hidden = true;
  }

  function openMenu(key, x, y, keyboard = false, returnTarget = null) {
    const context = contextTargets[key];
    if (!context || !desktop || context.target.hidden) return;
    const selection = selectedText(context.target);
    const start = key === 'uuid' ? ui.input.selectionStart : 0;
    const end = key === 'uuid' ? ui.input.selectionEnd : 0;
    closeMenu(false);
    const menu = byId(`${key}Menu`);
    const anchor = byId(`${key}MenuAnchor`);
    anchor.style.left = `${x}px`;
    anchor.style.top = `${y}px`;
    const opened = { ...context, key, menu, selection, start, end, keyboard, target: returnTarget || context.target };
    activeMenu = opened;
    for (const button of menu.querySelectorAll('button')) {
      const action = button.dataset.menuAction;
      button.disabled = action === 'paste' ? !!state.busy : action === 'cut' ? !!state.busy || !selection : action === 'selection' ? !selection : !context.text();
      if (!nativeFocusgroup) button.tabIndex = -1;
    }
    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    if (nativePopover) menu.showPopover({ source: anchor });
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    if (key === 'uuid') ui.inputMenu.setAttribute('aria-expanded', 'true');
    if (!nativePopover) menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function selectAll(context) {
    const target = contextTargets[context.key].target;
    target.focus({ preventScroll: true });
    if (context.key === 'uuid') {
      ui.input.select();
    } else {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  async function menuAction(context, action) {
    closeMenu();
    if (action === 'copy') {
      await copy(context.text(), context.label);
    } else if (action === 'selection') {
      await copy(context.selection, 'Pilihan');
    } else if (action === 'all') {
      selectAll(context);
    } else if (action === 'cut' && !state.busy) {
      const revision = state.revision;
      const value = ui.input.value;
      if (await copy(context.selection, 'Pilihan')) {
        if (state.busy || revision !== state.revision || value !== ui.input.value) return;
        ui.input.setRangeText('', context.start, context.end, 'end');
        ui.input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else if (action === 'paste' && !state.busy) {
      const revision = state.revision;
      try {
        if (!navigator.clipboard?.readText) throw new Error('Akses clipboard tidak tersedia. Gunakan Ctrl+V pada kolom UUID.');
        const text = await navigator.clipboard.readText();
        if (state.busy || revision !== state.revision) return;
        ui.input.setRangeText(text.replace(/[\r\n]/g, ''), context.start, context.end, 'end');
        ui.input.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (error) {
        ui.clipboard.textContent = `Gagal menempel: ${errorText(error)}`;
        ui.clipboard.dataset.tone = 'error';
      }
    }
  }

  for (const [key, context] of Object.entries(contextTargets)) {
    const menu = byId(`${key}Menu`);
    const group = menu.firstElementChild;
    if (!nativePopover) menu.removeAttribute('popover');
    if (!nativeFocusgroup) {
      group.setAttribute('role', 'menu');
      for (const button of group.querySelectorAll('button')) button.setAttribute('role', 'menuitem');
    }
    menu.addEventListener('toggle', (event) => {
      if (event.newState === 'open' && activeMenu?.menu === menu) menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
      if (event.newState === 'closed' && activeMenu?.menu === menu && !menu.matches(':popover-open')) closeMenu(false);
    });
    menu.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-menu-action]');
      if (!button || button.disabled || activeMenu?.menu !== menu) return;
      void menuAction(activeMenu, button.dataset.menuAction);
    });
    menu.addEventListener('pointermove', (event) => {
      const button = event.target.closest('button:not(:disabled)');
      button?.focus({ preventScroll: true });
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
      } else if (event.key === 'Tab') {
        closeMenu();
      } else if ((!nativeFocusgroup || event.key === 'Home' || event.key === 'End') && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        const items = [...menu.querySelectorAll('button:not(:disabled)')];
        if (!items.length) return;
        event.preventDefault();
        const current = items.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next].focus({ preventScroll: true });
      }
    });
    context.target.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        const rect = context.target.getBoundingClientRect();
        openMenu(key, rect.left + 10, Math.min(rect.bottom, rect.top + 25), true);
      }
    });
  }

  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const target = event.target.closest('[data-context]');
    if (target) openMenu(target.dataset.context, event.clientX, event.clientY, event.clientX === 0 && event.clientY === 0);
    else closeMenu(false);
  });
  document.addEventListener('pointerdown', (event) => {
    if (activeMenu && !activeMenu.menu.contains(event.target) && event.target !== ui.inputMenu) closeMenu(false);
  });
  document.addEventListener('focusin', (event) => {
    if (activeMenu && !activeMenu.menu.contains(event.target) && event.target !== activeMenu.target) closeMenu(false);
  });
  window.addEventListener('resize', () => closeMenu());
  window.addEventListener('blur', () => closeMenu(false));
  ui.inputMenu.addEventListener('click', (event) => {
    if (activeMenu?.key === 'uuid') return closeMenu();
    const rect = ui.inputMenu.getBoundingClientRect();
    openMenu('uuid', rect.right - 216, rect.bottom + 3, event.detail === 0, ui.inputMenu);
  });
  ui.inputMenu.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    const rect = ui.inputMenu.getBoundingClientRect();
    openMenu('uuid', rect.right - 216, rect.bottom + 3, true, ui.inputMenu);
  });

  // Repeated Enter must never retrigger a request or an explicit callback action.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.repeat || event.isComposing || event.keyCode === 229)) event.preventDefault();
  }, true);
  ui.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!event.repeat && !event.isComposing && event.keyCode !== 229 && !ui.request.disabled) ui.form.requestSubmit(ui.request);
    }
  });
  ui.form.addEventListener('submit', (event) => {
    event.preventDefault();
    void inquire();
  });
  ui.input.addEventListener('input', uuidChanged);
  ui.reset.addEventListener('click', () => {
    if (ui.reset.disabled) return;
    ui.input.value = '';
    uuidChanged();
    ui.input.focus();
  });
  ui.send.addEventListener('click', () => void sendCallback());
  ui.curl.addEventListener('click', () => void copy(state.description?.curl, 'cURL'));
  ui.urlCopy.addEventListener('click', () => void copy(state.description?.url, 'URL'));
  ui.responseCopy.addEventListener('click', () => void copy(state.inquiry, 'Respons inquiry'));
  ui.payloadCopy.addEventListener('click', () => void copy(state.payload, 'Payload'));
  ui.callbackCopy.addEventListener('click', () => void copy(state.callback, 'Respons callback'));

  async function windowAction(method) {
    if (!desktop) return;
    try { await bindings[method](); }
    catch (error) { status(`Kontrol jendela gagal: ${errorText(error)}`, 'error'); }
  }
  ui.minimise.addEventListener('click', () => void windowAction('Minimise'));
  ui.maximise.addEventListener('click', () => void windowAction('ToggleMaximise'));
  ui.close.addEventListener('click', () => void windowAction('Close'));
  byId('titlebar').addEventListener('dblclick', (event) => {
    if (!event.target.closest('button')) void windowAction('ToggleMaximise');
  });

  if (desktop) {
    ui.environment.replaceChildren();
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.setAttribute('aria-hidden', 'true');
    ui.environment.append(dot, document.createTextNode('Desktop · manual'));
    ui.environment.dataset.tone = 'success';
    ui.minimise.disabled = false;
    ui.maximise.disabled = false;
    ui.close.disabled = false;
    uuidChanged();
  } else {
    ui.environment.textContent = 'Desktop diperlukan';
    ui.environment.dataset.tone = 'error';
    status('Jalankan dari aplikasi desktop Wails', 'error');
    gate('Desktop diperlukan', 'Jalankan dari aplikasi desktop Wails. Tidak ada permintaan jaringan dari halaman ini.', 'error');
    updateControls();
  }
})();

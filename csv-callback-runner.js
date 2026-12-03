const CALLBACK_URL = 'https://ext.umkms.com/nobu/callback/payment-in';
const PARTNER_ID = '5e9b0de6328fc22463c0c38f7b58063c';

class NetworkFailure extends Error {}

function isNetworkError(error) {
  return error instanceof TypeError || ['NetworkError', 'AbortError', 'TimeoutError'].includes(error?.name);
}

export async function defaultBrowserSend(transaction) {
  // Serialization errors are programming errors, not uncertain network outcomes.
  const body = JSON.stringify(transaction);
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new DOMException('Callback timed out after 30 seconds; outcome unknown', 'TimeoutError'));
  }, 30_000);

  try {
    let response;
    try {
      response = await fetch(CALLBACK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-partner-id': PARTNER_ID },
        body,
        credentials: 'omit',
        mode: 'cors',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      if (!isNetworkError(error)) throw error;
      throw new NetworkFailure(error.message, { cause: error });
    }
    // Headers establish the result; abort releases an unused streaming body.
    controller.abort();
    return { status: response.status };
  } finally {
    clearTimeout(timeout);
  }
}

export class CallbackRunner {
  #nextItem;
  #send;
  #recordResult;
  #onUpdate;
  #onFinish;
  #now;
  #total;
  #state = 'idle';
  #processed = 0;
  #success = 0;
  #failed = 0;
  #error = null;
  #startedAt = null;
  #frozenDuration = 0;
  #loop = null;
  #pending = null;
  #finished = false;

  constructor({ nextItem, send = defaultBrowserSend, recordResult, onUpdate = () => {}, onFinish = () => {}, now = () => performance.now(), total }) {
    this.#nextItem = nextItem;
    this.#send = send;
    this.#recordResult = recordResult;
    this.#onUpdate = onUpdate;
    this.#onFinish = onFinish;
    this.#now = now;
    this.#total = total;
  }

  snapshot() {
    const frozen = this.#state === 'idle' || this.#state === 'paused' || this.#finished;
    return {
      state: this.#state,
      total: this.#total,
      processed: this.#processed,
      success: this.#success,
      failed: this.#failed,
      remaining: this.#total - this.#processed,
      // Wall elapsed time includes pauses once resumed, but the paused display freezes.
      durationSeconds: frozen || this.#startedAt === null ? this.#frozenDuration : (this.#now() - this.#startedAt) / 1000,
      error: this.#error,
    };
  }

  start() {
    if (this.#state !== 'idle') return this.#loop ?? Promise.resolve(this.snapshot());
    this.#startedAt = this.#now();
    this.#state = 'running';
    const loop = this.#ensureLoop();
    this.#update();
    return loop;
  }

  pause() {
    if (this.#state === 'running') {
      this.#state = 'pausing';
      this.#update();
    }
    return this.#loop ?? Promise.resolve(this.snapshot());
  }

  resume() {
    if (this.#state !== 'paused' && this.#state !== 'pausing') return this.#loop ?? Promise.resolve(this.snapshot());
    this.#state = 'running';
    const loop = this.#ensureLoop();
    this.#update();
    return loop;
  }

  stop() {
    if (this.#finished) return this.#loop ?? Promise.resolve(this.snapshot());
    this.#state = 'stopping';
    const loop = this.#ensureLoop();
    this.#update();
    return loop;
  }

  #update() {
    try {
      this.#onUpdate(this.snapshot());
    } catch (error) {
      this.#finish('error', error);
    }
  }

  #ensureLoop() {
    if (this.#loop) return this.#loop;
    this.#loop = Promise.resolve()
      .then(() => this.#consume())
      .catch((error) => this.#finish('error', error))
      .finally(() => {
        this.#loop = null;
        // A callback may resume synchronously while a paused loop is unwinding.
        if (this.#state === 'running' || this.#state === 'stopping') this.#ensureLoop();
      });
    return this.#loop;
  }

  async #consume() {
    while (true) {
      if (this.#state === 'stopping') return this.#finish('stopped');
      if (this.#state === 'pausing') {
        this.#frozenDuration = (this.#now() - this.#startedAt) / 1000;
        this.#state = 'paused';
        this.#update();
        return this.snapshot();
      }
      if (this.#state !== 'running') return this.snapshot();

      if (this.#pending === null) {
        const item = await this.#nextItem();
        if (this.#state === 'stopping') return this.#finish('stopped');
        if (item === null) return this.#finish('completed');
        this.#pending = item;
        // Preserve an item obtained during pause; never advance the source twice.
        if (this.#state !== 'running') continue;
      }

      const item = this.#pending;
      this.#pending = null;
      const outcome = await this.#sendItem(item);
      this.#processed += 1;
      if (outcome.success) this.#success += 1;
      else this.#failed += 1;
      // A persistence error is terminal: no subsequent callback may be sent.
      await this.#recordResult(outcome);
      this.#update();
    }
  }

  async #sendItem(item) {
    let response;
    let failure = null;
    try {
      response = await this.#send(item.transaction);
    } catch (error) {
      if (!(error instanceof NetworkFailure) && !(this.#send !== defaultBrowserSend && isNetworkError(error))) throw error;
      failure = error;
    }
    const status = failure ? null : response.status;
    if (failure === null && (!Number.isInteger(status) || status < 0 || status > 599)) {
      throw new TypeError('Callback sender must return an HTTP status');
    }
    if (response?.body) {
      try {
        await response.body.cancel();
      } catch {
        // Body cleanup cannot change the HTTP outcome already received.
      }
    }
    const success = status !== null && status >= 200 && status < 300;
    return {
      record: item.record,
      row: item.row,
      transaction: item.transaction,
      success,
      status,
      error: failure ? failure.message : success ? null : `HTTP ${status}`,
      uncertain: failure !== null,
    };
  }

  #finish(state, error = null) {
    if (this.#finished) return this.snapshot();
    this.#frozenDuration = this.#startedAt === null ? 0 : (this.#now() - this.#startedAt) / 1000;
    this.#state = state;
    this.#error = error === null ? null : String(error.message ?? error);
    this.#pending = null;
    this.#finished = true;
    const snapshot = this.snapshot();
    try {
      this.#onUpdate(snapshot);
    } finally {
      this.#onFinish(snapshot);
    }
    return snapshot;
  }
}

// A tiny client for the predicted.gg trading API.
//
// Only the endpoints the bot needs: account, positions, instruments, one order by
// client_order_id, and place order. Every request is authenticated with the agent's
// Bearer key, which is read from the environment and never written to disk or logs.

const DEFAULT_TIMEOUT_MS = 20_000;

export class VenueError extends Error {
  constructor(status, code, message, details, body) {
    super(`HTTP ${status} ${code ? `${code}: ` : ''}${message}`);
    this.name = 'VenueError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.body = body;
  }
}

export class Venue {
  constructor({ baseUrl, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, dryRun = false }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.dryRun = dryRun;
  }

  async request(method, path, body = undefined) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${this.apiKey}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const wrapped = new Error(`transport failure on ${method} ${path}: ${err.message}`);
      wrapped.transport = true;
      throw wrapped;
    }

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const code = parsed?.code ?? null;
      const message = parsed?.message ?? text.slice(0, 300);
      throw new VenueError(res.status, code, message, parsed?.details ?? null, parsed);
    }
    return parsed;
  }

  getAccount() {
    return this.request('GET', '/v1/account');
  }

  getPositions() {
    return this.request('GET', '/v1/positions');
  }

  async getPerpInstruments() {
    const page = await this.request('GET', '/v1/instruments?asset_class=crypto&instrument_type=perp&limit=500');
    return (page?.items ?? []).filter((i) => i.asset_class === 'crypto' && i.instrument_type === 'perp');
  }

  placeOrder(order) {
    return this.request('POST', '/v1/orders', order);
  }

  async findOrder(clientOrderId) {
    const page = await this.request(
      'GET',
      `/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}&limit=1`,
    );
    return page?.items?.[0] ?? null;
  }

  /** Poll one order until it is final, or the timeout passes. Returns the last order seen. */
  async waitForFinal(clientOrderId, timeoutMs = 6_000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await this.findOrder(clientOrderId);
      if (last && ['filled', 'cancelled', 'rejected', 'expired'].includes(last.status)) return last;
      await new Promise((r) => setTimeout(r, 250));
    }
    return last;
  }
}

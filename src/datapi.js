/**
 * Rate-limited client for the Meteora DLMM Data API.
 *
 * Documented limit: 30 requests/second across all DLMM endpoints. This client
 * self-imposes a much lower ceiling (default one request start per 250ms =
 * 4 RPS) and additionally:
 *  - serializes requests through a queue so the spacing guarantee holds even
 *    when callers fan out,
 *  - caches GET responses briefly and coalesces identical in-flight requests,
 *  - retries 429/5xx with exponential backoff + jitter, honoring Retry-After,
 *  - never throws credentials into errors (the Data API needs no key).
 *
 * The scanner therefore runs far below the documented limit and, when the API
 * is unhealthy, callers can fall back to stale cached data instead of dying.
 */

const DEFAULT_BASE_URL = "https://dlmm.datapi.meteora.ag";

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class DatapiClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = (...a) => fetch(...a),
    sleep = defaultSleep,
    now = () => Date.now(),
    random = Math.random,
    minIntervalMs = 250,
    maxRetries = 4,
    requestTimeoutMs = 15_000,
  } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.now = now;
    this.random = random;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.requestTimeoutMs = Math.max(100, Number(requestTimeoutMs) || 15_000);
    this.cache = new Map(); // key -> { at, value }
    this.inflight = new Map(); // key -> Promise
    this.queue = Promise.resolve();
    this.lastStartAt = -Infinity;
    this.stats = { requests: 0, cacheHits: 0, retries: 0, failures: 0 };
  }

  cacheKey(path) {
    return path;
  }

  _schedule(fn) {
    // Serialize through one chain: each task waits until minIntervalMs has
    // passed since the previous request *started*.
    const run = async () => {
      const wait = this.lastStartAt + this.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastStartAt = this.now();
      return fn();
    };
    const task = this.queue.then(run, run);
    // Keep the chain alive after a failure without swallowing the caller's error.
    this.queue = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  async _fetchOnce(url) {
    this.stats.requests++;
    // Explicit timeout: one hung connection must not stall the serialized
    // queue (and with it every scan/regime check) indefinitely.
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`datapi timeout ${this.requestTimeoutMs}ms: ${url}`));
      }, this.requestTimeoutMs);
    });
    try {
      return await Promise.race([
        this.fetchImpl(url, { headers: { accept: "application/json" }, signal: controller.signal }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  _backoffMs(attempt, retryAfterSec) {
    if (Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
      return Math.min(retryAfterSec * 1000, 30_000);
    }
    const base = Math.min(1000 * 2 ** attempt, 30_000);
    return base + Math.floor(this.random() * 250);
  }

  async get(path, { ttlMs = 15_000 } = {}) {
    const key = this.cacheKey(path);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttlMs) {
      this.stats.cacheHits++;
      return hit.value;
    }
    if (this.inflight.has(key)) return this.inflight.get(key);

    const promise = this._schedule(async () => {
      const url = `${this.baseUrl}${path}`;
      let lastErr = null;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        let res;
        try {
          res = await this._fetchOnce(url);
        } catch (e) {
          lastErr = e;
          if (attempt >= this.maxRetries) break;
          this.stats.retries++;
          await this.sleep(this._backoffMs(attempt));
          continue;
        }
        const status = res.status;
        if (status >= 200 && status < 300) {
          let json;
          try {
            json = await res.json();
          } catch (e) {
            // Truncated/garbled body on a 200: retryable like a 5xx.
            lastErr = e;
            if (attempt >= this.maxRetries) break;
            this.stats.retries++;
            await this.sleep(this._backoffMs(attempt));
            continue;
          }
          this.cache.set(key, { at: this.now(), value: json });
          while (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
          return json;
        }
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        const body = await res.text().catch(() => "");
        lastErr = new Error(`datapi ${path} HTTP ${status}: ${String(body).slice(0, 200)}`);
        const retryable = status === 429 || status >= 500;
        if (!retryable || attempt >= this.maxRetries) break;
        this.stats.retries++;
        await this.sleep(this._backoffMs(attempt, Number.isFinite(retryAfter) ? retryAfter : undefined));
      }
      this.stats.failures++;
      // Stale-if-error: a recently expired entry is better than no data for a
      // monitoring loop. Only used when the caller opts in via cachedValue().
      throw lastErr || new Error(`datapi ${path} failed`);
    });

    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  /** Last cached value regardless of age (or null). For stale-if-error paths. */
  cachedValue(path) {
    const hit = this.cache.get(this.cacheKey(path));
    return hit ? hit.value : null;
  }

  listPools({ page = 1, pageSize = 100, sortBy = "volume_5m:desc", filterBy = "" } = {}) {
    const q = new URLSearchParams();
    q.set("page", String(page));
    q.set("page_size", String(pageSize));
    if (sortBy) q.set("sort_by", sortBy);
    if (filterBy) q.set("filter_by", filterBy);
    return this.get(`/pools?${q.toString()}`, { ttlMs: 15_000 });
  }

  getPool(address) {
    return this.get(`/pools/${address}`, { ttlMs: 15_000 });
  }

  poolVolumeHistory(address, { timeframe = "5m", startTime, endTime }) {
    const q = new URLSearchParams({ timeframe: String(timeframe) });
    if (startTime) q.set("start_time", String(startTime));
    if (endTime) q.set("end_time", String(endTime));
    return this.get(`/pools/${address}/volume/history?${q.toString()}`, { ttlMs: 60_000 });
  }

  poolOhlcv(address, { timeframe = "5m", startTime, endTime }) {
    const q = new URLSearchParams({ timeframe: String(timeframe) });
    if (startTime) q.set("start_time", String(startTime));
    if (endTime) q.set("end_time", String(endTime));
    return this.get(`/pools/${address}/ohlcv?${q.toString()}`, { ttlMs: 60_000 });
  }

  positionHistorical(position) {
    return this.get(`/positions/${position}/historical`, { ttlMs: 60_000 });
  }
}

module.exports = { DatapiClient, DEFAULT_BASE_URL };

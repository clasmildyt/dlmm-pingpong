const assert = require("assert");
const { DatapiClient } = require("../src/datapi");

function fakeRes(status, body, headers = {}) {
  return {
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body || ""),
  };
}

(async () => {
  // 429 then success: retried once, honoring retry-after=0 instantly
  {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return calls === 1 ? fakeRes(429, {}, { "retry-after": "0" }) : fakeRes(200, { ok: 1 });
    };
    const c = new DatapiClient({ fetchImpl, sleep: async () => {}, minIntervalMs: 0, maxRetries: 2 });
    const v = await c.get("/pools?x=1");
    assert.deepStrictEqual(v, { ok: 1 });
    assert.strictEqual(calls, 2);
    assert.strictEqual(c.stats.retries, 1);
    console.log("ok - 429 retried then succeeds");
  }

  // Cache: second call within TTL does not fetch; after TTL it does
  {
    let calls = 0;
    let now = 1000;
    const fetchImpl = async () => {
      calls++;
      return fakeRes(200, { n: calls });
    };
    const c = new DatapiClient({ fetchImpl, sleep: async (ms) => { now += ms; }, now: () => now, minIntervalMs: 0, maxRetries: 0 });
    assert.deepStrictEqual(await c.get("/pools?a=1", { ttlMs: 5000 }), { n: 1 });
    assert.deepStrictEqual(await c.get("/pools?a=1", { ttlMs: 5000 }), { n: 1 });
    assert.strictEqual(calls, 1);
    now += 6000;
    assert.deepStrictEqual(await c.get("/pools?a=1", { ttlMs: 5000 }), { n: 2 });
    assert.strictEqual(calls, 2);
    console.log("ok - cache TTL respected");
  }

  // In-flight dedup: concurrent identical GETs share one request
  {
    let calls = 0;
    let release;
    const fetchImpl = () => {
      calls++;
      return new Promise((r) => { release = () => r(fakeRes(200, { v: 7 })); });
    };
    const c = new DatapiClient({ fetchImpl, sleep: async () => {}, minIntervalMs: 0, maxRetries: 0 });
    const p1 = c.get("/pools?dup=1");
    const p2 = c.get("/pools?dup=1");
    // flush microtasks so the queued task starts its fetch
    await new Promise((r) => setImmediate(r));
    release();
    const [v1, v2] = await Promise.all([p1, p2]);
    assert.deepStrictEqual(v1, { v: 7 });
    assert.deepStrictEqual(v2, { v: 7 });
    assert.strictEqual(calls, 1);
    console.log("ok - in-flight requests coalesced");
  }

  // Spacing: request starts are at least minIntervalMs apart
  {
    let now = 0;
    const starts = [];
    const fetchImpl = async () => {
      starts.push(now);
      return fakeRes(200, {});
    };
    const c = new DatapiClient({
      fetchImpl,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      minIntervalMs: 250,
      maxRetries: 0,
    });
    await c.get("/pools?s=1", { ttlMs: 0 });
    // ttl 0 would immediately expire; use distinct paths anyway
    await c.get("/pools?s=2");
    await c.get("/pools?s=3");
    assert.strictEqual(starts.length, 3);
    assert.ok(starts[1] - starts[0] >= 250, `gap1 ${starts[1] - starts[0]}`);
    assert.ok(starts[2] - starts[1] >= 250, `gap2 ${starts[2] - starts[1]}`);
    console.log("ok - request starts spaced by minIntervalMs");
  }

  // Non-retryable status throws without retries
  {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return fakeRes(404, { message: "nope" });
    };
    const c = new DatapiClient({ fetchImpl, sleep: async () => {}, minIntervalMs: 0, maxRetries: 3 });
    await assert.rejects(() => c.get("/pools/missing"), /HTTP 404/);
    assert.strictEqual(calls, 1);
    assert.strictEqual(c.stats.failures, 1);
    console.log("ok - 404 throws without retry");
  }

  // Hung request: must time out instead of stalling the serialized queue
  {
    const fetchImpl = () => new Promise(() => {}); // never settles, ignores abort
    const c = new DatapiClient({
      fetchImpl,
      sleep: async () => {},
      minIntervalMs: 0,
      maxRetries: 0,
      requestTimeoutMs: 40,
    });
    await assert.rejects(() => c.get("/pools?hang=1"), /timeout/);
    console.log("ok - request macet di-timeout-kan");
  }

  // Garbled JSON body on HTTP 200: retryable, then succeeds
  {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) {
        return {
          status: 200,
          headers: { get: () => null },
          json: async () => {
            throw new Error("bad json");
          },
          text: async () => "",
        };
      }
      return fakeRes(200, { ok: 2 });
    };
    const c = new DatapiClient({ fetchImpl, sleep: async () => {}, minIntervalMs: 0, maxRetries: 2 });
    assert.deepStrictEqual(await c.get("/pools?badjson=1"), { ok: 2 });
    assert.strictEqual(calls, 2);
    console.log("ok - body JSON rusak di-retry");
  }

  console.log("all datapi tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

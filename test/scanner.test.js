const assert = require("assert");
const {
  parsePoolRow,
  stageBPass,
  totalFeePct,
  nextStartStreak,
  binArrayIndex,
  evaluateNonRefundableGate,
  deepCheck,
  resolveMintAuthorityDisabled,
  clearMintAuthorityCache,
  SOL_MINT,
} = require("../src/scanner");

const CFG = {
  minTvlUsd: 10000,
  minVol30Usd: 5000,
  minFeeTvl30Pct: 0.05,
  minBinStep: 20,
  maxBinStep: 125,
  minBaseFeePct: 1,
  minFeeBinRatio: 1.5,
  minHolders: 1000,
  minAgeMin: 15,
};

function fixtureRow(mut = {}) {
  const row = {
    address: "PoolAddr111111111111111111111111111111111",
    name: "TWO-SOL",
    created_at: Math.floor(Date.now() / 1000) - 3600,
    is_blacklisted: false,
    tvl: 50000,
    dynamic_fee_pct: 2.5,
    pool_config: { bin_step: 100, base_fee_pct: 2, protocol_fee_pct: 10, max_fee_pct: 10, collect_fee_mode: 0 },
    volume: { "30m": 20000, "1h": 40000, "24h": 300000 },
    fee_tvl_ratio: { "30m": 0.2, "1h": 0.3, "24h": 1.5 },
    token_x: {
      address: "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump",
      symbol: "TWO",
      holders: 5000,
      freeze_authority_disabled: true,
      market_cap: 1000000,
      price: 0.01,
    },
    token_y: {
      address: SOL_MINT,
      symbol: "SOL",
      holders: 999999,
      freeze_authority_disabled: true,
      price: 150,
    },
  };
  return { ...row, ...mut, pool_config: { ...row.pool_config, ...(mut.pool_config || {}) } };
}

function run(name, fn) {
  fn();
  console.log("ok -", name);
}

run("parsePoolRow computes fee/bin ratio with LP share", () => {
  const p = parsePoolRow(fixtureRow());
  // (2% * 0.9) / 1% = 1.8
  assert.ok(Math.abs(p.feeBinRatio - 1.8) < 1e-9, `ratio ${p.feeBinRatio}`);
  assert.strictEqual(p.quoteIsSol, true);
  assert.strictEqual(p.nonSolSymbol, "TWO");
  assert.strictEqual(p.freezeDisabled, true);
  assert.strictEqual(p.solPriceUsd, 150);
});

run("stage B passes a clean fixture", () => {
  const p = parsePoolRow(fixtureRow());
  const r = stageBPass(p, CFG);
  assert.deepStrictEqual(r.failures, []);
  assert.strictEqual(r.pass, true);
});

run("stage B rejects bin step too large", () => {
  const p = parsePoolRow(fixtureRow({ pool_config: { bin_step: 200 } }));
  assert.strictEqual(stageBPass(p, CFG).pass, false);
});

run("stage B rejects low fee/bin ratio", () => {
  const p = parsePoolRow(fixtureRow({ pool_config: { base_fee_pct: 0.5 } }));
  const r = stageBPass(p, CFG);
  assert.strictEqual(r.pass, false);
  assert.ok(r.failures.some((f) => f.includes("baseFee") || f.includes("fee/bin")));
});

run("stage B rejects freeze authority not disabled (fail-closed)", () => {
  const row = fixtureRow();
  row.token_x = { ...row.token_x, freeze_authority_disabled: false };
  const p = parsePoolRow(row);
  assert.strictEqual(p.freezeDisabled, false);
  assert.strictEqual(stageBPass(p, CFG).pass, false);
});

run("stage B rejects non-SOL quote", () => {
  const row = fixtureRow();
  row.token_y = { ...row.token_y, address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" };
  const p = parsePoolRow(row);
  assert.strictEqual(p.quoteIsSol, false);
  assert.strictEqual(stageBPass(p, CFG).pass, false);
});

run("stage B rejects blacklisted and too-young pools", () => {
  const row = fixtureRow({ is_blacklisted: true });
  row.created_at = Math.floor(Date.now() / 1000) - 60; // 1 minute old
  const p = parsePoolRow(row);
  const r = stageBPass(p, CFG);
  assert.strictEqual(r.pass, false);
  assert.ok(r.failures.length >= 2);
});

run("created_at in milliseconds is parsed as ms (production shape)", () => {
  const row = fixtureRow();
  const nowMs = Date.now();
  row.created_at = nowMs - 3600_000; // 1 hour ago, in ms
  const p = parsePoolRow(row);
  assert.ok(Math.abs(p.createdAtMs - row.created_at) < 1000, `createdAtMs ${p.createdAtMs}`);
  assert.strictEqual(stageBPass(p, CFG).pass, true);
});

run("totalFeePct treats dynamic_fee_pct as the variable component", () => {
  // Production shape: base 2%, dynamic (variable) 0.0075 -> total 2.0075%
  assert.ok(Math.abs(totalFeePct({ baseFeePct: 2, dynamicFeePct: 0.0075 }) - 2.0075) < 1e-12);
  // Decayed variable fee (0) -> base only, never zero-fee
  assert.ok(Math.abs(totalFeePct({ baseFeePct: 2, dynamicFeePct: 0 }) - 2) < 1e-12);
  // If a row ever reports dynamic as a total (> base), use it as-is
  assert.ok(Math.abs(totalFeePct({ baseFeePct: 2, dynamicFeePct: 3.5 }) - 3.5) < 1e-12);
});

run("stage B rejects low holders", () => {
  const row = fixtureRow();
  row.token_x = { ...row.token_x, holders: 12 };
  assert.strictEqual(stageBPass(parsePoolRow(row), CFG).pass, false);
});

run("nextStartStreak: same bar does not increment, next bar does, gap resets", () => {
  const T = 1_700_000_100;
  let s = nextStartStreak(null, T);
  assert.deepStrictEqual(s, { barTs: T, count: 1 });
  s = nextStartStreak(s, T); // same bar, repeated scan
  assert.deepStrictEqual(s, { barTs: T, count: 1 });
  s = nextStartStreak(s, T + 300); // next distinct bar
  assert.deepStrictEqual(s, { barTs: T + 300, count: 2 });
  s = nextStartStreak(s, T + 900); // gap (missed/failing bar in between)
  assert.deepStrictEqual(s, { barTs: T + 900, count: 1 });
});

run("binArrayIndex handles negative bins like the program layout", () => {
  assert.strictEqual(binArrayIndex(-742), -11);
  assert.strictEqual(binArrayIndex(-701), -11);
  assert.strictEqual(binArrayIndex(-700), -10);
  assert.strictEqual(binArrayIndex(0), 0);
  assert.strictEqual(binArrayIndex(69), 0);
  assert.strictEqual(binArrayIndex(70), 1);
});

run("non-refundable gate passes when both neighboring arrays exist (DMR shape)", () => {
  const g = evaluateNonRefundableGate({ activeId: -742, existsByIndex: new Map([[-11, true]]) });
  assert.strictEqual(g.ok, true);
  assert.deepStrictEqual(g.missingIndexes, []);
  assert.strictEqual(g.estimatedNonRefundableSol, 0);
});

run("non-refundable gate fails at array boundary when next array is missing", () => {
  // active=-700: bid bin -701 is in array -11, ask bin -699 is in array -10
  const g = evaluateNonRefundableGate({ activeId: -700, existsByIndex: new Map([[-11, true], [-10, false]]) });
  assert.strictEqual(g.ok, false);
  assert.deepStrictEqual(g.missingIndexes, [-10]);
  assert.ok(Math.abs(g.estimatedNonRefundableSol - 0.0264298) < 1e-12);
});

run("non-refundable gate fails closed on unknown existence", () => {
  const g = evaluateNonRefundableGate({ activeId: -742, existsByIndex: new Map() });
  assert.strictEqual(g.ok, false);
  assert.deepStrictEqual(g.missingIndexes, [-11]);
});

// --- sharp-drop entry gate (deep check) -------------------------------------
// Price path: a choppy rise, then a -21% collapse in the last 15 minutes.
// chg30 stays small and the trend efficiency stays below 0.7, so the only
// reason to reject this pool is the sharp drop itself.
function dropFixture(nowSec) {
  const closes = [0.76, 0.95, 1.0, 1.05, 0.95, 0.76, 0.9, 1.0, 0.95, 0.88, 0.8, 0.75];
  const priceBars = closes.map((close, i) => ({
    timestamp: nowSec - (12 - i) * 300,
    open: close,
    high: close * 1.01,
    low: close * 0.99,
    close,
  }));
  const volBars = closes.map((_, i) => ({
    timestamp: nowSec - (12 - i) * 300,
    volume: i >= 9 ? 1000 : 100,
  }));
  const client = {
    poolVolumeHistory: async () => ({ data: volBars }),
    poolOhlcv: async () => ({ data: priceBars }),
  };
  return { client, priceBars, volBars };
}

const DEEP_CFG = {
  minBacktestPnlPct: -1000,
  minBacktestFills: 0,
  maxTrendEfficiency: 0.7,
  maxEntryDropPct: 8,
  regime: {},
};

(async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { client } = dropFixture(nowSec);
  const parsed = parsePoolRow(fixtureRow());

  const mintOk = async () => true; // fixture lolos mint authority (offline)
  const rejected = await deepCheck(client, parsed, DEEP_CFG, { nowSec, fetchMintAuthority: mintOk });
  assert.strictEqual(rejected.pass, false);
  assert.ok(
    rejected.failures.some((f) => f.includes("drop 15m")),
    `harus ada kegagalan sharp-drop, dapat: ${rejected.failures.join(" | ")}`
  );

  const allowed = await deepCheck(client, parsed, { ...DEEP_CFG, maxEntryDropPct: 0 }, { nowSec, fetchMintAuthority: mintOk });
  assert.strictEqual(
    allowed.failures.some((f) => f.includes("drop 15m")),
    false,
    `tanpa gate tidak boleh ada kegagalan drop: ${allowed.failures.join(" | ")}`
  );

  // Sisi naik TIDAK boleh ditolak: gate-nya satu sisi (drop saja).
  const upCloses = [0.75, 0.8, 0.9, 0.95, 0.9, 0.76, 0.8, 0.9, 0.95, 1.0, 1.1, 1.25];
  const upBars = upCloses.map((close, i) => ({
    timestamp: nowSec - (12 - i) * 300,
    open: close,
    high: close * 1.01,
    low: close * 0.99,
    close,
  }));
  const upClient = {
    poolVolumeHistory: async () => ({
      data: upCloses.map((_, i) => ({ timestamp: nowSec - (12 - i) * 300, volume: i >= 9 ? 1000 : 100 })),
    }),
    poolOhlcv: async () => ({ data: upBars }),
  };
  const up = await deepCheck(upClient, parsed, DEEP_CFG, { nowSec, fetchMintAuthority: mintOk });
  assert.strictEqual(
    up.failures.some((f) => f.includes("drop 15m")),
    false,
    `pool yang naik tajam tidak boleh kena gate drop: ${up.failures.join(" | ")}`
  );

  console.log("ok - sharp-drop entry gate rejects a crashing pool, keeps rising pools");

  // Mint authority gate di deep check (fail-closed) + semantik cache:
  // mati = permanen, aktif = TTL pendek, kegagalan tidak di-cache.
  clearMintAuthorityCache();
  const mintParsed = parsePoolRow(fixtureRow());
  mintParsed.nonSolMint = "MintActive111111111111111111111111111111";
  const activeRes = await deepCheck(client, mintParsed, { ...DEEP_CFG, maxEntryDropPct: 0 }, { nowSec, fetchMintAuthority: async () => false });
  assert.strictEqual(activeRes.pass, false);
  assert.ok(activeRes.failures.some((f) => f.includes("mint authority masih aktif")), `dapat: ${activeRes.failures.join(" | ")}`);

  clearMintAuthorityCache();
  const unknownParsed = parsePoolRow(fixtureRow());
  unknownParsed.nonSolMint = "MintUnknown11111111111111111111111111111";
  const unknownRes = await deepCheck(client, unknownParsed, { ...DEEP_CFG, maxEntryDropPct: 0 }, { nowSec, fetchMintAuthority: async () => null });
  assert.strictEqual(unknownRes.pass, false);
  assert.ok(unknownRes.failures.some((f) => f.includes("mint authority tidak terkonfirmasi mati")), `dapat: ${unknownRes.failures.join(" | ")}`);

  clearMintAuthorityCache();
  let trueCalls = 0;
  const fetcherTrue = async () => { trueCalls++; return true; };
  const CACHE_MINT = "MintCache1111111111111111111111111111111";
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherTrue, nowMs: 1000 }), true);
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherTrue, nowMs: 1000 + 365 * 86_400_000 }), true);
  assert.strictEqual(trueCalls, 1, "mint yang sudah mati di-cache permanen");

  clearMintAuthorityCache();
  let falseCalls = 0;
  const fetcherFalse = async () => { falseCalls++; return false; };
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherFalse, nowMs: 1000 }), false);
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherFalse, nowMs: 2000 }), false);
  assert.strictEqual(falseCalls, 1, "mint aktif masih dalam TTL, tidak fetch ulang");
  await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherFalse, nowMs: 1000 + 31 * 60_000 });
  assert.strictEqual(falseCalls, 2, "mint aktif dicek ulang setelah TTL lewat");

  clearMintAuthorityCache();
  let flakyCalls = 0;
  const fetcherFlaky = async () => { flakyCalls++; if (flakyCalls === 1) throw new Error("RPC sibuk"); return true; };
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherFlaky, nowMs: 1000 }), null);
  assert.strictEqual(await resolveMintAuthorityDisabled(CACHE_MINT, { fetcher: fetcherFlaky, nowMs: 1000 }), true);
  assert.strictEqual(flakyCalls, 2, "kegagalan tidak di-cache, percobaan berikut fetch lagi");
  console.log("ok - mint authority: aktif ditolak, tak diketahui gagal-aman, cache mati permanen/aktif ber-TTL");
  console.log("all scanner tests passed");
})();

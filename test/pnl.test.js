const assert = require("assert");
const {
  computeNav,
  evaluateProfitStop,
  evaluateRegimeStop,
  nextSlowTrendStreak,
  evaluateSlowTrendExit,
  applyPaperArrayRent,
  BIN_ARRAY_RENT_SOL,
  POSITION_RENT_SOL,
} = require("../src/pnl");

function run(name, fn) {
  fn();
  console.log("ok -", name);
}

run("position rent constant matches measured on-chain minimum-size rent", () => {
  // Measured 2026-12-17: minimum-size position account (8,120 bytes) holds
  // 21,238,600 lamports at the current sysvar rate (2,575 lamports/byte).
  // The SDK's POSITION_FEE (0.05740608) is stale (old rate 6,960).
  assert.strictEqual(POSITION_RENT_SOL, 0.0212386);
  assert.notStrictEqual(POSITION_RENT_SOL, 0.05740608);
});

run("computeNav sums components", () => {
  assert.ok(Math.abs(computeNav({ walletSolDelta: -0.5, positionValueSol: 1.02, idleValueSol: 0.03 }) - 0.55) < 1e-12);
});

run("computeNav rejects non-finite components", () => {
  assert.throws(() => computeNav({ walletSolDelta: NaN, positionValueSol: 0, idleValueSol: 0 }));
});

const BIG = { minRuntimeMin: 45, drawdownPct: 1000, maxLossPct: 0 };

run("soft no-profit stop does not fire before min runtime", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.9, peakNavSol: 1, nav30AgoSol: 1,
    enteredAtMs: 0, nowMs: 10 * 60000, cfg: BIG,
  });
  assert.strictEqual(r.stop, false);
});

run("soft no-profit stop fires after min runtime when NAV <= start and falling", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.99, peakNavSol: 1.01, nav30AgoSol: 1.0,
    enteredAtMs: 0, nowMs: 60 * 60000, cfg: BIG,
  });
  assert.strictEqual(r.stop, true);
});

run("profitability stop fully disabled when both limits are 0 (incl. no-profit rule)", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.85, peakNavSol: 1.0, nav30AgoSol: 1.0,
    enteredAtMs: 0, nowMs: 120 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 0, maxLossPct: 0 },
  });
  assert.strictEqual(r.stop, false);
});

run("soft stop does not fire while NAV is recovering in last 30m", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.99, peakNavSol: 1.01, nav30AgoSol: 0.98,
    enteredAtMs: 0, nowMs: 60 * 60000, cfg: BIG,
  });
  assert.strictEqual(r.stop, false);
});

run("drawdown stop fires at limit", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.9, peakNavSol: 1.0, nav30AgoSol: 0.95,
    enteredAtMs: 0, nowMs: 10 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 5, maxLossPct: 0 },
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons.some((x) => x.includes("drawdown")));
});

run("drawdown stop is percentage-based: 5% of NAV awal, not absolute SOL", () => {
  // Posisi kecil 0,005 SOL: batas lama (0,02 SOL absolut) tidak akan pernah
  // terpicu; batas baru = 5% × 0,005 = 0,00025 SOL.
  const r = evaluateProfitStop({
    startNavSol: 0.005, navSol: 0.00474, peakNavSol: 0.005, nav30AgoSol: 0.005,
    enteredAtMs: 0, nowMs: 10 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 5, maxLossPct: 0 },
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons.some((x) => x.includes("5%")));
});

run("drawdown stop does not fire below the percentage limit on a small position", () => {
  const r = evaluateProfitStop({
    startNavSol: 0.005, navSol: 0.0048, peakNavSol: 0.005, nav30AgoSol: 0.005,
    enteredAtMs: 0, nowMs: 10 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 5, maxLossPct: 0 },
  });
  assert.strictEqual(r.stop, false);
});

run("hard max-loss stop fires regardless of runtime", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.85, peakNavSol: 1.0, nav30AgoSol: 0.9,
    enteredAtMs: 0, nowMs: 5 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 1000, maxLossPct: 10 },
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons.some((x) => x.includes("kerugian kumulatif")));
});

run("max-loss stop is percentage-based: 10% of NAV awal on a small position", () => {
  const r = evaluateProfitStop({
    startNavSol: 0.005, navSol: 0.0044, peakNavSol: 0.005, nav30AgoSol: 0.005,
    enteredAtMs: 0, nowMs: 5 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 1000, maxLossPct: 10 },
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons.some((x) => x.includes("10%")));
});

run("max-loss stop does not fire below the percentage limit", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 0.95, peakNavSol: 1.0, nav30AgoSol: 0.9,
    enteredAtMs: 0, nowMs: 5 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 1000, maxLossPct: 10 },
  });
  assert.strictEqual(r.stop, false);
});

run("healthy position does not stop", () => {
  const r = evaluateProfitStop({
    startNavSol: 1, navSol: 1.02, peakNavSol: 1.03, nav30AgoSol: 1.0,
    enteredAtMs: 0, nowMs: 120 * 60000,
    cfg: { minRuntimeMin: 45, drawdownPct: 5, maxLossPct: 10 },
  });
  assert.strictEqual(r.stop, false);
});

run("strong-trend exit fires on first strong trend reading", () => {
  const r = evaluateRegimeStop({ metrics: { strongTrend: true, chg30: -0.139 } });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons[0].includes("-13.9%"));
});

run("strong-trend exit does not fire without a strong trend", () => {
  assert.strictEqual(evaluateRegimeStop({ metrics: { strongTrend: false, chg30: 0.02 } }).stop, false);
  assert.strictEqual(evaluateRegimeStop({ metrics: null }).stop, false);
  assert.strictEqual(evaluateRegimeStop({}).stop, false);
});

run("strong-trend exit mode always: exits regardless of NAV", () => {
  const r = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: 0.105 },
    navSol: 1.12,
    startNavSol: 1,
    peakNavSol: 1.12,
    mode: "always",
  });
  assert.strictEqual(r.stop, true);
});

run("strong-trend exit mode nav_guard: keeps a winner that is still above entry NAV", () => {
  const r = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: 0.105 },
    navSol: 1.1135,
    startNavSol: 1,
    peakNavSol: 1.1135,
    mode: "nav_guard",
    givebackPct: 5,
  });
  assert.strictEqual(r.stop, false);
  assert.deepStrictEqual(r.reasons, []);
});

run("strong-trend exit mode nav_guard: exits when NAV is at/below entry NAV", () => {
  const flat = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: -0.104 },
    navSol: 1.0,
    startNavSol: 1,
    peakNavSol: 1.0,
    mode: "nav_guard",
    givebackPct: 5,
  });
  assert.strictEqual(flat.stop, true);
  assert.ok(flat.reasons[0].includes("nav_guard"));
  const losing = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: -0.197 },
    navSol: 0.956,
    startNavSol: 1,
    peakNavSol: 1.0218,
    mode: "nav_guard",
    givebackPct: 5,
  });
  assert.strictEqual(losing.stop, true);
});

run("strong-trend exit mode nav_guard: exits when giveback from peak exceeds threshold", () => {
  const r = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: -0.104 },
    navSol: 1.1333,
    startNavSol: 1,
    peakNavSol: 1.215,
    mode: "nav_guard",
    givebackPct: 5,
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons[0].includes("giveback"));
});

run("strong-trend exit mode nav_guard: giveback just under threshold keeps running", () => {
  const r = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: -0.104 },
    navSol: 1.1883,
    startNavSol: 1,
    peakNavSol: 1.2147,
    mode: "nav_guard",
    givebackPct: 5,
  });
  assert.strictEqual(r.stop, false);
});

run("strong-trend exit mode nav_guard: fail-safe exits when NAV data missing", () => {
  const r = evaluateRegimeStop({
    metrics: { strongTrend: true, chg30: 0.105 },
    navSol: null,
    startNavSol: null,
    peakNavSol: null,
    mode: "nav_guard",
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons[0].includes("fail-safe"));
});

run("nextSlowTrendStreak increments only on high efficiency, resets otherwise", () => {
  assert.strictEqual(nextSlowTrendStreak(0, { trendEfficiency30: 0.95 }), 1);
  assert.strictEqual(nextSlowTrendStreak(1, { trendEfficiency30: 1.0 }), 2);
  assert.strictEqual(nextSlowTrendStreak(2, { trendEfficiency30: 0.5 }), 0);
  assert.strictEqual(nextSlowTrendStreak(2, null), 0);
  assert.strictEqual(nextSlowTrendStreak(0, { trendEfficiency30: 0.95 }, 0.99), 0);
});

run("slow-trend exit fires after required streak while NAV below start (TWO session shape)", () => {
  const r = evaluateSlowTrendExit({
    metrics: { trendEfficiency30: 1.0 },
    highEffStreak: 2,
    requiredStreak: 2,
    navSol: 0.9783,
    startNavSol: 1,
  });
  assert.strictEqual(r.stop, true);
});

run("slow-trend exit does not fire on first high-efficiency check or while NAV >= start", () => {
  const base = { metrics: { trendEfficiency30: 1.0 }, requiredStreak: 2, startNavSol: 1 };
  assert.strictEqual(evaluateSlowTrendExit({ ...base, highEffStreak: 1, navSol: 0.97 }).stop, false);
  assert.strictEqual(evaluateSlowTrendExit({ ...base, highEffStreak: 3, navSol: 1.02 }).stop, false);
  assert.strictEqual(evaluateSlowTrendExit({ ...base, highEffStreak: 3, navSol: null }).stop, false);
});

run("paper array rent: first array seeded free, each new array charged once", () => {
  assert.strictEqual(BIN_ARRAY_RENT_SOL, 0.0264298);
  let s = applyPaperArrayRent(null, -100); // array index floor(-100/70) = -2, seeded
  assert.deepStrictEqual(s.seenIndexes, [-2]);
  assert.strictEqual(s.rentSol, 0);
  assert.strictEqual(s.newArray, false);
  assert.strictEqual(s.chargedRent, false);
  assert.strictEqual(s.arrayIndex, -2);
  s = applyPaperArrayRent(s, -90); // same array (-2)
  assert.strictEqual(s.rentSol, 0);
  assert.strictEqual(s.newArray, false);
  s = applyPaperArrayRent(s, -65); // floor(-65/70) = -1, new array
  assert.strictEqual(s.newArray, true);
  assert.ok(Math.abs(s.rentSol - BIN_ARRAY_RENT_SOL) < 1e-12);
  s = applyPaperArrayRent(s, -100); // back to first array: no double charge
  assert.strictEqual(s.newArray, false);
  assert.ok(Math.abs(s.rentSol - BIN_ARRAY_RENT_SOL) < 1e-12);
  s = applyPaperArrayRent(s, -10); // array -1 already seen... floor(-10/70) = -1
  assert.strictEqual(s.newArray, false);

  // Array that already existed on-chain when first entered: FREE (live pays
  // nothing — the SDK needs no initialize_bin_array instruction for it).
  const existed = applyPaperArrayRent({ seenIndexes: [-2], rentSol: 0 }, -65, undefined, {
    arrayExistedOnChain: true,
  });
  assert.strictEqual(existed.chargedRent, false);
  assert.strictEqual(existed.enteredExistingArray, true);
  assert.strictEqual(existed.newArray, false);
  assert.strictEqual(existed.rentSol, 0);
  assert.deepStrictEqual(existed.seenIndexes, [-2, -1]);

  // Array proven missing on-chain: charged exactly once.
  const missing = applyPaperArrayRent({ seenIndexes: [-2], rentSol: 0 }, -65, undefined, {
    arrayExistedOnChain: false,
  });
  assert.strictEqual(missing.chargedRent, true);
  assert.strictEqual(missing.enteredExistingArray, false);
  assert.ok(Math.abs(missing.rentSol - BIN_ARRAY_RENT_SOL) < 1e-12);
});

console.log("all pnl tests passed");

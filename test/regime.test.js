const assert = require("assert");
const { evaluateRegime, simulatePingpongBacktest, simulatePingpongBacktestExpanded } = require("../src/regime");

const NOW = 2_000_000_000; // fixed "now" (seconds)

// Build ascending 5m bars ending one bar before NOW (all completed).
function barsFromCloses(closes, volPerBar) {
  const n = closes.length;
  const vol = Array.isArray(volPerBar) ? volPerBar : closes.map(() => volPerBar);
  return closes.map((close, i) => ({
    timestamp: NOW - 300 * (n - i),
    open: close,
    high: close * 1.005,
    low: close * 0.995,
    close,
    volume: vol[i],
  }));
}

function run(name, fn) {
  fn();
  console.log("ok -", name);
}

// Dead pool: tiny volume, flat price -> TUNGGU (no position)
run("dead pool -> TUNGGU", () => {
  const closes = Array(13).fill(100);
  const r = evaluateRegime({ volBars: barsFromCloses(closes, 10), priceBars: barsFromCloses(closes, 10), binStep: 100, nowSec: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, "TUNGGU");
  assert.strictEqual(r.metrics.dead, true);
});

// Burst + oscillation -> START, low trend efficiency
run("burst + oscillation -> START", () => {
  const closes = [100, 102, 100, 102.5, 100.5, 102, 100, 102, 100.5, 102, 100, 102.5, 100.5];
  const vols = [...Array(10).fill(100), 500, 500, 500];
  const r = evaluateRegime({ volBars: barsFromCloses(closes, vols), priceBars: barsFromCloses(closes, vols), binStep: 100, nowSec: NOW });
  assert.strictEqual(r.verdict, "START");
  assert.ok(r.metrics.range15 >= 3, `range15 ${r.metrics.range15}`);
  assert.ok(r.metrics.trendEfficiency30 < 0.5, `eff ${r.metrics.trendEfficiency30}`);
});

// One-way trend -> TUNGGU without position, efficiency ~1
run("one-way trend -> TUNGGU, efficiency ~1", () => {
  const closes = Array.from({ length: 13 }, (_, i) => 100 * Math.pow(1.02, i));
  const r = evaluateRegime({ volBars: barsFromCloses(closes, 500), priceBars: barsFromCloses(closes, 500), binStep: 100, nowSec: NOW });
  assert.strictEqual(r.verdict, "TUNGGU");
  assert.strictEqual(r.metrics.strongTrend, true);
  assert.ok(r.metrics.trendEfficiency30 > 0.95, `eff ${r.metrics.trendEfficiency30}`);
});

// Position present: far out + idle > stopIdleMin -> STOP even in a burst
run("position far out and idle -> STOP", () => {
  const closes = [100, 102, 100, 102.5, 100.5, 102, 100, 102, 100.5, 102, 100, 102.5, 100.5];
  const vols = [...Array(10).fill(100), 500, 500, 500];
  const r = evaluateRegime({
    volBars: barsFromCloses(closes, vols),
    priceBars: barsFromCloses(closes, vols),
    binStep: 100,
    positionInfo: { inRange: false, distBins: 5, lastEventAgeMin: 30 },
    nowSec: NOW,
  });
  assert.strictEqual(r.verdict, "STOP");
});

// Volume-history bars carry no OHLC (production Data API shape) and must
// still be usable — regression for normalizeVolumeBars.
run("volume-only bars (no OHLC) are accepted", () => {
  const closes = [100, 102, 100, 102.5, 100.5, 102, 100, 102, 100.5, 102, 100, 102.5, 100.5];
  const vols = [...Array(10).fill(100), 500, 500, 500];
  const volOnly = vols.map((volume, i) => ({ timestamp: NOW - 300 * (closes.length - i), volume }));
  const r = evaluateRegime({ volBars: volOnly, priceBars: barsFromCloses(closes, vols), binStep: 100, nowSec: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, "START");
});

// Insufficient data -> ok=false, TUNGGU
run("insufficient data -> ok=false", () => {
  const closes = [100, 101];
  const r = evaluateRegime({ volBars: barsFromCloses(closes, 100), priceBars: barsFromCloses(closes, 100), binStep: 100, nowSec: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.verdict, "TUNGGU");
});

// Backtest: oscillating path tanpa data volume per bin tidak lagi
// mengklaim fee per fill (model lama). PnL murni harga, fee nol.
run("backtest oscillation flat without volume fees", () => {
  const closes = [];
  for (let i = 0; i < 16; i++) closes.push(i % 2 === 0 ? 100 : 102.5);
  const sim = simulatePingpongBacktest({ bars: barsFromCloses(closes, 100), binStep: 100, feePct: 0.018, startSol: 1 });
  assert.ok(sim.fills >= 4, `fills ${sim.fills}`);
  assert.ok(Math.abs(sim.pnlPct) < 1e-9, `pnlPct ${sim.pnlPct}`);
  assert.strictEqual(sim.feesSol, 0);
  // Dengan volume lewat bin + pangsa eksplisit, fee baru terakru dari situ.
  const simFee = simulatePingpongBacktest({
    bars: barsFromCloses(closes, 100),
    binStep: 100,
    feePct: 0.018,
    startSol: 1,
    volumesSol: Array(closes.length).fill(100),
    ourShare: 0.5,
  });
  assert.ok(simFee.feesSol > 0, `feesSol ${simFee.feesSol}`);
  assert.ok(simFee.pnlPct > 0, `pnlPct ${simFee.pnlPct}`);
});

// Backtest: straight-line downtrend loses (adverse inventory > fees)
run("backtest downtrend negative", () => {
  const closes = Array.from({ length: 20 }, (_, i) => 100 * Math.pow(0.99, i));
  const sim = simulatePingpongBacktest({ bars: barsFromCloses(closes, 100), binStep: 100, feePct: 0.018, startSol: 1 });
  assert.ok(sim.pnlPct < 0, `pnlPct ${sim.pnlPct}`);
});

// Expanded intrabar shadow sim: wick paths produce at least as many fills
// as the close-only replay on an oscillating series, and both path orders
// are reported (the true intrabar order is unknown).
run("expanded backtest captures intrabar crossings", () => {
  const closes = [];
  for (let i = 0; i < 16; i++) closes.push(i % 2 === 0 ? 100 : 102.5);
  const bars = barsFromCloses(closes, 100);
  const close = simulatePingpongBacktest({ bars, binStep: 100, feePct: 0.018, startSol: 1 });
  const exp = simulatePingpongBacktestExpanded({ bars, binStep: 100, feePct: 0.018, startSol: 1 });
  assert.ok(exp.hl && exp.lh, "both intrabar orders simulated");
  assert.ok(exp.avgFills >= close.fills, `avgFills ${exp.avgFills} >= close fills ${close.fills}`);
  assert.ok(Number.isFinite(exp.avgPnlPct));
});

console.log("all regime tests passed");

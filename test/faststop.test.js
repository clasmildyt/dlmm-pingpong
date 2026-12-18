const assert = require("assert");
const {
  FAST_STOP_EXIT_CODE,
  createPriceBuffer,
  pushPrice,
  evaluateFastStop,
} = require("../src/faststop");

function run(name, fn) {
  fn();
  console.log("ok -", name);
}

const T0 = 1_700_000_000_000;

function series(points, start = T0, stepSec = 10) {
  // points: [price, ...] -> samples every stepSec seconds
  const buf = createPriceBuffer();
  points.forEach((price, i) => pushPrice(buf, start + i * stepSec * 1000, price));
  return buf.samples;
}

run("fast stop exit code is stable", () => {
  assert.strictEqual(FAST_STOP_EXIT_CODE, 42);
});

run("holding SOL (side Y) never triggers the fast stop", () => {
  const samples = series([1, 0.9, 0.8, 0.7]);
  const r = evaluateFastStop({
    samples,
    side: "Y",
    nowMs: T0 + 30_000,
    windowSec: 180,
    movePct: 3,
  });
  assert.strictEqual(r.stop, false);
});

run("token side: a 5% drop inside the window triggers the stop", () => {
  const samples = series([1, 0.99, 0.98, 0.95]);
  const r = evaluateFastStop({
    samples,
    side: "X",
    nowMs: T0 + 30_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0,
  });
  assert.strictEqual(r.stop, true);
  assert.ok(r.reasons[0].includes("harga turun"));
});

run("token side: a drop below the threshold does not trigger", () => {
  const samples = series([1, 0.99, 0.98, 0.975]);
  const r = evaluateFastStop({
    samples,
    side: "X",
    nowMs: T0 + 30_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0,
  });
  assert.strictEqual(r.stop, false);
});

run("token side: a slow bleed outside the window does not trigger the fast stop", () => {
  // 1% down every 2 minutes for 10 minutes: inside any 3-minute window the
  // move stays under 3%. The slow rules (drawdown/no-profit) own this shape,
  // the fast stop must not fire.
  const samples = series([1, 0.99, 0.98, 0.97, 0.96, 0.95], T0, 120);
  const r = evaluateFastStop({
    samples,
    side: "X",
    nowMs: T0 + 600_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0,
  });
  assert.strictEqual(r.stop, false);
});

run("pre-fill crash does not trigger: the fill price is the reference", () => {
  // Price crashed 20% BEFORE we bought the token (the fill price), then it
  // held flat. The fast stop must stay quiet: the bot buys the dip.
  const buf = createPriceBuffer();
  pushPrice(buf, T0, 1.0);
  pushPrice(buf, T0 + 60_000, 0.8);
  const fillPrice = 0.8;
  pushPrice(buf, T0 + 60_000, 0.8);
  pushPrice(buf, T0 + 120_000, 0.8);
  const r = evaluateFastStop({
    samples: buf.samples,
    side: "X",
    nowMs: T0 + 120_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0 + 60_000,
    tokenEntryPrice: fillPrice,
  });
  assert.strictEqual(r.stop, false);
});

run("crash right after the fill triggers (measured from the fill price)", () => {
  const buf = createPriceBuffer();
  pushPrice(buf, T0, 1.0);
  pushPrice(buf, T0 + 60_000, 0.8); // fill happened here at 0.8
  pushPrice(buf, T0 + 90_000, 0.76); // -5% below the fill price
  const r = evaluateFastStop({
    samples: buf.samples,
    side: "X",
    nowMs: T0 + 90_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0 + 60_000,
    tokenEntryPrice: 0.8,
  });
  assert.strictEqual(r.stop, true);
});

run("a later collapse in an old position still triggers (rolling window)", () => {
  // Position opened 30 minutes ago (token side), price flat, then -6% in 2
  // minutes: the fast stop must catch it even though the entry is old.
  const buf = createPriceBuffer();
  pushPrice(buf, T0, 1.0);
  pushPrice(buf, T0 + 1_800_000, 1.0);
  pushPrice(buf, T0 + 1_860_000, 0.99);
  pushPrice(buf, T0 + 1_920_000, 0.94);
  const r = evaluateFastStop({
    samples: buf.samples,
    side: "X",
    nowMs: T0 + 1_920_000,
    windowSec: 180,
    movePct: 3,
    tokenEntryAtMs: T0,
  });
  assert.strictEqual(r.stop, true);
});

run("no samples / disabled threshold never triggers", () => {
  assert.strictEqual(evaluateFastStop({ samples: [], side: "X", nowMs: T0 }).stop, false);
  assert.strictEqual(
    evaluateFastStop({ samples: series([1, 0.5]), side: "X", nowMs: T0 + 10_000, movePct: 0 }).stop,
    false
  );
});

run("price buffer collapses duplicates and prunes old samples", () => {
  const buf = createPriceBuffer({ maxAgeMs: 60_000, maxSamples: 10 });
  for (let i = 0; i < 5; i++) pushPrice(buf, T0 + i * 1000, 1);
  assert.strictEqual(buf.samples.length, 1);
  pushPrice(buf, T0 + 5000, 1.01);
  assert.strictEqual(buf.samples.length, 2);
  pushPrice(buf, T0 + 120_000, 1.02);
  assert.ok(buf.samples.every((s) => s.t >= T0 + 120_000 - 60_000));
});

run("integration: paper fill Y->X lalu harga turun -> fast stop dari harga fill", () => {
  // Menggabungkan modul yang sama dengan bot.js: simulasi paper (src/paper.js)
  // + fast stop (src/faststop.js).
  const { createPaperPosition, paperStep } = require("../src/paper");
  const startActive = 100;
  const paper = createPaperPosition({ activeId: startActive, sol: 1 });
  const priceOfBin = (binId) => Math.pow(1.01, binId);
  const buf = createPriceBuffer();

  // Harga turun satu bin: posisi Y (bid) terisi -> sekarang memegang token.
  const t1 = T0;
  pushPrice(buf, t1, priceOfBin(startActive));
  const step1 = paperStep(paper, {
    activeId: startActive - 1,
    prevActiveId: startActive,
    priceOfBin,
    feePct: 0.02,
  });
  assert.ok(step1.fill && step1.fill.to === "X", "harus ada fill Y->X");
  const tokenEntryAtMs = t1;
  const tokenEntryPrice = step1.fill.price;

  // Harga turun lagi satu bin (1%) setelah fill.
  const t2 = T0 + 30_000;
  pushPrice(buf, t2, priceOfBin(startActive - 2));
  const r = evaluateFastStop({
    samples: buf.samples,
    side: paper.side,
    nowMs: t2,
    windowSec: 180,
    movePct: 0.5,
    tokenEntryAtMs,
    tokenEntryPrice,
  });
  assert.strictEqual(paper.side, "X", "posisi harus memegang token");
  assert.strictEqual(r.stop, true, "fast stop harus terpicu");
  assert.ok(r.reasons[0].includes("harga turun"), r.reasons[0]);
});

console.log("all faststop tests passed");

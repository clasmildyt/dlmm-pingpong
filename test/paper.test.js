const assert = require("assert");
const { createPaperPosition, paperStep, applyPaperRebalance } = require("../src/paper");

// 1% per bin, price 1.0 at bin -101.
const priceOfBin = (binId) => Math.pow(1.01, binId + 101);

const near = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

// Start: active -100, bid at -101, 1 SOL.
const paper = createPaperPosition({ activeId: -100, sol: 1 });
assert.strictEqual(paper.binId, -101);
assert.strictEqual(paper.side, "Y");
assert.strictEqual(paper.sol, 1);

// Tick 1: first tick, active unchanged, order rests at active-1.
let r = paperStep(paper, { activeId: -100, prevActiveId: null, priceOfBin, feePct: 0.02 });
assert.strictEqual(r.fill, null);
assert.strictEqual(r.decision.action, "none");
assert.strictEqual(paper.binId, -101);

// Tick 2: price falls through the bid -> Y becomes X at 1.0.
r = paperStep(paper, { activeId: -101, prevActiveId: -100, priceOfBin, feePct: 0.02 });
assert.ok(r.fill);
assert.strictEqual(r.fill.from, "Y");
assert.strictEqual(r.fill.to, "X");
assert.strictEqual(paper.side, "X");
assert.strictEqual(paper.fills, 1);
near(paper.token, 1); // 1 / 1.0, konversi di harga bin tanpa bonus fee
assert.strictEqual(r.decision.action, "none"); // at the active bin, wait

// Tick 3: price falls further; token stays token, ask trails but stays at -101.
r = paperStep(paper, { activeId: -102, prevActiveId: -101, priceOfBin, feePct: 0.02 });
assert.strictEqual(r.fill, null);
assert.strictEqual(paper.side, "X");
assert.strictEqual(paper.binId, -101);
near(r.value, Math.pow(1.01, -1)); // marked at active -102

// Tick 4: price rises back through the ask -> X becomes Y at 1.0.
r = paperStep(paper, { activeId: -100, prevActiveId: -102, priceOfBin, feePct: 0.02 });
assert.ok(r.fill);
assert.strictEqual(r.fill.from, "X");
assert.strictEqual(r.fill.to, "Y");
assert.strictEqual(paper.side, "Y");
assert.strictEqual(paper.fills, 2);
near(paper.sol, 1); // kembali ke 1 SOL di harga bin 1.0

// Tick 5: price rises above the bid -> re-center bid to active-1.
r = paperStep(paper, { activeId: -99, prevActiveId: -100, priceOfBin, feePct: 0.02 });
assert.strictEqual(r.fill, null);
assert.strictEqual(r.decision.action, "rebalance");
assert.strictEqual(r.decision.targetBin, -100);
assert.strictEqual(paper.binId, -100);
assert.strictEqual(paper.rebalances, 1);

// Tick 6: price falls back through the re-centered bid -> Y becomes X at 1.01.
r = paperStep(paper, { activeId: -100, prevActiveId: -99, priceOfBin, feePct: 0.02 });
assert.ok(r.fill);
assert.strictEqual(r.fill.from, "Y");
assert.strictEqual(r.fill.to, "X");
assert.strictEqual(paper.side, "X");
assert.strictEqual(paper.fills, 3);
near(paper.token, 1 / 1.01);

// Tick 7: price falls one bin; no double fill.
r = paperStep(paper, { activeId: -101, prevActiveId: -100, priceOfBin, feePct: 0.02 });
assert.strictEqual(r.fill, null);
assert.strictEqual(paper.side, "X");
assert.strictEqual(paper.fills, 3);

// Tick 8: price rises through the ask -> X becomes Y at 1.01.
r = paperStep(paper, { activeId: -99, prevActiveId: -101, priceOfBin, feePct: 0.02 });
assert.ok(r.fill);
assert.strictEqual(r.fill.from, "X");
assert.strictEqual(r.fill.to, "Y");
assert.strictEqual(paper.side, "Y");
assert.strictEqual(paper.fills, 4);
near(paper.sol, 1);

// Tanpa volume yang melewati bin, fill tidak lagi memberi fee sama sekali
// (model lama memberi bonus fee penuh per fill - sumber angka monster).
assert.strictEqual(paper.feesSol, 0);
assert.strictEqual(paper.feesClaimedSol, 0);

// No jump into the active bin: after a resting placement the bid simply
// stays at active-1 until price actually crosses it. Deposits never target
// the active bin (delta 0), so composition only changes via real trades.
const p2 = createPaperPosition({ activeId: -100, sol: 1 });
let r2 = paperStep(p2, { activeId: -98, prevActiveId: -100, priceOfBin, feePct: 0 });
assert.strictEqual(r2.decision.action, "rebalance");
assert.strictEqual(r2.decision.delta, -1);
assert.strictEqual(p2.binId, -99);
r2 = paperStep(p2, { activeId: -98, prevActiveId: -98, priceOfBin, feePct: 0 });
assert.strictEqual(r2.decision.action, "none"); // resting at active-1, no jump to active
assert.strictEqual(p2.binId, -99);
r2 = paperStep(p2, { activeId: -97, prevActiveId: -98, priceOfBin, feePct: 0 });
assert.strictEqual(r2.decision.action, "rebalance"); // trail to new active-1
assert.strictEqual(r2.decision.delta, -1);
assert.strictEqual(p2.binId, -98);
r2 = paperStep(p2, { activeId: -97, prevActiveId: -97, priceOfBin, feePct: 0 });
assert.strictEqual(r2.decision.action, "none"); // still resting
assert.strictEqual(p2.binId, -98);
assert.strictEqual(p2.rebalances, 2);

// Invalid starting size is rejected.
assert.throws(() => createPaperPosition({ activeId: -100, sol: 0 }), /PAPER_SOL/);

// --- Rent guard: rebalance yang butuh bin array baru tidak boleh jalan ----
// Skenario nyata 17 Des 04:00: posisi di bin -353 (array -6, sudah ada),
// harga naik -> target bin -350 (array -5, BELUM ada) => harus ditolak.
{
  const p3 = createPaperPosition({ activeId: -352, sol: 1 });
  assert.strictEqual(p3.binId, -353);
  assert.strictEqual(p3.side, "Y");

  // allowRebalance=false: posisi TIDAK boleh bergerak (caller menolak move).
  const refused = paperStep(p3, {
    activeId: -349,
    prevActiveId: -352,
    priceOfBin,
    feePct: 0.02,
    allowRebalance: false,
  });
  assert.strictEqual(refused.decision.action, "rebalance", "move-nya tetap dilaporkan");
  assert.strictEqual(refused.decision.targetBin, -350, "target = active-1 = -350 (array -5)");
  assert.strictEqual(refused.applied, false, "tidak boleh diterapkan");
  assert.strictEqual(p3.binId, -353, "posisi tetap di bin lama");
  assert.strictEqual(p3.rebalances, 0, "tidak ada rebalance yang dihitung");

  // allowRebalance=true (default): move berjalan seperti biasa.
  const allowed = paperStep(p3, {
    activeId: -349,
    prevActiveId: -349,
    priceOfBin,
    feePct: 0.02,
  });
  assert.strictEqual(allowed.applied, true);
  assert.strictEqual(p3.binId, -350);
  assert.strictEqual(p3.rebalances, 1);
  console.log("ok - rent guard: rebalance lintas batas array bisa ditolak (posisi tidak bergerak)");
}

// --- Parity fill -> target: guard harus mengecek target SETELAH fill -------
// Fill membalik sisi yang dipegang (Y -> X), sehingga target rebalance
// berubah dari active-1 menjadi active+1. Guard yang mengecek target
// pra-fill akan salah menilai array (bisa.reject yang sebenarnya aman, atau
// loloskan yang sebenarnya butuh rent).
{
  const p4 = createPaperPosition({ activeId: -1133, sol: 1 });
  assert.strictEqual(p4.binId, -1134);
  assert.strictEqual(p4.side, "Y");

  // Active turun 3 bin (-1133 -> -1136): bid di -1134 ter-fill Y->X, lalu
  // posisi harus rebalance ke ask active+1 = -1135.
  const r4 = paperStep(p4, {
    activeId: -1136,
    prevActiveId: -1133,
    priceOfBin,
    feePct: 0.02,
    allowRebalance: false,
  });
  assert.ok(r4.fill, "fill terjadi saat active turun melewati resting bid");
  assert.strictEqual(r4.fill.from, "Y");
  assert.strictEqual(r4.fill.to, "X");
  assert.strictEqual(p4.side, "X", "sisi berubah setelah fill");
  assert.strictEqual(r4.decision.action, "rebalance");
  assert.strictEqual(r4.decision.side, "X", "keputusan memakai sisi baru (X)");
  assert.strictEqual(
    r4.decision.targetBin,
    -1135,
    "target = active+1 = -1135 (bukan active-1 = -1137 seperti prediksi pra-fill)"
  );
  assert.strictEqual(p4.binId, -1134, "posisi belum bergerak (guard belum mengizinkan)");
  assert.strictEqual(p4.rebalances, 0);

  // Gerak bisa diterapkan setelah guard mengizinkan (parity dengan live).
  assert.strictEqual(applyPaperRebalance(p4, r4.decision), true);
  assert.strictEqual(p4.binId, -1135);
  assert.strictEqual(p4.rebalances, 1);
  console.log("ok - parity fill->target: guard mengecek array dari target setelah fill");
}

// --- Fee dari volume lewat bin x pangsa likuiditas (bukan per fill) -----
{
  // Regresi monster: sentuh bid (-1) lalu pulang ke 0 tanpa volume yang
  // melewati bin => tidak ada fee, nilai kembali persis ke awal.
  const p5 = createPaperPosition({ activeId: -100, sol: 1 });
  let r5 = paperStep(p5, { activeId: -101, prevActiveId: -100, priceOfBin, feePct: 0.02 });
  assert.ok(r5.fill, "sentuhan ke bid tetap mengisi posisi di model paper");
  near(p5.token, 1);
  near(r5.feeAccrued, 0);
  r5 = paperStep(p5, { activeId: -100, prevActiveId: -101, priceOfBin, feePct: 0.02 });
  assert.ok(r5.fill, "pulang melewati ask mengisi balik");
  near(p5.sol, 1);
  near(r5.value, 1);
  near(p5.feesSol, 0);

  // Saat bin posisi menjadi bin aktif dan ada volume lewat: fee terakru
  // sebesar volume x pangsa x tarif, terhitung di value, dan terlipat ke
  // posisi saat rebalance (klaim fee).
  const p6 = createPaperPosition({ activeId: -100, sol: 1 });
  paperStep(p6, { activeId: -101, prevActiveId: -100, priceOfBin, feePct: 0.02 }); // fill -> token 1 di bin -101
  const r6 = paperStep(p6, {
    activeId: -101,
    prevActiveId: -101,
    priceOfBin,
    feePct: 0.02,
    volumeThroughBinSol: 10,
    ourShare: 0.1,
  });
  near(r6.feeAccrued, 0.02); // 10 x 0,1 x 0,02
  near(p6.feesSol, 0.02);
  near(r6.value, 1.02); // token 1 x harga 1.0 + fee terakru 0,02
  paperStep(p6, { activeId: -100, prevActiveId: -101, priceOfBin, feePct: 0.02 }); // jual balik -> 1 SOL
  const r6b = paperStep(p6, { activeId: -99, prevActiveId: -100, priceOfBin, feePct: 0.02 }); // rebalance -> lipat fee
  assert.strictEqual(r6b.decision.action, "rebalance");
  near(p6.sol, 1.02);
  near(p6.feesSol, 0);
  near(p6.feesClaimedSol, 0.02);
  console.log("ok - fee paper: sentuh tanpa volume = 0; volume x pangsa terakru dan terlipat saat rebalance");
}

console.log("all paper tests passed");

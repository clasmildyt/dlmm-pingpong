#!/usr/bin/env node
/**
 * Eksperimen OFFLINE: sticky target vs trailing target (1-bin ping-pong).
 *
 * Memutar ulang sesi-sesi paper yang SUDAH tercatat di journal memakai
 * OHLCV 5m Data API per pool, dengan dua kebijakan penempatan target:
 *
 *   trailing (baseline, sama seperti bot sekarang):
 *     setelah fill, target selalu active+1 (token) / active-1 (SOL)
 *     dan dikejar setiap kali active bin berubah.
 *   sticky:
 *     target diunci relatif ke bin fill terakhir (fill+1 / fill-1) dan
 *     TIDAK digeser mengikuti active bin. Hanya di-anchor ulang saat
 *     fill berikutnya terjadi.
 *
 * Keduanya memakai simulasi fill yang sama dengan src/paper.js
 * (Y->X saat harga turun menembus bid, X->Y saat naik menembus ask),
 * tanpa bonus fee per fill (fee dimatikan di eksperimen ini karena volume
 * per bin tidak tersedia dari OHLCV agregat; konservatif untuk kedua
 * varian), tanpa stop supervisor (fast-stop/NAV/regime).
 * Di akhir jendela sesi yang sebenarnya, posisi dilikuidasi pakai harga
 * tick terakhir (mark-to-market), jadi kedua varian dibandingkan pada
 * horizon yang sama persis.
 *
 * Batasan jujur: OHLCV 5m jauh lebih kasar dari tick 1,5 dtk bot live.
 * Mode utama "close" hanya memakai harga close antar candle (konservatif,
 * melewatkan round-trip intra-candle). Mode "ohlc" memakai path
 * open->low->high->close / open->high->low->close sebagai sensitivitas.
 * Hasil adalah bukti awal arah, bukan replika live.
 *
 * Pemakaian:
 *   node scripts/sticky-experiment.cjs [--journal=auto-state/journal.jsonl]
 *                                       [--out=/tmp/opencode/sticky-results.json]
 *
 * Script ini hanya MEMBACA journal dan Data API (GET). Tidak menulis
 * journal/state apa pun, dan tidak mengimpor bot/supervisor.
 */

const fs = require("fs");
const path = require("path");
const { DatapiClient } = require("../src/datapi");

const ROOT = path.resolve(__dirname, "..");

function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}

const JOURNAL = path.resolve(ROOT, arg("journal", "auto-state/journal.jsonl"));
const OUT = arg("out", "");
const CHUNK_SEC = 6 * 3600; // API menolak rentang terlalu besar; 6 jam aman.

// ---------------- sesi dari journal (pola yang sama dgn replay/compare) ---
function loadClosedSessions(file) {
  const rows = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const open = new Map();
  const sessions = [];
  for (const r of rows) {
    if (r.type === "bot_started" && r.pool) {
      open.set(r.pool, {
        pool: r.pool,
        startTs: r.ts,
        startMs: Date.parse(r.ts),
        positionSol: typeof r.positionSol === "number" && r.positionSol > 0 ? r.positionSol : 1,
      });
    } else if ((r.type === "stop_requested" || r.type === "session_end_shutdown") && r.pool && open.has(r.pool)) {
      const s = open.get(r.pool);
      open.delete(r.pool);
      sessions.push({
        ...s,
        endTs: r.ts,
        endMs: Date.parse(r.ts),
        actualPnlPct:
          typeof r.pnlSol === "number" && typeof r.startNavSol === "number" && r.startNavSol > 0
            ? (r.pnlSol / r.startNavSol) * 100
            : null,
      });
    }
  }
  return sessions.filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs);
}

// ---------------- ambil candle per pool (chunk 6 jam, gabung + dedup) -----
async function fetchPoolCandles(client, addr, fromMs, toMs) {
  const byTs = new Map();
  for (let t = Math.floor(fromMs / 1000); t < Math.ceil(toMs / 1000); t += CHUNK_SEC) {
    const end = Math.min(t + CHUNK_SEC, Math.ceil(toMs / 1000));
    const resp = await client.poolOhlcv(addr, { timeframe: "5m", startTime: t, endTime: end });
    const items = Array.isArray(resp) ? resp : resp?.data || [];
    for (const c of items) {
      if (c && typeof c.timestamp === "number") byTs.set(c.timestamp, c);
    }
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function ticksFor(candles, session, mode) {
  const inWin = candles.filter(
    (c) => c.timestamp * 1000 + 300_000 > session.startMs && c.timestamp * 1000 < session.endMs
  );
  if (inWin.length < 2) return [];
  const ticks = [];
  const push = (p) => {
    if (typeof p === "number" && p > 0 && ticks[ticks.length - 1] !== p) ticks.push(p);
  };
  if (mode === "close") {
    push(inWin[0].open);
    for (const c of inWin) push(c.close);
  } else {
    for (const c of inWin) {
      if (c.close >= c.open) [c.open, c.low, c.high, c.close].forEach(push);
      else [c.open, c.high, c.low, c.close].forEach(push);
    }
  }
  return ticks;
}

// ---------------- simulasi satu varian atas satu sesi ---------------------
function simulate(ticks, binStepBps, variant, startSol = 1) {
  const step = binStepBps / 10_000;
  const logStep = Math.log1p(step);
  const idOf = (p) => Math.floor(Math.log(p) / logStep);
  const priceOf = (id) => Math.exp(id * logStep);

  let active0 = idOf(ticks[0]);
  let side = "Y";
  let binId = active0 - 1;
  let anchor = active0; // bin virtual fill terakhir (awal: seolah fill di aktif awal)
  let sol = startSol;
  let token = 0;
  let fills = 0;
  let rebalances = 0;
  let tokenTicks = 0;
  let prevActive = active0;
  let peak = startSol;
  let trough = startSol;

  const valueAt = (activeId) => (side === "X" ? token * priceOf(activeId) : sol);

  for (let i = 1; i < ticks.length; i++) {
    const activeId = idOf(ticks[i]);

    // Fill (sama persis pola src/paper.js)
    if (side === "Y" && activeId < prevActive && binId >= activeId && binId <= prevActive) {
      const px = priceOf(binId);
      token = sol / px; // tanpa bonus fee per fill (selaras model paper baru)
      sol = 0;
      side = "X";
      fills++;
      anchor = binId;
    } else if (side === "X" && activeId > prevActive && binId >= prevActive && binId <= activeId) {
      const px = priceOf(binId);
      sol = token * px;
      token = 0;
      side = "Y";
      fills++;
      anchor = binId;
    }

    if (side === "X") tokenTicks++;

    // Keputusan target
    if (binId !== activeId) {
      let target;
      if (variant === "sticky") target = anchor + (side === "X" ? 1 : -1);
      else target = activeId + (side === "X" ? 1 : -1);
      if (target !== binId) {
        binId = target;
        rebalances++;
      }
    }

    const v = valueAt(activeId);
    if (v > peak) peak = v;
    if (v < trough) trough = v;
    prevActive = activeId;
  }

  const lastPrice = ticks[ticks.length - 1];
  const finalValue = side === "X" ? token * lastPrice : sol;
  return {
    pnlPct: ((finalValue - startSol) / startSol) * 100,
    pnlSol: finalValue - startSol,
    fills,
    rebalances,
    troughPct: ((trough - startSol) / startSol) * 100,
    peakPct: ((peak - startSol) / startSol) * 100,
    tokenShare: ticks.length > 1 ? tokenTicks / (ticks.length - 1) : 0,
    endSide: side,
  };
}

function summarize(rows, key) {
  const vals = rows.map((r) => r[key].pnlPct).sort((x, y) => x - y);
  const n = vals.length;
  const median = n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2;
  return {
    totalSol: rows.reduce((a, r) => a + r[key].pnlSol, 0),
    meanPct: vals.reduce((a, x) => a + x, 0) / n,
    medianPct: median,
    wins: vals.filter((x) => x > 0.0001).length,
    losses: vals.filter((x) => x < -0.0001).length,
    flats: vals.filter((x) => Math.abs(x) <= 0.0001).length,
    fills: rows.reduce((a, r) => a + r[key].fills, 0),
    rebalances: rows.reduce((a, r) => a + r[key].rebalances, 0),
    avgTroughPct: rows.reduce((a, r) => a + r[key].troughPct, 0) / n,
    avgTokenShare: rows.reduce((a, r) => a + r[key].tokenShare, 0) / n,
  };
}

async function main() {
  const sessions = loadClosedSessions(JOURNAL);
  console.log(`journal: ${JOURNAL}`);
  console.log(`sesi tutup terbaca: ${sessions.length}`);

  const byPool = new Map();
  for (const s of sessions) {
    if (!byPool.has(s.pool)) byPool.set(s.pool, []);
    byPool.get(s.pool).push(s);
  }
  console.log(`pool unik: ${byPool.size}`);

  const client = new DatapiClient();
  const poolInfo = new Map(); // addr -> {binStep, feePct}
  const poolCandles = new Map();
  let skippedPools = 0;

  for (const [addr, list] of byPool) {
    try {
      const info = await client.getPool(addr);
      const binStep = Number(info?.pool_config?.bin_step);
      const baseFeePct = Number(info?.pool_config?.base_fee_pct);
      if (!Number.isFinite(binStep) || binStep <= 0) throw new Error("bin_step tidak ada");
      poolInfo.set(addr, { binStep, feePct: Number.isFinite(baseFeePct) ? baseFeePct / 100 : 0 });
      const from = Math.min(...list.map((s) => s.startMs));
      const to = Math.max(...list.map((s) => s.endMs));
      poolCandles.set(addr, await fetchPoolCandles(client, addr, from, to));
      console.log(`  pool ${addr.slice(0, 8)}… binStep=${binStep} sesi=${list.length} candle=${poolCandles.get(addr).length}`);
    } catch (e) {
      skippedPools += list.length;
      console.log(`  pool ${addr.slice(0, 8)}… DILEWATI (${String(e.message || e).slice(0, 100)})`);
    }
  }

  const results = { close: [], ohlc: [] };
  let skippedNoTicks = 0;

  for (const s of sessions) {
    const info = poolInfo.get(s.pool);
    if (!info) continue;
    const candles = poolCandles.get(s.pool) || [];
    const row = {
      pool: s.pool,
      startTs: s.startTs,
      endTs: s.endTs,
      actualPnlPct: s.actualPnlPct,
      binStep: info.binStep,
    };
    let ok = false;
    for (const mode of ["close", "ohlc"]) {
      const ticks = ticksFor(candles, s, mode);
      if (ticks.length < 3) continue;
      ok = true;
      row[mode] = {
        trailing: simulate(ticks, info.binStep, "trailing", s.positionSol),
        sticky: simulate(ticks, info.binStep, "sticky", s.positionSol),
        ticks: ticks.length,
      };
    }
    if (!ok) skippedNoTicks++;
    else results.close.push(row);
  }

  console.log(`\nsesi ter-simulasi: ${results.close.length} (dilewati tanpa candle cukup: ${skippedNoTicks}, pool gagal: ${skippedPools})`);

  const report = { generatedAt: new Date().toISOString(), journal: JOURNAL, sessions: results.close };
  for (const mode of ["close", "ohlc"]) {
    const rows = results.close.filter((r) => r[mode]);
    const wrap = (variant) => rows.map((r) => ({ v: r[mode][variant] }));
    const statsOf = (variant) => {
      const vals = wrap(variant).map((x) => x.v.pnlPct).sort((a, b) => a - b);
      const n = vals.length;
      return {
        totalSol: wrap(variant).reduce((a, x) => a + x.v.pnlSol, 0),
        meanPct: vals.reduce((a, x) => a + x, 0) / n,
        medianPct: n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2,
        wins: vals.filter((x) => x > 0.0001).length,
        losses: vals.filter((x) => x < -0.0001).length,
        flats: vals.filter((x) => Math.abs(x) <= 0.0001).length,
        fills: wrap(variant).reduce((a, x) => a + x.v.fills, 0),
        rebalances: wrap(variant).reduce((a, x) => a + x.v.rebalances, 0),
        avgTroughPct: wrap(variant).reduce((a, x) => a + x.v.troughPct, 0) / n,
        avgTokenShare: wrap(variant).reduce((a, x) => a + x.v.tokenShare, 0) / n,
      };
    };
    const T = statsOf("trailing");
    const S = statsOf("sticky");
    let stickyBetter = 0, trailingBetter = 0, same = 0;
    for (const r of rows) {
      const d = r[mode].sticky.pnlPct - r[mode].trailing.pnlPct;
      if (Math.abs(d) <= 0.0001) same++;
      else if (d > 0) stickyBetter++;
      else trailingBetter++;
    }
    // Validasi simulator: trailing-sim vs PnL aktual sesi (korelasi kasar + selisih rata-rata)
    const pairs = rows.filter((r) => typeof r.actualPnlPct === "number");
    let corr = null, mad = null;
    if (pairs.length > 3) {
      const xs = pairs.map((r) => r.actualPnlPct), ys = pairs.map((r) => r[mode].trailing.pnlPct);
      const mx = xs.reduce((a, x) => a + x, 0) / xs.length, my = ys.reduce((a, x) => a + x, 0) / ys.length;
      let num = 0, dx = 0, dy = 0;
      for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); dx += (xs[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }
      corr = dx && dy ? num / Math.sqrt(dx * dy) : null;
      mad = xs.reduce((a, x, i) => a + Math.abs(x - ys[i]), 0) / xs.length;
    }

    console.log(`\n=== mode ${mode} (n=${rows.length}) ===`);
    console.log("                trailing        sticky");
    console.log(`total SOL     ${T.totalSol.toFixed(4).padStart(10)}    ${S.totalSol.toFixed(4).padStart(10)}`);
    console.log(`mean %        ${(T.meanPct >= 0 ? "+" : "") + T.meanPct.toFixed(2)}%  ${(S.meanPct >= 0 ? "+" : "") + S.meanPct.toFixed(2)}%`);
    console.log(`median %      ${(T.medianPct >= 0 ? "+" : "") + T.medianPct.toFixed(2)}%  ${(S.medianPct >= 0 ? "+" : "") + S.medianPct.toFixed(2)}%`);
    console.log(`W/L/F         ${T.wins}/${T.losses}/${T.flats}      ${S.wins}/${S.losses}/${S.flats}`);
    console.log(`fills         ${String(T.fills).padStart(10)}    ${String(S.fills).padStart(10)}`);
    console.log(`rebalances    ${String(T.rebalances).padStart(10)}    ${String(S.rebalances).padStart(10)}`);
    console.log(`avg trough %  ${T.avgTroughPct.toFixed(2)}%      ${S.avgTroughPct.toFixed(2)}%`);
    console.log(`avg token%    ${(T.avgTokenShare * 100).toFixed(1)}%        ${(S.avgTokenShare * 100).toFixed(1)}%`);
    console.log(`sticky menang ${stickyBetter} sesi | trailing menang ${trailingBetter} | sama ${same}`);
    if (corr !== null) console.log(`validasi trailing-sim vs aktual: korelasi=${corr.toFixed(3)} meanAbsDiff=${mad.toFixed(2)}pp (n=${pairs.length})`);
    for (const cost of [0.0001, 0.0005]) {
      console.log(`net @ biaya rebalance ${cost} SOL: trailing ${(T.totalSol - T.rebalances * cost).toFixed(4)} | sticky ${(S.totalSol - S.rebalances * cost).toFixed(4)}`);
    }
    report[mode] = { trailing: T, sticky: S, stickyBetter, trailingBetter, same, corr, mad };
  }

  if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
    console.log(`\ndetail per sesi: ${OUT}`);
  }
}

main().catch((e) => {
  console.error("eksperimen gagal:", e.message || e);
  process.exit(1);
});

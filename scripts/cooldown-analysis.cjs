#!/usr/bin/env node
/**
 * Analisis durasi cooldown dari journal supervisor paper.
 *
 * Cooldown = jarak minimum antara "sesi pool X berhenti" dan "sesi pool X
 * dimulai lagi". Bot memperlakukan ini sebagai blacklist per pool.
 *
 * Script ini merekonstruksi sesi per pool dari journal, menghitung jarak
 * re-entry tiap sesi, lalu mengelompokkannya ke bucket waktu dan meringkas
 * PnL per bucket - supaya durasi cooldown terbaik bisa ditentukan dari data,
 * bukan dari tebakan.
 *
 * Catatan: bucket dengan sampel kecil (< 5 sesi) tidak boleh dipakai untuk
 * mengambil keputusan.
 *
 * Pemakaian: npm run cooldown
 */

const fs = require("fs");
const path = require("path");
const { wibTimestamp } = require("../src/journal");

const ROOT = path.resolve(__dirname, "..");

function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}

const BRANCHES = [
  { name: "always", file: arg("a", "auto-state/journal.jsonl") },
  { name: "nav_guard", file: arg("b", "auto-state-navguard/journal.jsonl") },
];

const BUCKETS = [
  { key: "0-5m", max: 300 },
  { key: "5-15m", max: 900 },
  { key: "15-30m", max: 1800 },
  { key: "30-60m", max: 3600 },
  { key: "1-2h", max: 7200 },
  { key: ">2h", max: Infinity },
];

function bucketOf(sec) {
  for (const b of BUCKETS) if (sec <= b.max) return b.key;
  return ">2h";
}

function tsMs(s) {
  return Date.parse(s);
}

/** Rekonstruksi sesi dari journal: start (bot_started) -> stop (stop_requested). */
function loadSessions(file) {
  if (!fs.existsSync(file)) return { sessions: [], missing: true };
  const rows = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  const open = new Map();
  const sessions = [];
  let lastSignalTs = null;
  for (const r of rows) {
    const pool = r.pool;
    if (r.type === "supervisor_signal") {
      lastSignalTs = r.ts;
      continue;
    }
    if (r.type === "bot_started") {
      if (open.has(pool)) open.delete(pool);
      open.set(pool, { pool, startTs: r.ts, startMs: tsMs(r.ts), stop: null, rentSol: 0, rentEvents: 0 });
    } else if (r.type === "paper_array_rent" && open.has(pool)) {
      open.get(pool).rentSol += Number(r.cumulativeRentSol || 0);
      open.get(pool).rentEvents += 1;
    } else if ((r.type === "stop_requested" || r.type === "session_end_shutdown") && open.has(pool)) {
      const s = open.get(pool);
      s.stop = r;
      s.stopMs = tsMs(r.ts);
      sessions.push(s);
      open.delete(pool);
    }
  }
  for (const [, s] of open) {
    const orphan = lastSignalTs && s.startTs < lastSignalTs;
    sessions.push({ ...s, stop: null, open: true, orphan: Boolean(orphan) });
  }
  return { sessions, missing: false };
}

function summarize(sessions) {
  // Untuk tiap pool, urutkan sesi berdasarkan waktu mulai; jarak re-entry =
  // (mulai sesi ini) - (selesai sesi sebelumnya pada pool yang sama).
  const byPool = new Map();
  for (const s of sessions) {
    if (!byPool.has(s.pool)) byPool.set(s.pool, []);
    byPool.get(s.pool).push(s);
  }
  const reentries = [];
  for (const [, list] of byPool) {
    list.sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      if (!prev.stopMs || !cur.startMs) continue;
      const gapSec = Math.max(0, Math.round((cur.startMs - prev.stopMs) / 1000));
      reentries.push({
        pool: cur.pool,
        gapSec,
        bucket: bucketOf(gapSec),
        pnlSol: cur.stop && Number.isFinite(cur.stop.pnlSol) ? cur.stop.pnlSol : null,
        prevPnlSol: prev.stop && Number.isFinite(prev.stop.pnlSol) ? prev.stop.pnlSol : null,
        prevReason: prev.stop ? String(prev.stop.reason || "") : "",
        rentSol: cur.rentSol,
        rentEvents: cur.rentEvents,
        startTs: cur.startTs,
        startMs: cur.startMs,
      });
    }
  }

  const closed = reentries.filter((r) => r.pnlSol !== null);
  const groups = new Map();
  for (const b of BUCKETS) groups.set(b.key, []);
  for (const r of closed) groups.get(r.bucket).push(r);

  const rows = [];
  for (const [key, list] of groups) {
    const pnls = list.map((r) => r.pnlSol);
    const wins = pnls.filter((p) => p > 1e-9).length;
    const losses = pnls.filter((p) => p < -1e-9).length;
    const flats = pnls.length - wins - losses;
    const rent = list.reduce((a, r) => a + r.rentSol, 0);
    rows.push({
      bucket: key,
      n: pnls.length,
      wins,
      losses,
      flats,
      total: pnls.reduce((a, p) => a + p, 0),
      mean: pnls.length ? pnls.reduce((a, p) => a + p, 0) / pnls.length : 0,
      rentSol: rent,
      rentEvents: list.reduce((a, r) => a + r.rentEvents, 0),
    });
  }
  return { reentries, closed, rows };
}

function main() {
  console.log("Analisis cooldown - PnL per bucket jarak re-entry (paper)\n");
  console.log(`waktu: ${wibTimestamp()}`);
  console.log("Catatan: bucket dengan n < 5 belum layak dipakai mengambil keputusan.\n");

  for (const b of BRANCHES) {
    const file = path.resolve(ROOT, b.file);
    const { sessions, missing } = loadSessions(file);
    if (missing) {
      console.log(`[${b.name}] journal tidak ada`);
      continue;
    }
    const { reentries, closed, rows } = summarize(sessions);
    console.log(`=== ${b.name} ===`);
    console.log(
      `${"bucket".padEnd(8)}${"n".padStart(4)}${"W/L/F".padStart(10)}${"total".padStart(10)}${"mean".padStart(9)}${"rent".padStart(9)}${"array".padStart(7)}`,
    );
    for (const r of rows) {
      console.log(
        `${r.bucket.padEnd(8)}${String(r.n).padStart(4)}${`${r.wins}/${r.losses}/${r.flats}`.padStart(10)}` +
          `${r.total.toFixed(4).padStart(10)}${(r.n ? `${r.mean >= 0 ? "+" : ""}${(r.mean * 100).toFixed(2)}%` : "-").padStart(9)}` +
          `${r.rentSol.toFixed(4).padStart(9)}${String(r.rentEvents).padStart(7)}`,
      );
    }
    console.log(`total re-entry tercatat: ${reentries.length} (tertutup: ${closed.length})`);
    console.log("");
    for (const r of closed.sort((a, b2) => a.gapSec - b2.gapSec).slice(-12)) {
      console.log(
        `  ${wibTimestamp(new Date(r.startMs)).slice(0, 16)} ${r.pool.slice(0, 10)} jeda=${String(r.gapSec).padStart(6)}s ` +
          `pnl=${r.pnlSol >= 0 ? "+" : ""}${(r.pnlSol * 100).toFixed(2)}% rent=${r.rentSol.toFixed(4)} ` +
          `sebelumnya: ${r.prevReason.slice(0, 34)}`,
      );
    }
    console.log("");
  }
}

main();

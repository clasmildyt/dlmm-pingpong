#!/usr/bin/env node
/**
 * Bandingkan dua cabang supervisor paper (A/B) dari journal masing-masing:
 *   - cabang "always"    : auto-state/journal.jsonl
 *   - cabang "nav_guard" : auto-state-navguard/journal.jsonl
 *
 * Yang ditampilkan: jumlah sesi, win/loss/flat, total & mean PnL, PF,
 * median, durasi, dan daftar sesi per cabang (urutan waktu WIB) supaya
 * terlihat pasangan pool yang sama.
 *
 * Pemakaian: npm run compare
 * Baseline pantau dibaca dari monitoring-baseline.json bila ada: sesi yang
 * dimulai sebelum baseline hanya histori, dan bagian baseline menghitung
 * ulang target pantau sejak titik reset tersebut.
 */

const fs = require("fs");
const path = require("path");
const { wibTimestamp } = require("../src/journal");

const ROOT = path.resolve(__dirname, "..");

function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}

function loadBaseline() {
  const file = path.resolve(ROOT, arg("baseline", "monitoring-baseline.json"));
  try {
    const b = JSON.parse(fs.readFileSync(file, "utf8"));
    if (b && Number.isFinite(Date.parse(b.since))) return b;
  } catch {}
  return null;
}

const BRANCHES = [
  { name: "always", file: arg("a", "auto-state/journal.jsonl") },
  { name: "nav_guard", file: arg("b", "auto-state-navguard/journal.jsonl") },
];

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
      open.set(pool, { pool, startTs: r.ts, checks: [], stop: null, stopType: null, fastStop: null });
    } else if (r.type === "regime_check" && open.has(pool)) {
      open.get(pool).checks.push(r);
    } else if (r.type === "fast_stop" && open.has(pool)) {
      open.get(pool).fastStop = r.reason || "fast-stop";
    } else if ((r.type === "stop_requested" || r.type === "session_end_shutdown") && open.has(pool)) {
      const s = open.get(pool);
      s.stop = r;
      s.stopType = r.type;
      sessions.push(s);
      open.delete(pool);
    }
  }
  // Sessions still open: only count them if they belong to the CURRENT
  // supervisor generation (started after the last shutdown signal). Older
  // ones are orphans from a brutal restart and must not distort the stats.
  for (const [, s] of open) {
    const orphan = lastSignalTs && s.startTs < lastSignalTs;
    sessions.push({ ...s, stop: null, open: true, orphan: Boolean(orphan) });
  }
  return { sessions, missing: false };
}

function stats(sessions) {
  const usable = sessions.filter((s) => !s.orphan);
  const closed = usable.filter((s) => s.stop && Number.isFinite(s.stop.pnlSol));
  const pnls = closed.map((s) => s.stop.pnlSol);
  const wins = pnls.filter((p) => p > 1e-9);
  const losses = pnls.filter((p) => p < -1e-9);
  const flats = pnls.length - wins.length - losses.length;
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const median = (a) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const durations = closed.map((s) => s.stop.runtimeMin).filter((d) => Number.isFinite(d));
  return {
    n: usable.length,
    closed: closed.length,
    running: usable.length - closed.length,
    wins: wins.length,
    losses: losses.length,
    flats,
    total: sum(pnls),
    mean: pnls.length ? sum(pnls) / pnls.length : 0,
    median: median(pnls),
    pf: losses.length ? sum(wins) / Math.abs(sum(losses)) : null,
    avgRuntime: durations.length ? sum(durations) / durations.length : null,
    fastStops: usable.filter((s) => s.fastStop).length,
  };
}

function fmtPct(v) {
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;
}

function main() {
  const loaded = BRANCHES.map((b) => ({ ...b, ...loadSessions(path.resolve(ROOT, b.file)) }));
  console.log("A/B supervisor paper - perbandingan kebijakan exit strong-trend");
  console.log(`waktu: ${wibTimestamp()}\n`);

  const table = loaded.map((b) => ({ name: b.name, s: stats(b.sessions) }));
  console.log(
    `${"cabang".padEnd(12)}${"sesi".padStart(6)}${"tutup".padStart(7)}${"jalan".padStart(7)}` +
      `${"W/L/F".padStart(10)}${"total".padStart(10)}${"mean".padStart(9)}${"median".padStart(9)}${"PF".padStart(7)}${"fast".padStart(6)}`
  );
  for (const t of table) {
    const s = t.s;
    console.log(
      `${t.name.padEnd(12)}${String(s.n).padStart(6)}${String(s.closed).padStart(7)}${String(s.running).padStart(7)}` +
        `${`${s.wins}/${s.losses}/${s.flats}`.padStart(10)}${s.total.toFixed(4).padStart(10)}${fmtPct(s.mean).padStart(9)}` +
        `${(s.median === null ? "-" : fmtPct(s.median)).padStart(9)}${(s.pf === null ? "-" : s.pf.toFixed(2)).padStart(7)}` +
        `${String(s.fastStops).padStart(6)}`
    );
  }

  const baseline = loadBaseline();
  if (baseline) {
    const sinceMs = Date.parse(baseline.since);
    const sinceLoaded = loaded.map((b) => ({
      ...b,
      sessions: b.sessions.filter((s) => Date.parse(s.startTs) >= sinceMs),
    }));
    const btable = sinceLoaded.map((b) => ({ name: b.name, s: stats(b.sessions) }));
    console.log(`\n--- baseline pantau (sejak ${baseline.label || baseline.since}) ---`);
    console.log(
      `target: >= ${baseline.targetSessions || 40} sesi tutup nav_guard dan >= ${baseline.targetDivergencesMin || 5} divergensi sejak baseline`
    );
    console.log(
      `${"cabang".padEnd(12)}${"sesi".padStart(6)}${"tutup".padStart(7)}${"jalan".padStart(7)}` +
        `${"W/L/F".padStart(10)}${"total".padStart(10)}${"mean".padStart(9)}${"median".padStart(9)}${"PF".padStart(7)}${"fast".padStart(6)}`
    );
    for (const t of btable) {
      const s = t.s;
      console.log(
        `${t.name.padEnd(12)}${String(s.n).padStart(6)}${String(s.closed).padStart(7)}${String(s.running).padStart(7)}` +
          `${`${s.wins}/${s.losses}/${s.flats}`.padStart(10)}${s.total.toFixed(4).padStart(10)}${fmtPct(s.mean).padStart(9)}` +
          `${(s.median === null ? "-" : fmtPct(s.median)).padStart(9)}${(s.pf === null ? "-" : s.pf.toFixed(2)).padStart(7)}` +
          `${String(s.fastStops).padStart(6)}`
      );
    }
    const pctOf = (s) =>
      s.stop && Number.isFinite(s.stop.pnlSol)
        ? Number.isFinite(s.stop.startNavSol) && s.stop.startNavSol > 0
          ? (s.stop.pnlSol / s.stop.startNavSol) * 100
          : s.stop.pnlSol * 100
        : null;
    const keyOf = (s) => `${wibTimestamp(new Date(s.startTs)).slice(0, 16)}|${s.pool}`;
    const maps = sinceLoaded.map((b) => {
      const m = new Map();
      for (const s of b.sessions) {
        if (s.orphan || !s.stop) continue;
        const pct = pctOf(s);
        if (pct !== null) m.set(keyOf(s), pct);
      }
      return m;
    });
    let paired = 0;
    let divergences = 0;
    let navWins = 0;
    let alwaysWins = 0;
    for (const [k, navPct] of maps[1]) {
      if (!maps[0].has(k)) continue;
      paired++;
      const alwaysPct = maps[0].get(k);
      if (Math.abs(navPct - alwaysPct) > 0.005) {
        divergences++;
        if (navPct > alwaysPct) navWins++;
        else alwaysWins++;
      }
    }
    console.log(
      `divergensi sejak baseline: ${divergences} (nav_guard menang ${navWins}, always menang ${alwaysWins}) dari ${paired} sesi berpasangan, target >= ${baseline.targetDivergencesMin || 5}`
    );
  }

  console.log("\n--- sesi per cabang (WIB) ---");
  for (const b of loaded) {
    console.log(`\n[${b.name}]`);
    if (b.missing) {
      console.log("  journal tidak ada");
      continue;
    }
    for (const s of b.sessions) {
      if (s.orphan) {
        console.log(`  ${wibTimestamp(new Date(s.startTs)).slice(0, 16)} ${s.pool.slice(0, 10)}   orphan  (restart brutal, tidak dihitung)`);
        continue;
      }
      const sp = s.stop;
      const pnl = sp && Number.isFinite(sp.pnlSol) ? fmtPct(sp.pnlSol) : "JALAN";
      const reason = s.fastStop
        ? "fast-stop"
        : sp
          ? String(sp.reason || "").slice(0, 44)
          : "masih jalan";
      console.log(`  ${wibTimestamp(new Date(s.startTs)).slice(0, 16)} ${s.pool.slice(0, 10)} ${pnl.padStart(9)}  ${reason}`);
    }
  }

  const a = table[0].s;
  const b = table[1].s;
  console.log("\n--- selisih (nav_guard - always) ---");
  console.log(`total PnL : ${(b.total - a.total).toFixed(4)} SOL`);
  console.log(`sesi tutup: ${b.closed} vs ${a.closed}`);
  console.log(`fast-stop : ${b.fastStops} vs ${a.fastStops}`);
  if (a.closed < 10 || b.closed < 10) {
    console.log("\nbelum cukup sampel untuk keputusan (target >= 10 sesi per cabang).");
  }
}

main();

#!/usr/bin/env node
/**
 * Replay offline: bandingkan kebijakan exit strong-trend "always" vs
 * "nav_guard" terhadap sesi-sesi yang SUDAH tercatat di
 * auto-state/journal.jsonl.
 *
 * Yang direplay: urutan regime_check tiap sesi (NAV, verdict regime, metrics
 * tren, streak slow-trend) lalu aturan exit yang sama seperti supervisor:
 *   1. regime STOP
 *   2. strong-trend exit   (differen antar-policy)
 *   3. slow-trend exit     (efficiency >= 0,9 selama 2 cek + NAV < awal)
 *   4. profitability stop  (max-loss 10% / drawdown 5% dari NAV awal /
 *                            no-profit setelah 45 mnt)
 *
 * Batasan (sengaja jujur): data rekaman hanya berisi cek-cek yang terjadi
 * sampai sesi benar-benar tutup. Kalau sebuah kebijakan TIDAK keluar di
 * dalam rekaman, sesi itu dianggap masih berjalan - hasil akhirnya tidak
 * diketahui, dan ditampilkan sebagai "LANJUT (unknown)" plus batas bawah
 * worst-case (NAV dibatasi drawdown stop yang berlaku juga di live).
 *
 * Pemakaian:
 *   node scripts/replay-exit-policy.cjs [--journal=auto-state/journal.jsonl]
 *                                       [--giveback=5]
 */

const fs = require("fs");
const path = require("path");
const {
  evaluateProfitStop,
  evaluateRegimeStop,
  evaluateSlowTrendExit,
} = require("../src/pnl");

const ROOT = path.resolve(__dirname, "..");

function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}

const JOURNAL = path.resolve(ROOT, arg("journal", "auto-state/journal.jsonl"));
const GIVEBACK_PCT = Number(arg("giveback", 5));
const SLOW_EFF = 0.9;
const SLOW_CHECKS = 2;
const PROFIT_CFG = { minRuntimeMin: 45, drawdownPct: 5, maxLossPct: 10 };

function wib(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString("en-GB", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function loadSessions(file) {
  const rows = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const open = new Map();
  const sessions = [];
  for (const r of rows) {
    const pool = r.pool;
    if (r.type === "bot_started") {
      if (open.has(pool)) open.delete(pool); // orphan session tanpa stop
      open.set(pool, { pool, startTs: r.ts, startWall: Date.parse(r.ts), checks: [], stop: null, stopType: null });
    } else if (r.type === "regime_check" && open.has(pool)) {
      open.get(pool).checks.push(r);
    } else if ((r.type === "stop_requested" || r.type === "session_end_shutdown") && open.has(pool)) {
      const s = open.get(pool);
      s.stop = r;
      s.stopType = r.type;
      sessions.push(s);
      open.delete(pool);
    }
  }
  return sessions;
}

/** NAV 30 menit lalu, dari snapshot cek yang tersedia (mirrors nav30Ago). */
function nav30Ago(checks, idx, nowMs) {
  const target = nowMs - 30 * 60000;
  let best = null;
  for (let i = 0; i <= idx; i++) {
    const c = checks[i];
    if (c.navSol === null || c.navSol === undefined) continue;
    const at = Date.parse(c.ts);
    if (at <= target) best = c.navSol;
    else break;
  }
  return best;
}

/**
 * Replay satu sesi dengan sebuah kebijakan strong-trend.
 * Mengembalikan { exitAt, exitNav, reason, continued }.
 */
function replaySession(session, mode) {
  const checks = session.checks;
  if (!checks.length) return { continued: true, reason: "tidak ada regime_check", exitNav: null, exitAt: null };
  const startNav = session.stop?.startNavSol ?? checks.find((c) => c.startNavSol !== undefined)?.startNavSol ?? null;
  // Peak NAV harus kumulatif HINGGA cek berjalan (bukan peak akhir sesi):
  // kalau memakai peak akhir, replay akan mengira drawdown sudah terjadi
  // sejak awal dan keluar di cek pertama.
  let peak = startNav;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    const nav = c.navSol;
    const m = c.metrics || {};
    const at = Date.parse(c.ts);
    const runtimeMin = (at - session.startWall) / 60000;
    if (Number.isFinite(nav) && (peak === null || !Number.isFinite(peak) || nav > peak)) peak = nav;

    // 1. regime STOP
    if (c.verdict === "STOP") {
      return { exitAt: i, exitNav: nav, reason: `regime STOP: ${(c.reasons || []).join("; ")}`, continued: false };
    }
    // 2. strong-trend exit
    const trend = evaluateRegimeStop({
      metrics: m,
      navSol: nav,
      startNavSol: startNav,
      peakNavSol: peak,
      mode,
      givebackPct: GIVEBACK_PCT,
    });
    if (process.env.REPLAY_DEBUG) {
      console.error(
        `[debug ${mode}] cek#${i + 1} ${c.ts} verdict=${c.verdict} nav=${nav} start=${startNav} peak=${peak} ` +
          `strong=${m.strongTrend} chg30=${m.chg30} -> trendStop=${trend.stop}`
      );
    }
    if (trend.stop) {
      return { exitAt: i, exitNav: nav, reason: `strong-trend exit: ${trend.reasons.join("; ")}`, continued: false };
    }
    // 3. slow-trend exit (streak direkam di journal)
    const slow = evaluateSlowTrendExit({
      metrics: m,
      highEffStreak: c.slowTrendStreak || 0,
      requiredStreak: SLOW_CHECKS,
      navSol: nav,
      startNavSol: startNav,
    });
    if (slow.stop) {
      return { exitAt: i, exitNav: nav, reason: `slow-trend exit: ${slow.reasons.join("; ")}`, continued: false };
    }
    // 4. profitability stop
    if (Number.isFinite(nav) && Number.isFinite(startNav)) {
      const p = evaluateProfitStop({
        startNavSol: startNav,
        navSol: nav,
        peakNavSol: peak,
        nav30AgoSol: nav30Ago(checks, i, at),
        enteredAtMs: session.startWall,
        nowMs: at,
        cfg: PROFIT_CFG,
      });
      if (p.stop) {
        return { exitAt: i, exitNav: nav, reason: `profitability stop: ${p.reasons.join("; ")}`, continued: false };
      }
    }
  }
  return { continued: true, reason: "tidak ada trigger dalam rekaman", exitNav: null, exitAt: null };
}

function fmtPct(v) {
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;
}

function main() {
  if (!fs.existsSync(JOURNAL)) {
    console.error(`journal tidak ditemukan: ${JOURNAL}`);
    process.exit(1);
  }
  const sessions = loadSessions(JOURNAL).filter((s) => s.stop && s.stop.startNavSol);
  console.log(`replay exit-policy: ${sessions.length} sesi dari ${path.relative(ROOT, JOURNAL)}`);
  console.log(`kebijakan: always vs nav_guard (giveback ${GIVEBACK_PCT}% NAV awal)\n`);

  const results = [];
  for (const s of sessions) {
    const a = replaySession(s, "always");
    const g = replaySession(s, "nav_guard");
    const start = s.stop.startNavSol;
    const lastNav = [...s.checks].reverse().find((c) => Number.isFinite(c.navSol))?.navSol ?? null;
    const peak = Math.max(
      ...s.checks.map((c) => (Number.isFinite(c.navSol) ? c.navSol : -Infinity)),
      start
    );
    // batas bawah worst-case kalau sesi lanjut: drawdown stop 5% dari NAV awal
    const floor = Number.isFinite(peak) ? peak - (PROFIT_CFG.drawdownPct / 100) * Math.abs(start) : null;
    results.push({ s, a, g, start, lastNav, peak, floor });
  }

  const pad = (v, n) => String(v ?? "-").padEnd(n);
  console.log(
    `${pad("pool", 12)}${pad("mulai", 12)}${pad("actual", 9)}${pad("always", 9)}${pad("nav_guard", 11)}catatan`
  );
  for (const r of results) {
    const actualPnl = r.s.stop.pnlSol;
    const alwaysPnl = r.a.continued ? null : r.a.exitNav - r.start;
    const guardPnl = r.g.continued ? null : r.g.exitNav - r.start;
    const same = r.a.exitAt === r.g.exitAt;
    const note = r.g.continued
      ? `LANJUT di nav_guard (NAV terakhir ${r.lastNav?.toFixed(4) ?? "-"}, batas bawah drawdown ${r.floor?.toFixed(4) ?? "-"})`
      : same
        ? "sama"
        : `beda cek #${(r.a.exitAt ?? -1) + 1} -> #${(r.g.exitAt ?? -1) + 1}`;
    console.log(
      `${pad(r.s.pool.slice(0, 12), 12)}${pad(wib(r.s.startTs), 12)}${pad(fmtPct(actualPnl / r.start), 9)}` +
        `${pad(alwaysPnl === null ? "LANJUT" : fmtPct(alwaysPnl / r.start), 9)}` +
        `${pad(guardPnl === null ? "LANJUT" : fmtPct(guardPnl / r.start), 11)}${note}`
    );
  }

  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const actual = sum(results.map((r) => r.s.stop.pnlSol || 0));
  const alwaysClosed = results.filter((r) => !r.a.continued);
  const guardClosed = results.filter((r) => !r.g.continued);
  const alwaysPnls = alwaysClosed.map((r) => r.a.exitNav - r.start);
  const guardPnls = guardClosed.map((r) => r.g.exitNav - r.start);
  // sesi yang lanjut di nav_guard: hitung sebagai "belum keluar" + batas bawah
  const guardLowerBound = sum(guardPnls) + sum(
    results.filter((r) => r.g.continued).map((r) => (Number.isFinite(r.floor) ? r.floor - r.start : 0))
  );

  console.log("\n--- RINGKASAN ---");
  console.log(`sesi: ${results.length}`);
  console.log(`PnL aktual (semua sesi tutup):        ${actual.toFixed(4)} SOL`);
  console.log(
    `always   : ${alwaysClosed.length}/${results.length} sesi ketutup di rekaman, PnL ${sum(alwaysPnls).toFixed(4)} SOL`
  );
  console.log(
    `nav_guard: ${guardClosed.length}/${results.length} sesi ketutup di rekaman, PnL ${sum(guardPnls).toFixed(4)} SOL` +
      (results.length > guardClosed.length
        ? ` + ${results.length - guardClosed.length} sesi masih jalan (batas bawah ${guardLowerBound.toFixed(4)} SOL)`
        : "")
  );
  const diff = results.filter((r) => r.a.exitAt !== r.g.exitAt);
  console.log(`sesi dengan titik keluar berbeda: ${diff.length}`);
  for (const r of diff) {
    console.log(
      `  ${r.s.pool.slice(0, 10)} ${wib(r.s.startTs)}: always ${r.a.continued ? "LANJUT" : fmtPct((r.a.exitNav - r.start) / r.start)} -> ` +
        `nav_guard ${r.g.continued ? "LANJUT" : fmtPct((r.g.exitNav - r.start) / r.start)}`
    );
    console.log(`     nav_guard: ${r.g.reason}`);
  }
  console.log(
    "\nCATATAN: sesi 'LANJUT' = data rekaman tidak memuat apa yang terjadi setelahnya; hasil akhirnya unknown." +
      "\n         Batas bawah memakai drawdown stop 5% (aturan yang juga berlaku di live)."
  );
}

main();

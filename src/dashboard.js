/**
 * Local read-only dashboard for the bot logs (separate process, never
 * imported by the bot/supervisor and never writes anything).
 *
 * It tails the two supervisor journals (auto-state/journal.jsonl and
 * auto-state-navguard/journal.jsonl), derives session state from the same
 * events the supervisors journal, and serves a single static page plus a
 * JSON snapshot endpoint. GET-only by design (any other method is
 * rejected) - there is intentionally no control surface. Pool pair names
 * come from journal scan events, backfilled lazily (read-only GET, cached)
 * from the public Meteora Data API for older pools; sessions left open
 * across a supervisor_signal are excluded from active positions (the
 * orphan list stays in the snapshot API but is not rendered, by request).
 * Binds all
 * interfaces by default (DASHBOARD_HOST / --host= to override, e.g.
 * 127.0.0.1 to lock it to this machine) so it can be opened from another
 * computer on the same LAN; do NOT port-forward it to the internet.
 *
 * Run:  node src/dashboard.js [--port=4310]     (or `npm run dashboard`)
 * Open: http://127.0.0.1:4310
 */
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const FEED_TYPES = new Set([
  "bot_started",
  "stop_requested",
  "session_end_shutdown",
  "fast_stop",
  "rent_refused",
  "paper_array_rent",
  "rent_paid_unexpected",
  "rent_gate_skip",
  "exit_result",
  "exit_final_nav",
  "swap_result",
  "unexpected_child_exit",
  "scan_failed",
  "regime_check_failed",
  "run_tick_failed",
  "supervisor_signal",
]);

function stateDirs() {
  const alwaysDir = process.env.AUTO_STATE_DIR || "auto-state";
  return { alwaysDir: path.join(ROOT, alwaysDir), navGuardDir: path.join(ROOT, `${alwaysDir}-navguard`) };
}

function defaultBranches() {
  const { alwaysDir, navGuardDir } = stateDirs();
  return [
    { name: "always", color: "#4dabf7", journalFile: path.join(alwaysDir, "journal.jsonl") },
    { name: "nav_guard", color: "#b197fc", journalFile: path.join(navGuardDir, "journal.jsonl") },
  ];
}

// Monitoring baseline (reset point for pantau thresholds). The compare
// script reads the same file. Missing/invalid file means no baseline:
// since-baseline stats then fall back to all-time stats.
function readBaseline() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "monitoring-baseline.json"), "utf8"));
    if (raw && Number.isFinite(Date.parse(raw.since))) {
      return {
        since: raw.since,
        label: typeof raw.label === "string" && raw.label ? raw.label : raw.since,
        targetSessions:
          Number.isFinite(raw.targetSessions) && raw.targetSessions > 0 ? raw.targetSessions : 40,
        targetDivergencesMin:
          Number.isFinite(raw.targetDivergencesMin) && raw.targetDivergencesMin > 0
            ? raw.targetDivergencesMin
            : 5,
      };
    }
  } catch {}
  return null;
}

function defaultLockFiles() {
  const { alwaysDir, navGuardDir } = stateDirs();
  return [path.join(alwaysDir, "supervisor.lock"), path.join(navGuardDir, "supervisor.lock")];
}

/**
 * Is any supervisor lock held by a live process that actually looks like
 * src/auto.js? (Same pid-reuse guard as the supervisor's own lock check.)
 * Used by --exit-when-idle: the dashboard follows the supervisors and
 * stops itself once the last one is gone.
 */
function supervisorAlive(lockFiles = defaultLockFiles()) {
  for (const file of lockFiles) {
    let pid = null;
    try {
      pid = JSON.parse(fs.readFileSync(file, "utf8")).pid;
    } catch {
      continue;
    }
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch {
      continue;
    }
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("src/auto.js")) continue;
    } catch {
      // Unreadable cmdline: a live lock pid is evidence enough.
    }
    return true;
  }
  return false;
}

function todayWib(nowMs = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

function emptyBranchState(name, color) {
  return {
    name,
    color,
    journalFile: null,
    lastTs: null,
    lastScanTs: null,
    open: new Map(), // pool -> open session
    closed: [], // {pool,startTs,endTs,pnlSol,startNavSol,reason,termType}
    feed: [], // lite events, oldest..newest, capped
    fastStopCount: 0,
    rentRefusedCount: 0,
    lastSignalTs: null, // ts supervisor_signal terakhir (penanda generasi sesi)
    poolNames: new Map(), // pool -> nama pair dari journal scan (mis. "SKYNET-SOL")
  };
}

function liteEvent(branchName, evt) {
  return {
    ts: evt.ts || null,
    type: evt.type || "",
    branch: branchName,
    pool: evt.pool || null,
    reason: evt.reason || null,
    error: evt.error || null,
    verdict: evt.verdict || null,
    pnlSol: typeof evt.pnlSol === "number" ? evt.pnlSol : null,
    code: evt.code !== undefined ? evt.code : null,
  };
}

function applyEvent(st, evt) {
  if (!evt || typeof evt !== "object") return;
  if (evt.ts) st.lastTs = evt.ts;
  if (evt.type === "scan") st.lastScanTs = evt.ts;
  if (evt.type === "supervisor_signal") st.lastSignalTs = evt.ts || st.lastSignalTs;
  if (evt.type === "scan" && Array.isArray(evt.evaluated)) {
    // Nama pair dari Data API ikut dijournal supervisor (mulai format baru);
    // journal lama tidak punya field ini - resolver API mengisi sisanya.
    for (const e of evt.evaluated) {
      if (e && e.pool && typeof e.name === "string" && e.name.trim()) {
        st.poolNames.set(e.pool, e.name.trim().slice(0, 80));
      }
    }
  }
  if (FEED_TYPES.has(evt.type)) {
    st.feed.push(liteEvent(st.name, evt));
    if (st.feed.length > 400) st.feed.shift();
  }
  if (evt.type === "fast_stop") st.fastStopCount++;
  if (evt.type === "rent_refused") st.rentRefusedCount++;

  const pool = evt.pool;
  if (evt.type === "bot_started" && pool) {
    st.open.set(pool, {
      pool,
      startTs: evt.ts || null,
      gapSec: typeof evt.reentryGapSec === "number" ? evt.reentryGapSec : null,
      mode: evt.mode || null,
      startNavSol: null,
      lastNavSol: null,
      lastVerdict: null,
      lastReasons: [],
      lastCheckTs: null,
      checks: 0,
    });
    return;
  }
  if (evt.type === "regime_check" && pool && st.open.has(pool)) {
    const s = st.open.get(pool);
    s.lastCheckTs = evt.ts || s.lastCheckTs;
    if (typeof evt.navSol === "number" && Number.isFinite(evt.navSol)) s.lastNavSol = evt.navSol;
    if (typeof evt.startNavSol === "number" && Number.isFinite(evt.startNavSol)) s.startNavSol = evt.startNavSol;
    s.lastVerdict = evt.verdict || s.lastVerdict;
    s.lastReasons = Array.isArray(evt.reasons) ? evt.reasons : s.lastReasons;
    s.checks++;
    return;
  }
  if ((evt.type === "stop_requested" || evt.type === "session_end_shutdown") && pool) {
    const s = st.open.get(pool) || null;
    st.open.delete(pool);
    st.closed.push({
      pool,
      startTs: s ? s.startTs : null,
      endTs: evt.ts || null,
      pnlSol: typeof evt.pnlSol === "number" ? evt.pnlSol : null,
      startNavSol:
        typeof evt.startNavSol === "number" ? evt.startNavSol : s && typeof s.startNavSol === "number" ? s.startNavSol : null,
      reason: evt.reason || evt.type,
      termType: evt.type,
      runtimeMin: typeof evt.runtimeMin === "number" ? evt.runtimeMin : null,
    });
  }
}

class BranchTracker {
  constructor({ name, color, journalFile }) {
    this.name = name;
    this.color = color;
    this.journalFile = journalFile;
    this.state = emptyBranchState(name, color);
    this.state.journalFile = journalFile;
    this.processedLines = 0;
    this.lastSize = -1;
    this.initialized = false;
  }

  reset() {
    this.state = emptyBranchState(this.name, this.color);
    this.state.journalFile = this.journalFile;
    this.processedLines = 0;
  }

  /** Read appended journal lines since last poll. Returns true if updated. */
  poll() {
    let size;
    try {
      size = fs.statSync(this.journalFile).size;
    } catch {
      if (!this.initialized) {
        this.initialized = true;
        this.lastSize = -1;
      }
      return false;
    }
    if (this.initialized && size === this.lastSize) return false;
    let text;
    try {
      text = fs.readFileSync(this.journalFile, "utf8");
    } catch {
      return false;
    }
    // Only complete lines: drop the trailing segment (empty after final \n,
    // or a partial line if we happened to read mid-append).
    const lines = text.split("\n").slice(0, -1);
    if (lines.length < this.processedLines) this.reset(); // truncated/rotated
    for (let i = this.processedLines; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        applyEvent(this.state, JSON.parse(line));
      } catch {
        // Skip a malformed line; the next poll continues after it.
      }
    }
    this.processedLines = lines.length;
    this.lastSize = size;
    this.initialized = true;
    return true;
  }
}

function pnlPctOf(session) {
  if (
    typeof session.pnlSol === "number" &&
    typeof session.startNavSol === "number" &&
    session.startNavSol > 0
  ) {
    return (session.pnlSol / session.startNavSol) * 100;
  }
  return null;
}

function statsFor(closedList) {
  const withPnl = closedList.filter((s) => typeof s.pnlSol === "number");
  const total = withPnl.reduce((a, s) => a + s.pnlSol, 0);
  return {
    closed: closedList.length,
    wins: withPnl.filter((s) => s.pnlSol > 0).length,
    losses: withPnl.filter((s) => s.pnlSol < 0).length,
    flats: withPnl.filter((s) => s.pnlSol === 0).length,
    totalPnlSol: total,
  };
}

function branchSnapshot(st, today, nowMs, baseline = null) {
  const closedSorted = [...st.closed].sort((a, b) => String(a.endTs).localeCompare(String(b.endTs)));
  const curve = [];
  let cum = 0;
  for (const s of closedSorted) {
    if (typeof s.pnlSol !== "number" || !s.endTs) continue;
    cum += s.pnlSol;
    curve.push({ ts: s.endTs, cumPnlSol: cum });
  }
  const mappedOpen = [...st.open.values()]
    .map((s) => {
      const runtimeMin =
        s.startTs && !Number.isNaN(Date.parse(s.startTs))
          ? Math.max(0, Math.round((nowMs - Date.parse(s.startTs)) / 60000))
          : null;
      const pnlPct =
        typeof s.lastNavSol === "number" && typeof s.startNavSol === "number" && s.startNavSol > 0
          ? (s.lastNavSol / s.startNavSol - 1) * 100
          : null;
      return { ...s, runtimeMin, pnlPct };
    })
    .sort((a, b) => String(b.startTs).localeCompare(String(a.startTs)));
  // Orphan: sesi yang masih "terbuka" di journal padahal mulai sebelum
  // supervisor_signal terakhir. Saat supervisor dimatikan paksa, child bot
  // mati tanpa event tutup, jadi tanpa aturan ini sesi itu tampil terbuka
  // selamanya. Aturan yang sama dipakai scripts/compare-ab.cjs.
  const sigMs = st.lastSignalTs ? Date.parse(st.lastSignalTs) : NaN;
  const isOrphan = (s) =>
    Number.isFinite(sigMs) && s.startTs && !Number.isNaN(Date.parse(s.startTs)) && Date.parse(s.startTs) < sigMs;
  const openSessions = mappedOpen.filter((s) => !isOrphan(s));
  const orphanSessions = mappedOpen.filter(isOrphan);
  const baselineMs = baseline ? Date.parse(baseline.since) : NaN;
  const statsSinceBaseline = Number.isFinite(baselineMs)
    ? statsFor(st.closed.filter((s) => s.startTs && Date.parse(s.startTs) >= baselineMs))
    : statsFor(st.closed);
  return {
    name: st.name,
    color: st.color,
    lastTs: st.lastTs,
    lastScanTs: st.lastScanTs,
    openSessions,
    orphanSessions,
    poolNames: Object.fromEntries(st.poolNames),
    statsAll: statsFor(st.closed),
    statsSinceBaseline,
    statsToday: statsFor(st.closed.filter((s) => String(s.endTs || "").slice(0, 10) === today)),
    fastStopCount: st.fastStopCount,
    rentRefusedCount: st.rentRefusedCount,
    curve,
    recentClosed: closedSorted
      .slice(-30)
      .reverse()
      .map((s) => ({ ...s, pnlPct: pnlPctOf(s) })),
    events: [...st.feed].reverse().slice(0, 200),
  };
}

const POOL_API_BASE = String(process.env.METEORA_DATAPI_BASE || "https://dlmm.datapi.meteora.ag").replace(/\/$/, "");

/**
 * Lazy pool-name resolver: fills pool -> pair name ("SKYNET-SOL") for pools
 * that appear in the UI but have no name in the journal yet. Read-only GETs
 * to the public Meteora Data API, serialized (rate-limited) in the
 * background; failures are swallowed and retried at most once per retryMs.
 * Journal-provided names (from scan events) always win and need no network.
 */
class PoolNameResolver {
  constructor({ fetchImpl, baseUrl = POOL_API_BASE, retryMs = 3_600_000, timeoutMs = 8_000 } = {}) {
    this.names = new Map();
    this.pending = new Set();
    this.attempted = new Map();
    this.queue = Promise.resolve();
    this.lastStartAt = -Infinity;
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
    this.retryMs = retryMs;
    this.timeoutMs = timeoutMs;
  }

  prime(pools, journalNames = {}) {
    for (const [addr, name] of Object.entries(journalNames || {})) {
      if (addr && name && !this.names.has(addr)) this.names.set(addr, String(name).slice(0, 80));
    }
    const now = Date.now();
    for (const addr of pools || []) {
      if (!addr || this.names.has(addr) || this.pending.has(addr)) continue;
      const last = this.attempted.get(addr);
      if (last && now - last < this.retryMs) continue;
      this.attempted.set(addr, now);
      this.pending.add(addr);
      this.queue = this.queue.then(async () => {
        try {
          const wait = Math.max(0, this.lastStartAt + 300 - Date.now());
          if (wait > 0) await new Promise((r) => { const t = setTimeout(r, wait); if (t.unref) t.unref(); });
          this.lastStartAt = Date.now();
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          if (timer.unref) timer.unref();
          try {
            const res = await this.fetchImpl(`${this.baseUrl}/pools/${addr}`, {
              headers: { accept: "application/json" },
              signal: controller.signal,
            });
            if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
            const json = await res.json();
            let name = typeof json?.name === "string" ? json.name.trim() : "";
            if (!name) {
              const sx = json?.token_x?.symbol, sy = json?.token_y?.symbol;
              if (sx && sy) name = `${sx}-${sy}`;
            }
            if (name) this.names.set(addr, name.slice(0, 80));
          } finally {
            clearTimeout(timer);
          }
        } catch {
          // Offline/API error: keep showing the address; retry after retryMs.
        } finally {
          this.pending.delete(addr);
        }
      });
    }
  }

  whenIdle() {
    return this.queue;
  }

  snapshotNames() {
    return Object.fromEntries(this.names);
  }
}

class DashboardStore {
  constructor(branches = defaultBranches(), resolverOpts = {}) {
    this.trackers = branches.map((b) => new BranchTracker(b));
    this.resolver = new PoolNameResolver(resolverOpts);
    this.pollAll();
  }

  pollAll() {
    let changed = false;
    for (const t of this.trackers) if (t.poll()) changed = true;
    return changed;
  }

  snapshot(nowMs = Date.now()) {
    this.pollAll();
    const today = todayWib(nowMs);
    // Prime pool names for pools visible in the UI (open/orphan/recent
    // closed/feed); journal names seed the resolver without network.
    const journalNames = {};
    const visiblePools = new Set();
    for (const t of this.trackers) {
      Object.assign(journalNames, Object.fromEntries(t.state.poolNames));
      for (const pool of t.state.open.keys()) visiblePools.add(pool);
      for (const s of t.state.closed.slice(-30)) if (s.pool) visiblePools.add(s.pool);
      for (const e of t.state.feed.slice(-200)) if (e.pool) visiblePools.add(e.pool);
    }
    this.resolver.prime([...visiblePools], journalNames);
    const baseline = readBaseline();
    return {
      generatedAt: new Date(nowMs).toISOString(),
      todayWib: today,
      baseline,
      branches: this.trackers.map((t) => branchSnapshot(t.state, today, nowMs, baseline)),
      poolNames: this.resolver.snapshotNames(),
    };
  }
}

function createServer(store) {
  return http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (status, body, type) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method !== "GET") {
      send(405, JSON.stringify({ error: "dashboard read-only: GET saja" }), "application/json; charset=utf-8");
      return;
    }
    if (url.pathname === "/api/state") {
      send(200, JSON.stringify(store.snapshot()), "application/json; charset=utf-8");
    } else if (url.pathname === "/healthz") {
      send(200, JSON.stringify({ ok: true }), "application/json; charset=utf-8");
    } else if (url.pathname === "/" || url.pathname === "/index.html") {
      send(200, PAGE_HTML, "text/html; charset=utf-8");
    } else {
      send(404, JSON.stringify({ error: "not found" }), "application/json; charset=utf-8");
    }
  });
}

const PAGE_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard Bot DLMM - read-only</title>
<style>
  :root{
    --bg:#0b0f14; --surface:#11171f; --surface2:#161e28; --elev:#1c2531;
    --border:#26313e; --border2:#334154;
    --text:#e6edf3; --text2:#a9bacb; --text3:#8aa0b5;
    --pos:#3fb950; --pos-text:#7ee2a0; --neg:#f85149; --neg-text:#ff9d97;
    --gold:#e3b341; --gold-text:#f2ce84;
    --blue:#4dabf7; --blue-text:#8fc6fb;
    --purple:#b197fc; --purple-text:#c9b8ff;
    --accent:#1f6feb;
  }
  *{box-sizing:border-box}
  body{
    font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
    background:var(--bg); color:var(--text);
    margin:0; padding:20px 18px 28px;
    font-size:14px; line-height:1.45;
    font-variant-numeric:tabular-nums slashed-zero;
  }
  .shell{max-width:1180px;margin:0 auto}
  h1{font-size:22px;font-weight:700;margin:0 0 4px;letter-spacing:-.01em}
  h2{font-size:15px;font-weight:650;margin:0}
  .subtitle{color:var(--text2);font-size:13.5px;margin:0;max-width:680px}
  .subtitle strong{color:var(--text);font-weight:600}
  .muted{color:var(--text2);font-size:12.5px}
  .small{font-size:12.5px}

  .topbar{
    display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;
    border-bottom:1px solid var(--border);padding-bottom:16px;margin-bottom:16px;
  }
  .conn{
    display:flex;align-items:center;gap:10px;background:var(--surface);border:1px solid var(--border);
    border-radius:999px;padding:8px 16px 8px 12px;font-size:13px;white-space:nowrap;
  }
  .connSub{display:block;color:var(--text3);font-size:11px;line-height:1.3}
  .dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--pos);flex:none;
    box-shadow:0 0 0 3px rgba(63,185,80,.18);animation:pulse 2.2s ease-in-out infinite}
  .dot.bad{background:var(--neg);box-shadow:0 0 0 3px rgba(248,81,73,.18);animation:none}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
  @media (prefers-reduced-motion:reduce){.dot{animation:none}}

  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;margin-bottom:10px}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:16px 18px;margin-bottom:14px}
  .cardHead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:10px}
  .branch{border-top:3px solid var(--acc,var(--border2))}
  .branchHead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
  .kpiLabel{color:var(--text3);font-size:11px;font-weight:600;letter-spacing:.07em;text-transform:uppercase}
  .big{font-size:28px;font-weight:700;line-height:1.15;margin:2px 0 2px}
  .bigSub{color:var(--text2);font-size:12.5px;margin-bottom:14px}
  .pos{color:var(--pos-text)} .neg{color:var(--neg-text)}
  .kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px}
  .kpi{background:var(--surface2);border-radius:10px;padding:9px 11px;min-width:0}
  .kLabel{display:block;color:var(--text3);font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;margin-bottom:2px}
  .kVal{display:block;font-size:14px;font-weight:600;white-space:nowrap}
  .wlBar{display:flex;height:8px;border-radius:999px;overflow:hidden;background:var(--surface2);margin-bottom:6px}
  .wlBar .w{background:var(--pos)} .wlBar .l{background:var(--neg)} .wlBar .f{background:#5b6b7d}
  .watch{margin-top:12px;background:var(--surface2);border-radius:10px;padding:10px 12px}
  .watchRow{display:flex;justify-content:space-between;gap:10px;font-size:12.5px;color:var(--text2);margin-bottom:7px}
  .watchRow strong{color:var(--text)}
  .barTrack{height:8px;border-radius:999px;background:var(--elev);overflow:hidden}
  .barFill{height:100%;background:var(--acc,var(--blue));border-radius:999px}
  .note{color:var(--text3);font-size:12.5px;margin:0 0 14px}

  .badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;
    border:1px solid transparent;white-space:nowrap}
  .b-blue{background:rgba(77,171,247,.16);color:var(--blue-text);border-color:rgba(77,171,247,.35)}
  .b-purple{background:rgba(177,151,252,.16);color:var(--purple-text);border-color:rgba(177,151,252,.35)}
  .b-red{background:rgba(248,81,73,.16);color:var(--neg-text);border-color:rgba(248,81,73,.35)}
  .b-green{background:rgba(63,185,80,.16);color:var(--pos-text);border-color:rgba(63,185,80,.35)}
  .b-gold{background:rgba(227,179,65,.16);color:var(--gold-text);border-color:rgba(227,179,65,.35)}
  .b-neutral{background:var(--surface2);color:var(--text2);border-color:var(--border2)}
  .pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
  .pillPos{background:rgba(63,185,80,.16);color:var(--pos-text)}
  .pillNeg{background:rgba(248,81,73,.16);color:var(--neg-text)}
  .pillFlat{background:var(--surface2);color:var(--text2)}
  .count{background:var(--surface2);border:1px solid var(--border2);color:var(--text2);
    border-radius:999px;padding:1px 9px;font-size:12px;font-weight:600}

  .tableWrap{overflow-x:auto;border:1px solid var(--border);border-radius:10px}
  table{width:100%;border-collapse:collapse;font-size:13.5px;min-width:640px;background:var(--surface)}
  th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--border);vertical-align:top}
  thead th{background:var(--surface2);color:var(--text2);font-weight:600;font-size:11px;
    letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}
  tbody tr:nth-child(even){background:rgba(255,255,255,.018)}
  tbody tr:hover{background:rgba(77,171,247,.06)}
  tbody tr:last-child td{border-bottom:none}
  td.num,th.num{text-align:right}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
  .timeMain{font-weight:600;white-space:nowrap}
  .timeSub{color:var(--text3);font-size:11.5px;white-space:nowrap}
  .reasonCell{color:var(--text2);min-width:180px}
  .warnTag{color:var(--gold-text);font-size:12px;font-weight:600;white-space:nowrap}
  a.poolLink{color:var(--blue-text);font-weight:650;text-decoration:none;white-space:nowrap}
  a.poolLink:hover{text-decoration:underline}
  a.poolLink:focus-visible{outline:2px solid var(--blue);outline-offset:2px;border-radius:4px}
  .empty{border:1px dashed var(--border2);border-radius:10px;padding:20px 16px;text-align:center;
    color:var(--text2);background:rgba(255,255,255,.015)}

  .toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  button.chip{background:var(--surface2);color:var(--text2);border:1px solid var(--border2);border-radius:999px;
    padding:6px 13px;cursor:pointer;font-size:13px;font-family:inherit}
  button.chip:hover{color:var(--text);border-color:var(--text3)}
  button.chip.on{background:var(--accent);border-color:#388bfd;color:#fff;font-weight:600}
  .chipCount{background:rgba(255,255,255,.12);border-radius:999px;padding:0 7px;font-size:11px;margin-left:5px}
  .search{display:flex;align-items:center;gap:8px;color:var(--text2);font-size:13px}
  input{background:var(--surface2);color:var(--text);border:1px solid var(--border2);border-radius:10px;
    padding:8px 12px;font-size:13.5px;font-family:inherit;width:min(320px,72vw)}
  input::placeholder{color:var(--text3)}
  button.chip:focus-visible,input:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
  .foot{color:var(--text3);font-size:12px;margin-top:4px;line-height:1.6}

  svg text{font-family:inherit}
  .svgTick{fill:var(--text3);font-size:11px}
  .svgEnd{font-size:12.5px;font-weight:700}

  @media (max-width:640px){
    body{padding:14px 10px 22px}
    h1{font-size:19px}
    .big{font-size:23px}
    .card{padding:13px 13px}
    .kpis{grid-template-columns:repeat(2,1fr)}
    .conn{white-space:normal}
  }
</style></head>
<body>
<div class="shell">
  <header class="topbar">
    <div>
      <h1>Dashboard Bot DLMM</h1>
      <p class="subtitle">Pantau supervisor paper <strong>always</strong> vs <strong>nav_guard</strong>. Halaman ini hanya membaca log - tidak bisa mengontrol bot.</p>
    </div>
    <div class="conn" role="status" aria-live="polite">
      <span id="connDot" class="dot"></span>
      <span><span id="connTxt">menghubungkan…</span><span class="connSub">refresh 3 dtk · semua waktu WIB</span></span>
    </div>
  </header>

  <div id="branches" class="grid"></div>
  <p class="note">Target pantau sejak baseline 18 Des 2026 pukul 03:07 WIB: cabang navguard mencapai 40 sesi tutup sejak baseline dan terkumpul minimal 5 divergensi baru, tanpa lampu merah baru. Progress-nya tampil di kartu navguard.</p>

  <section class="card"><div class="cardHead"><h2>Kurva PnL kumulatif</h2><span class="muted">dari sesi tutup, semua waktu di journal · label di ujung garis = total tiap cabang</span></div><div id="chart"></div></section>

  <section class="card"><div class="cardHead"><h2>Posisi terbuka</h2><span id="openCount" class="count">…</span></div><div id="openWrap"></div></section>

  <section class="card"><div class="cardHead"><h2>Log kejadian</h2><span class="muted">terbaru di atas</span></div>
    <div class="toolbar">
      <div id="chips" class="chips" role="group" aria-label="Filter kejadian"></div>
      <label class="search"><span>Cari</span><input id="q" type="search" placeholder="Alamat pool / kata di keterangan…" autocomplete="off"></label>
    </div>
    <div id="feedWrap"></div>
  </section>

  <section class="card"><div class="cardHead"><h2>Sesi terakhir tutup</h2><span class="muted">terbaru di atas, gabungan kedua cabang</span></div><div id="closedWrap"></div></section>

  <footer class="foot">Dashboard read-only (GET saja) · sumber data: journal kedua supervisor · jangan port-forward ke internet · <span id="genAt"></span></footer>
</div>
<script>
var DATA=null, FILTER='all', QUERY='';
var FILTERS=[['all','Semua'],['stop','Berhenti'],['fast','Fast-stop'],['rent','Rent'],['swap','Exit/Swap'],['error','Error'],['start','Mulai']];
var TYPE_LABEL={
  bot_started:'Sesi mulai', stop_requested:'Sesi berhenti', session_end_shutdown:'Sesi berakhir',
  fast_stop:'Fast-stop', rent_refused:'Rent ditolak', paper_array_rent:'Rent array (paper)',
  rent_paid_unexpected:'Rent tak terduga', rent_gate_skip:'Gate rent: dilewati',
  exit_result:'Exit selesai', exit_final_nav:'NAV akhir exit', swap_result:'Swap selesai',
  unexpected_child_exit:'Child exit tak terduga', scan_failed:'Scan gagal',
  regime_check_failed:'Regime check gagal', run_tick_failed:'Tick gagal', supervisor_signal:'Sinyal supervisor'
};
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function t19(ts){return ts?String(ts).slice(11,19):'-';}
function d16(ts){return ts?String(ts).slice(5,16).replace('T',' '):'-';}
function sol(v){if(typeof v!=='number')return '-';return (v>=0?'+':'-')+Math.abs(v).toFixed(4)+' SOL';}
function solShort(v){if(typeof v!=='number')return '-';return (v>=0?'+':'-')+Math.abs(v).toFixed(4);}
function pct(v){if(typeof v!=='number')return '-';return (v>=0?'+':'-')+Math.abs(v).toFixed(2)+'%';}
function cls(v){return typeof v==='number'?(v>0?'pos':v<0?'neg':''):'';}
function shortPool(p){return p?String(p).slice(0,10)+'…':'-';}
var NAMES={};
function poolHref(a){return 'https://app.meteora.ag/dlmm/'+encodeURIComponent(a);}
function poolCell(a){
  if(!a)return '-';
  var name=NAMES[a]||'';
  var main=name||shortPool(a);
  var sub=name?'<div class="mono muted" style="font-size:11.5px" title="'+esc(a)+'">'+esc(shortPool(a))+'</div>':'';
  return '<a class="poolLink" href="'+esc(poolHref(a))+'" target="_blank" rel="noopener noreferrer" title="'+esc(a)+' - klik untuk buka pool ini di Meteora">'+esc(main)+'</a>'+sub;
}
function ageText(ts){
  if(!ts||isNaN(Date.parse(ts)))return '-';
  var m=Math.round((Date.now()-Date.parse(ts))/60000);
  if(m<1)return 'baru saja';
  if(m<60)return m+' mnt lalu';
  var h=Math.floor(m/60);
  if(h<24)return h+' jam lalu';
  return Math.floor(h/24)+' hari lalu';
}
function wibNow(){
  function pad(n){return String(n).padStart(2,'0');}
  // Intl 'id-ID' memakai titik sebagai pemisah jam (20.06.37); samakan
  // dengan format tampilan lain (titik dua) dengan merakit manual.
  try{
    var parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).formatToParts(new Date());
    var h={}; parts.forEach(function(p){h[p.type]=p.value;});
    if(h.hour==='24')h.hour='00';
    return pad(h.hour)+':'+pad(h.minute)+':'+pad(h.second);
  }catch(e){var d=new Date();return pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds());}
}
function fmtWib(ts){
  if(!ts||isNaN(Date.parse(ts)))return '-';
  try{return new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(ts));}
  catch(e){return d16(ts);}
}
function catOf(type){
  if(type==='stop_requested'||type==='session_end_shutdown')return 'stop';
  if(type==='fast_stop')return 'fast';
  if(type==='rent_refused'||type==='paper_array_rent'||type==='rent_paid_unexpected'||type==='rent_gate_skip')return 'rent';
  if(type==='exit_result'||type==='exit_final_nav'||type==='swap_result')return 'swap';
  if(type==='bot_started')return 'start';
  if(type==='scan_failed'||type==='regime_check_failed'||type==='run_tick_failed'||type==='unexpected_child_exit')return 'error';
  return 'other';
}
function badge(txt,cls2){return '<span class="badge '+(cls2||'b-neutral')+'">'+esc(txt)+'</span>';}
function branchCls(name){return name==='always'?'b-blue':'b-purple';}
function pnlPill(v){
  if(typeof v!=='number')return '';
  if(v>0)return '<span class="pill pillPos">▲ '+esc(sol(v))+'</span>';
  if(v<0)return '<span class="pill pillNeg">▼ '+esc(sol(v))+'</span>';
  return '<span class="pill pillFlat">● '+esc(sol(v))+'</span>';
}
function verdictBadge(v){
  if(!v)return '<span class="muted">-</span>';
  var c='b-neutral';
  if(v==='LANJUT')c='b-green';
  else if(v==='TUNGGU')c='b-gold';
  else if(String(v).indexOf('STOP')>=0||String(v).indexOf('HENTI')>=0)c='b-red';
  return badge(v,c);
}
function typeBadge(t){
  var c='b-neutral';
  if(t==='fast_stop'||t==='rent_paid_unexpected'||t==='unexpected_child_exit'||t==='scan_failed'||t==='regime_check_failed'||t==='run_tick_failed')c='b-red';
  else if(t==='swap_result'||t==='exit_final_nav'||t==='exit_result')c='b-green';
  else if(t.indexOf('rent')>=0)c='b-gold';
  else if(t==='bot_started')c='b-blue';
  var label=TYPE_LABEL[t]||t;
  return '<span title="'+esc(t)+'">'+badge(label,c)+'</span>';
}
function renderChips(){
  var counts={all:0};
  if(DATA){DATA.branches.forEach(function(b){b.events.forEach(function(e){var c=catOf(e.type);counts[c]=(counts[c]||0)+1;counts.all++;});});}
  document.getElementById('chips').innerHTML=FILTERS.map(function(f){
    var n=counts[f[0]]||0;
    return '<button class="chip'+(FILTER===f[0]?' on':'')+'" data-f="'+f[0]+'" aria-pressed="'+(FILTER===f[0])+'">'+esc(f[1])+(n?'<span class="chipCount">'+n+'</span>':'')+'</button>';
  }).join('');
  var btns=document.querySelectorAll('#chips button');
  for(var i=0;i<btns.length;i++){btns[i].onclick=function(){FILTER=this.getAttribute('data-f');render(DATA);};}
}
function winRate(st){var d=st.wins+st.losses;return d?Math.round(st.wins/d*100):null;}
function renderBranches(bs){
  document.getElementById('branches').innerHTML=bs.map(function(b){
    var bc=branchCls(b.name);
    var wr=winRate(b.statsAll);
    var tot=b.statsAll.wins+b.statsAll.losses+b.statsAll.flats;
    function seg(cls2,n){return tot?'<span class="'+cls2+'" style="width:'+(n/tot*100).toFixed(1)+'%"></span>':'';}
    var watch='';
    if(b.name==='nav_guard'){
      var base=(DATA&&DATA.baseline)||{};
      var WATCH_TARGET=base.targetSessions||40;
      var sinceClosed=b.statsSinceBaseline?b.statsSinceBaseline.closed:b.statsAll.closed;
      var done=Math.min(sinceClosed,WATCH_TARGET);
      watch='<div class="watch"><div class="watchRow"><span>Progress pantau sejak baseline: sesi tutup navguard</span><span><strong>'+sinceClosed+'</strong> / '+WATCH_TARGET+'</span></div>'
        +'<div class="barTrack"><div class="barFill" style="width:'+(done/WATCH_TARGET*100).toFixed(1)+'%"></div></div></div>';
    }
    return '<div class="card branch" style="--acc:'+esc(b.color)+'">'
      +'<div class="branchHead">'+badge(esc(b.name),bc)
      +'<span class="muted">event terakhir '+esc(ageText(b.lastTs))+' · scan terakhir '+esc(t19(b.lastScanTs))+' WIB</span></div>'
      +'<div class="kpiLabel">PnL hari ini (WIB)</div>'
      +'<div class="big '+cls(b.statsToday.totalPnlSol)+'">'+esc(sol(b.statsToday.totalPnlSol))+'</div>'
      +'<div class="bigSub">dari '+b.statsToday.closed+' sesi tutup hari ini</div>'
      +'<div class="kpis">'
      +'<div class="kpi"><span class="kLabel">Total semua waktu</span><span class="kVal '+cls(b.statsAll.totalPnlSol)+'">'+esc(sol(b.statsAll.totalPnlSol))+'</span></div>'
      +'<div class="kpi"><span class="kLabel">Sesi tutup</span><span class="kVal">'+b.statsAll.closed+' <span class="muted">('+b.statsToday.closed+' hari ini)</span></span></div>'
      +'<div class="kpi"><span class="kLabel">Menang</span><span class="kVal">'+(wr===null?'-':wr+'%')+' <span class="muted">W'+b.statsAll.wins+'/L'+b.statsAll.losses+'/F'+b.statsAll.flats+'</span></span></div>'
      +'<div class="kpi"><span class="kLabel">Posisi terbuka</span><span class="kVal">'+b.openSessions.length+'</span></div>'
      +'<div class="kpi"><span class="kLabel">Fast-stop</span><span class="kVal">'+b.fastStopCount+'</span></div>'
      +'<div class="kpi"><span class="kLabel">Rent-refused</span><span class="kVal">'+b.rentRefusedCount+'</span></div>'
      +'</div>'
      +'<div class="wlBar" title="Proporsi menang / kalah / flat">'+seg('w',b.statsAll.wins)+seg('l',b.statsAll.losses)+seg('f',b.statsAll.flats)+'</div>'
      +'<div class="muted small">Hijau = menang · Merah = kalah · Abu = flat (transaksi 0)</div>'
      +watch+'</div>';
  }).join('');
}
function buildChart(bs){
  var W=760,H=220,PADL=54,PADR=92,PADT=16,PADB=32,pts=[],min=0,max=0;
  bs.forEach(function(b){b.curve.forEach(function(p){pts.push(p);if(p.cumPnlSol<min)min=p.cumPnlSol;if(p.cumPnlSol>max)max=p.cumPnlSol;});});
  if(!pts.length)return '<div class="empty">Belum ada sesi tutup, jadi kurva belum bisa digambar.</div>';
  var span=(max-min)||1;
  min-=span*0.08; max+=span*0.08; if(max===min)max=min+1;
  var t0=Math.min.apply(null,bs.reduce(function(acc,b){return acc.concat(b.curve.map(function(p){return Date.parse(p.ts);}));},[]));
  var t1=Math.max.apply(null,bs.reduce(function(acc,b){return acc.concat(b.curve.map(function(p){return Date.parse(p.ts);}));},[]));
  if(t1===t0)t1=t0+3600000;
  function X(ts){return PADL+(Date.parse(ts)-t0)/(t1-t0)*(W-PADL-PADR);}
  function Y(v){return PADT+(max-v)/(max-min)*(H-PADT-PADB);}
  var grid='',labels='';
  for(var i=0;i<=4;i++){
    var v=min+(max-min)*i/4, y=Y(v);
    grid+='<line x1="'+PADL+'" y1="'+y.toFixed(1)+'" x2="'+(W-PADR)+'" y2="'+y.toFixed(1)+'" stroke="#26313e" stroke-width="1"/>';
    labels+='<text class="svgTick" x="'+(PADL-8)+'" y="'+(y+4)+'" text-anchor="end">'+v.toFixed(2)+'</text>';
  }
  var zero='<line x1="'+PADL+'" y1="'+Y(0).toFixed(1)+'" x2="'+(W-PADR)+'" y2="'+Y(0).toFixed(1)+'" stroke="#4a5a6e" stroke-width="1" stroke-dasharray="5 4"/>';
  var xlabels='<text class="svgTick" x="'+PADL+'" y="'+(H-10)+'">'+esc(fmtWib(new Date(t0).toISOString()))+'</text>'
    +'<text class="svgTick" x="'+(W-PADR)+'" y="'+(H-10)+'" text-anchor="end">'+esc(fmtWib(new Date(t1).toISOString()))+'</text>';
  var lines='',legend='',aria=[];
  bs.forEach(function(b){
    if(!b.curve.length)return;
    var pp=b.curve.map(function(p){return X(p.ts).toFixed(1)+','+Y(p.cumPnlSol).toFixed(1);}).join(' ');
    var last=b.curve[b.curve.length-1];
    var ex=X(last.ts), ey=Y(last.cumPnlSol);
    lines+='<polyline fill="none" stroke="'+b.color+'" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="'+pp+'"/>'
      +'<circle cx="'+ex.toFixed(1)+'" cy="'+ey.toFixed(1)+'" r="4" fill="#11171f" stroke="'+b.color+'" stroke-width="2.5"/>'
      +'<text class="svgEnd" x="'+(ex+9).toFixed(1)+'" y="'+(ey+4).toFixed(1)+'" fill="'+b.color+'">'+esc(solShort(last.cumPnlSol))+'</text>';
    legend+='<span style="color:'+b.color+';font-weight:700">■</span> '+esc(b.name)+' <span class="'+cls(last.cumPnlSol)+'">'+esc(sol(last.cumPnlSol))+'</span> &nbsp; ';
    aria.push(b.name+' '+sol(last.cumPnlSol));
  });
  return '<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img" aria-label="Kurva PnL kumulatif. '+esc(aria.join(', '))+'">'
    +'<title>Kurva PnL kumulatif (SOL) - '+esc(aria.join(', '))+'</title>'
    +grid+zero+labels+xlabels+lines+'</svg>'
    +'<div class="small" style="margin-top:4px">'+legend+'<span class="muted">Sumbu kiri dalam SOL · garis putus-putus = nol</span></div>';
}
function renderOpen(bs){
  // orphanSessions dari server sengaja TIDAK ditampilkan (keputusan user):
  // sesi lintas supervisor_signal tidak masuk tabel ini, tapi tetap
  // dipisah di server supaya hitungan posisi aktif tidak terdistorsi.
  var rows=[];
  bs.forEach(function(b){b.openSessions.forEach(function(s){
    var stale=(typeof s.runtimeMin==='number'&&s.runtimeMin>=1440)
      ?' <span class="warnTag" title="Sudah lebih dari 24 jam - cek apakah ini masih benar-benar berjalan.">⚠ &gt;24 jam</span>':'';
    rows.push('<tr><td>'+badge(esc(b.name),branchCls(b.name))+'</td>'
      +'<td>'+poolCell(s.pool)+'</td>'
      +'<td>'+esc(fmtWib(s.startTs))+stale+'</td>'
      +'<td class="num">'+esc(s.runtimeMin==null?'-':s.runtimeMin+' mnt')+'</td>'
      +'<td class="num '+cls(s.pnlPct)+'">'+esc(pct(s.pnlPct))+'</td>'
      +'<td class="num">'+esc(s.lastNavSol==null?'-':Number(s.lastNavSol).toFixed(4))+'</td>'
      +'<td>'+verdictBadge(s.lastVerdict)+'</td>'
      +'<td class="reasonCell">'+esc((s.lastReasons||[]).join('; '))+'</td></tr>');
  });});
  document.getElementById('openCount').textContent=rows.length+' posisi aktif';
  document.getElementById('openWrap').innerHTML=rows.length
    ? '<div class="tableWrap"><table><thead><tr><th>Cabang</th><th>Token / Pool*</th><th>Mulai (WIB)</th><th class="num">Sudah jalan</th><th class="num">PnL*</th><th class="num">NAV terakhir</th><th>Verdict</th><th>Alasan regime terakhir</th></tr></thead><tbody>'+rows.join('')+'</tbody></table></div><div class="muted small" style="margin-top:6px">* Klik nama token / alamat pool untuk membuka halaman pool di Meteora. PnL = estimasi dari regime_check terakhir.</div>'
    : '<div class="empty">Tidak ada posisi terbuka - supervisor sedang menunggu kandidat yang lolos saringan.</div>';
}
function renderFeed(bs){
  var evs=[];
  bs.forEach(function(b){b.events.forEach(function(e){evs.push(e);});});
  evs.sort(function(a,b){return String(b.ts).localeCompare(String(a.ts));});
  if(FILTER!=='all')evs=evs.filter(function(e){return catOf(e.type)===FILTER;});
  if(QUERY){var q=QUERY.toLowerCase();evs=evs.filter(function(e){return ((e.pool||'')+' '+(e.reason||'')+' '+(e.error||'')+' '+e.type+' '+(TYPE_LABEL[e.type]||'')).toLowerCase().indexOf(q)>=0;});}
  evs=evs.slice(0,80);
  document.getElementById('feedWrap').innerHTML=evs.length
    ? '<div class="tableWrap"><table><thead><tr><th>Waktu (WIB)</th><th>Cabang</th><th>Kejadian</th><th>Token / Pool</th><th>Keterangan</th></tr></thead><tbody>'
      +evs.map(function(e){
        var msg=e.reason||e.error||e.verdict||'';
        var extra='';
        if(typeof e.pnlSol==='number')extra=' '+pnlPill(e.pnlSol);
        else if(e.code!==null&&e.code!==undefined)extra=' <span class="muted">(code '+esc(e.code)+')</span>';
        return '<tr><td><div class="timeMain">'+esc(t19(e.ts))+'</div><div class="timeSub">'+esc(fmtWib(e.ts))+'</div></td>'
          +'<td>'+badge(esc(e.branch),branchCls(e.branch))+'</td>'
          +'<td>'+typeBadge(e.type)+'</td>'
          +'<td>'+poolCell(e.pool)+'</td>'
          +'<td class="reasonCell">'+esc(msg)+extra+'</td></tr>';
      }).join('')+'</tbody></table></div>'
    : '<div class="empty">Tidak ada kejadian yang cocok dengan filter/pencarian ini.</div>';
}
function renderClosed(bs){
  var all=[];
  bs.forEach(function(b){b.recentClosed.forEach(function(s){all.push({b:b,s:s});});});
  all.sort(function(x,y){return String(y.s.endTs).localeCompare(String(x.s.endTs));});
  all=all.slice(0,30);
  document.getElementById('closedWrap').innerHTML=all.length
    ? '<div class="tableWrap"><table><thead><tr><th>Cabang</th><th>Tutup (WIB)</th><th>Token / Pool</th><th class="num">Durasi</th><th class="num">Hasil</th><th>Alasan tutup</th></tr></thead><tbody>'
      +all.map(function(r){
        var s=r.s,b=r.b;
        return '<tr><td>'+badge(esc(b.name),branchCls(b.name))+'</td>'
          +'<td><div class="timeMain">'+esc(t19(s.endTs))+'</div><div class="timeSub">'+esc(fmtWib(s.endTs))+'</div></td>'
          +'<td>'+poolCell(s.pool)+'</td>'
          +'<td class="num">'+esc(s.runtimeMin==null?'-':s.runtimeMin+' mnt')+'</td>'
          +'<td class="num"><span class="'+cls(s.pnlSol)+'">'+esc(sol(s.pnlSol))+'</span> <span class="muted">('+esc(pct(s.pnlPct))+')</span></td>'
          +'<td class="reasonCell">'+esc(s.reason)+'</td></tr>';
      }).join('')+'</tbody></table></div>'
    : '<div class="empty">Belum ada sesi tutup.</div>';
}
function render(data){
  DATA=data; if(!data)return;
  NAMES={};
  (data.branches||[]).forEach(function(b){if(b.poolNames)Object.assign(NAMES,b.poolNames);});
  if(data.poolNames)Object.assign(NAMES,data.poolNames);
  renderChips(); renderBranches(data.branches);
  document.getElementById('chart').innerHTML=buildChart(data.branches);
  renderOpen(data.branches); renderFeed(data.branches); renderClosed(data.branches);
  var g=document.getElementById('genAt');
  if(g)g.textContent=data.generatedAt?('snapshot terakhir '+fmtWib(data.generatedAt)+' WIB'):'';
  document.getElementById('connDot').className='dot';
  document.getElementById('connTxt').textContent='terhubung · '+wibNow()+' WIB';
}
function fetchState(){
  fetch('/api/state').then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
    .then(render)
    .catch(function(e){
      document.getElementById('connDot').className='dot bad';
      document.getElementById('connTxt').textContent='koneksi putus: '+e.message;
    });
}
document.getElementById('q').addEventListener('input',function(){QUERY=this.value.trim();if(DATA)renderFeed(DATA.branches);});
fetchState(); setInterval(fetchState,3000);
</script>
</body></html>`;

function parseHost(argv) {
  for (const a of argv.slice(2)) {
    if (a.startsWith("--host=")) {
      const h = a.slice("--host=".length).trim();
      if (h) return h;
    }
  }
  const env = String(process.env.DASHBOARD_HOST || "").trim();
  return env || "0.0.0.0";
}

function lanUrls(port) {
  const urls = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === "IPv4" && !iface.internal) urls.push(`http://${iface.address}:${port}`);
    }
  }
  return urls;
}

function parsePort(argv) {
  for (const a of argv.slice(2)) {
    if (a.startsWith("--port=")) {
      const p = Number(a.slice("--port=".length));
      if (Number.isInteger(p) && p > 0 && p < 65536) return p;
    }
  }
  const env = Number(process.env.DASHBOARD_PORT);
  return Number.isInteger(env) && env > 0 && env < 65536 ? env : 4310;
}

async function main() {
  const port = parsePort(process.argv);
  const host = parseHost(process.argv);
  const exitWhenIdle = process.argv.includes("--exit-when-idle");
  const store = new DashboardStore();
  const server = createServer(store);
  const timer = setInterval(() => store.pollAll(), 1_000);
  timer.unref();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const lan = lanUrls(port);
  console.log(
    `dashboard (read-only) listening ${host}:${port}` +
      (lan.length ? ` - buka dari PC lain (LAN): ${lan.join(" , ")}` : "") +
      ` - journal: ${store.trackers.map((t) => t.journalFile).join(" , ")}`
  );
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    clearInterval(idleTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Lifecycle coupling (--exit-when-idle, used when the supervisor spawns
  // this process): once at least one supervisor has been seen alive, exit
  // on our own after every supervisor lock is gone for ~6 seconds. With two
  // supervisor instances this means the dashboard lives exactly as long as
  // at least one of them - start/stop follow the bots.
  let idleTimer = null;
  if (exitWhenIdle) {
    let sawSupervisor = supervisorAlive();
    let idleChecks = 0;
    idleTimer = setInterval(() => {
      if (supervisorAlive()) {
        sawSupervisor = true;
        idleChecks = 0;
        return;
      }
      if (!sawSupervisor) return;
      idleChecks++;
      if (idleChecks >= 3) {
        console.log("dashboard: semua supervisor berhenti - ikut berhenti");
        shutdown();
      }
    }, 2_000);
    idleTimer.unref();
  }
}

if (require.main === module) {
  main().catch((e) => {
    if (e && e.code === "EADDRINUSE") {
      // A dashboard is already serving (e.g. spawned by the other
      // supervisor instance) - exiting quietly is the correct outcome.
      console.log("dashboard: port sudah dipakai instance lain - keluar dengan tenang");
      process.exit(0);
    }
    console.error("dashboard gagal start:", e.message || e);
    process.exit(1);
  });
}

module.exports = {
  PoolNameResolver,
  DashboardStore,
  BranchTracker,
  createServer,
  defaultBranches,
  defaultLockFiles,
  readBaseline,
  supervisorAlive,
  applyEvent,
  emptyBranchState,
  parseHost,
  parsePort,
  lanUrls,
};

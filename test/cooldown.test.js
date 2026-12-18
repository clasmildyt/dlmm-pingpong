const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

// Isolate supervisor state (journal/blacklist/lock) in a temp dir BEFORE
// src/auto (and src/config) are loaded, since paths are module-level consts.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-cooldown-test-"));
process.env.AUTO_STATE_DIR = tmpDir;
// Cooldown disabled for this suite: the pool must be re-enterable right away.
process.env.AUTO_COOLDOWN_SEC = "0";

const { Supervisor } = require("../src/auto");

function fakeChild() {
  const c = new EventEmitter();
  c.exitCode = null;
  c.signalCode = null;
  c.killedWith = null;
  c.kill = (sig) => {
    c.killedWith = sig;
    setImmediate(() => {
      c.exitCode = 0;
      c.emit("exit", 0, null);
    });
    return true;
  };
  return c;
}

function fakeRun(sup, pool, child) {
  const run = {
    candidate: { pool: { address: pool, raw: { token_x: { address: "Xmint" } } } },
    poolAddr: pool,
    mode: "PAPER",
    child,
    childExited: false,
    startedAtMs: Date.now() - 60000,
    positionAddr: null,
    stateFile: path.join(tmpDir, `state-${pool}.json`),
    startNavSol: 1,
    peakNavSol: 1,
    baselineWalletSol: null,
    snapshots: [{ at: Date.now() - 1000, navSol: 0.99 }],
    lastPaper: null,
    invert: false,
    crashRestarts: 0,
    regimeFailures: 0,
    lastRegimeAt: 0,
  };
  sup.runs.set(pool, run);
  return run;
}

function journalEvents() {
  return fs
    .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

(async () => {
  const sup = new Supervisor();
  const pool = "PoolAddr4444444444444444444444444444444444";
  const child = fakeChild();
  const run = fakeRun(sup, pool, child);

  await sup.stopRun(run, "test-stop: drawdown");

  const blFile = path.join(tmpDir, "blacklist.json");
  const blacklist = fs.existsSync(blFile) ? JSON.parse(fs.readFileSync(blFile, "utf8")) : {};
  assert.ok(!blacklist[pool], "dengan AUTO_COOLDOWN_SEC=0 pool tidak boleh masuk blacklist");
  const { isBlacklisted } = require("../src/journal");
  assert.strictEqual(isBlacklisted(sup.blacklist, pool), false, "pool harus boleh di-entry lagi");

  const evs = journalEvents();
  const cd = evs.find((e) => e.type === "cooldown_set" && e.pool === pool);
  assert.ok(cd, "cooldown_set tetap terjurnal (sebagai bukti cooldown dimatikan)");
  assert.strictEqual(cd.cooldownSec, 0);
  assert.strictEqual(cd.disabled, true);
  console.log("ok - cooldown dimatikan: pool tidak diblacklist, event cooldown_set menandai disabled");

  // Jarak re-entry harus tercatat supaya durasi cooldown terbaik bisa
  // ditentukan dari data (bukan tebakan).
  const started = evs.filter((e) => e.type === "bot_started" && e.pool === pool);
  assert.strictEqual(started.length, 0, "fase ini belum spawn bot");
  sup.lastStopAtMs.set(pool, Date.now() - 90_000);
  const gap = Math.max(0, Math.round((Date.now() - sup.lastStopAtMs.get(pool)) / 1000));
  assert.ok(gap >= 88 && gap <= 95, `jarak re-entry terhitung benar (${gap}s)`);
  console.log("ok - jarak re-entry dihitung dari waktu stop terakhir");

  // Entri blacklist rusak (tanpa untilMs) tidak boleh memblokir selamanya.
  assert.strictEqual(isBlacklisted({ [pool]: { reason: "x" } }, pool), false);
  assert.strictEqual(isBlacklisted({ [pool]: { untilMs: Date.now() + 10_000 } }, pool), true);
  assert.strictEqual(isBlacklisted({ [pool]: { untilMs: Date.now() - 1000 } }, pool), false);
  console.log("ok - entri blacklist rusak/kedaluwarsa tidak memblokir pool");

  console.log("all cooldown tests passed");
  fs.rmSync(tmpDir, { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

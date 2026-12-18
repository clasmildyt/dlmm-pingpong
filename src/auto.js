/**
 * Auto supervisor: scan pools -> gate -> run the existing ping-pong bot ->
 * monitor regime + profitability -> stop/exit -> cooldown -> next pool.
 *
 * Safety model (deliberate):
 *  - PAPER by default. The supervisor spawns src/bot.js as a child process
 *    with explicit env per pool; live mode (DRY_RUN=0 child) requires
 *    AUTO_LIVE=1 AND AUTO_CONFIRM_LIVE=1. There is no path from a plain
 *    `npm run auto` to a signed transaction.
 *  - PAPER mode is a parallel data-collection rig: every pool that passes
 *    the gate gets its own paper bot child (up to AUTO_MAX_PAPER_POSITIONS),
 *    each monitored and stopped independently, so entry/switch policy for
 *    live can be learned from comparative outcomes. LIVE mode remains
 *    hard-capped at exactly one running position and does not scan while it
 *    runs, so a better-looking pool can never preempt a live position.
 *  - Stopping a live child removes liquidity via src/exit.js. The supervisor
 *    itself never signs; only the exit child (with --yes) and the bot child
 *    (live mode) hold the keypair for signing.
 *  - SIGINT to the supervisor forwards to the bot child and leaves any live
 *    position OPEN (resting) unless a stop was already in progress. That is
 *    intentional: killing the supervisor must not strand a half-exited
 *    position. The journal says so loudly.
 *
 * Usage:
 *   npm run scan                 one discovery+gate pass, prints candidates
 *   npm run auto                 paper supervisor (safe)
 *   AUTO_LIVE=1 AUTO_CONFIRM_LIVE=1 DRY_RUN=0 npm run auto   (live trading)
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const BN = require("bn.js");
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");

const cfg = require("./config");
const { DatapiClient } = require("./datapi");
const { scanCandidates, SOL_MINT, nextStartStreak, binArrayIndex, evaluateNonRefundableGate } = require("./scanner");
const { evaluateRegime, normalizeBars, normalizeVolumeBars } = require("./regime");
const {
  computeNav,
  evaluateProfitStop,
  evaluateRegimeStop,
  nextSlowTrendStreak,
  evaluateSlowTrendExit,
  applyPaperArrayRent,
  POSITION_RENT_SOL,
} = require("./pnl");
const { FAST_STOP_EXIT_CODE, RENT_REFUSE_EXIT_CODE } = require("./exitcodes");
const { appendEvent, loadBlacklist, isBlacklisted, blacklistPool, readJson, writeJsonAtomic } = require("./journal");
const { loadKeypair } = require("./wallet");

const ROOT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () =>
  new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }); // WIB clock
const log = (...a) => console.log(`[${ts()}][auto]`, ...a);

function envNum(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
}

function regimeCfgFromEnv() {
  return {
    startVol15: envNum("TIMING_START_VOL15", 200),
    startVolMult: envNum("TIMING_START_VOL_MULT", 1.2),
    startRangeBins: envNum("TIMING_START_RANGE_BINS", 3),
    stopVol15: envNum("TIMING_STOP_VOL15", 60),
    stopRangeBins: envNum("TIMING_STOP_RANGE_BINS", 1.5),
    stopIdleMin: envNum("TIMING_STOP_IDLE_MIN", 20),
    stopTrendPct: envNum("TIMING_STOP_TREND_PCT", 10),
    stopTrendBins: envNum("TIMING_STOP_TREND_BINS", 6),
  };
}

const LIVE = Boolean(cfg.autoLive && cfg.autoConfirmLive && process.env.DRY_RUN === "0");

// Paper learning uses loosened discovery thresholds (wider funnel) and treats
// the close-only backtest as ranking information, not a hard gate. LIVE uses
// the strict thresholds and keeps the backtest as a hard gate.
const scannerCfg = {
  minTvlUsd: LIVE ? cfg.autoMinTvlUsd : Math.min(cfg.autoMinTvlUsd, cfg.autoPaperMinTvlUsd),
  minVol30Usd: LIVE ? cfg.autoMinVol30Usd : Math.min(cfg.autoMinVol30Usd, cfg.autoPaperMinVol30Usd),
  minFeeTvl30Pct: LIVE ? cfg.autoMinFeeTvl30Pct : Math.min(cfg.autoMinFeeTvl30Pct, cfg.autoPaperMinFeeTvl30Pct),
  minBinStep: cfg.autoMinBinStep,
  maxBinStep: cfg.autoMaxBinStep,
  minBaseFeePct: cfg.autoMinBaseFeePct,
  minFeeBinRatio: cfg.autoMinFeeBinRatio,
  minHolders: cfg.autoMinHolders,
  minAgeMin: cfg.autoMinAgeMin,
  minBacktestPnlPct: cfg.autoMinBacktestPnlPct,
  minBacktestFills: cfg.autoMinBacktestFills,
  maxTrendEfficiency: cfg.autoMaxTrendEfficiency,
  // Sharp-drop entry gate - same rule for paper and live (the evidence is
  // market structure, not a paper-only artifact).
  maxEntryDropPct: cfg.autoMaxEntryDropPct,
  deepCheckLimit: cfg.autoDeepCheckLimit,
  rpcUrl: cfg.rpcUrl,
  backtestAsGate: LIVE,
  regime: regimeCfgFromEnv(),
};

const stateDir = path.resolve(ROOT, cfg.autoStateDir);
const journalFile = path.join(stateDir, "journal.jsonl");
const blacklistFile = path.join(stateDir, "blacklist.json");
const lockFile = path.join(stateDir, "supervisor.lock");

function journal(event) {
  try {
    appendEvent(journalFile, event);
  } catch (e) {
    log(`journal gagal: ${e.message || e}`);
  }
}

function acquireLock() {
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = readJson(lockFile, null);
  if (existing && existing.pid) {
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch {}
    if (alive && existing.pid !== process.pid) {
      // A live pid is only a real lock holder if it actually looks like a
      // supervisor; pids get recycled after a crash/SIGKILL that skipped
      // the release path, which would otherwise block startup forever.
      let looksLikeSupervisor = true;
      try {
        looksLikeSupervisor = fs.readFileSync(`/proc/${existing.pid}/cmdline`, "utf8").includes("src/auto.js");
      } catch {}
      if (looksLikeSupervisor) {
        throw new Error(`supervisor lain jalan (pid ${existing.pid}, lock ${lockFile})`);
      }
      log(`lock basi diabaikan: pid ${existing.pid} hidup tapi bukan supervisor`);
    }
  }
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2));
}

function releaseLock() {
  try {
    const cur = readJson(lockFile, null);
    if (cur && cur.pid === process.pid) fs.unlinkSync(lockFile);
  } catch {}
}

// Some public RPCs cap getMultipleAccountsInfo at 10 accounts per call,
// while DLMM refetchStates requests 11+. Chunk transparently (same approach
// as src/bot.js patchConnection) so supervisor reads work on those endpoints.
function patchChunkedGetMultiple(conn, chunkSize) {
  const orig = conn.getMultipleAccountsInfo.bind(conn);
  conn.getMultipleAccountsInfo = async (pubkeys, commitment) => {
    const out = [];
    for (let i = 0; i < pubkeys.length; i += chunkSize) {
      out.push(...(await orig(pubkeys.slice(i, i + chunkSize), commitment)));
    }
    return out;
  };
}

function binPriceUi(dlmm, binId) {
  const rawPrice = DLMM.getPriceOfBinByBinId(binId, dlmm.lbPair.binStep).toNumber();
  const decX = dlmm.tokenX.mint.decimals;
  const decY = dlmm.tokenY.mint.decimals;
  return rawPrice * Math.pow(10, decX - decY);
}

async function readIdleUi(conn, mint, ownerPubkey, tokenProgram) {
  try {
    const ata = getAssociatedTokenAddressSync(mint, ownerPubkey, false, tokenProgram);
    const bal = await conn.getTokenAccountBalance(ata);
    return Number(bal.value.uiAmountString || 0);
  } catch {
    return 0;
  }
}

class Supervisor {
  constructor() {
    this.client = new DatapiClient({ minIntervalMs: cfg.autoDatapiMinIntervalMs });
    this.readConn = new Connection(cfg.rpcUrl, "confirmed");
    patchChunkedGetMultiple(this.readConn, 10);
    this.txConn = cfg.txRpcUrl && cfg.txRpcUrl !== cfg.rpcUrl ? new Connection(cfg.txRpcUrl, "confirmed") : this.readConn;
    if (this.txConn !== this.readConn) patchChunkedGetMultiple(this.txConn, 100);
    try {
      this.owner = LIVE || process.env.WALLET ? loadKeypair(process.env.WALLET || "") : null;
    } catch (e) {
      if (LIVE) throw e;
      log(`WALLET tidak ter-load (${e.message}); mode paper tetap jalan tanpa wallet`);
      this.owner = null;
    }
    this.blacklist = loadBlacklist(blacklistFile);
    // Cooldown disabled (AUTO_COOLDOWN_SEC=0): stale cooldown entries would
    // still block pools, so they are dropped on startup. Every re-entry gap is
    // journalled (bot_started.reentryGapSec) so the best cooldown length can
    // be derived from collected data instead of guessed.
    if (cfg.autoCooldownSec <= 0 && Object.keys(this.blacklist).length) {
      this.blacklist = {};
      writeJsonAtomic(blacklistFile, this.blacklist);
      log("cooldown dimatikan (AUTO_COOLDOWN_SEC=0) - blacklist cooldown lama dikosongkan");
    }
    // poolAddr -> run { candidate, mode, child, childExited, startedAtMs,
    //   positionAddr, stateFile, startNavSol, peakNavSol, snapshots:[],
    //   lastPaper, baselineWalletSol, invert, crashRestarts,
    //   regimeFailures, lastRegimeAt }
    // Invariant: LIVE mode keeps at most one entry; PAPER keeps at most
    // cfg.autoMaxPaperPositions.
    this.runs = new Map();
    this.startStreaks = new Map(); // poolAddr -> { barTs, count } entry persistence
    this.binArrayExistsCache = new Map(); // "pool:arrayIdx" -> { exists, at }
    this.lastStopAtMs = new Map(); // poolAddr -> waktu stop terakhir (jarak re-entry)
    this.lastScanSignature = null;
    this.stopping = false;
    this.dlmmCache = new Map();
  }

  poolStateFile(poolAddr) {
    return path.join(stateDir, `state-${poolAddr}.json`);
  }

  async dlmmFor(poolAddr) {
    if (!this.dlmmCache.has(poolAddr)) {
      const d = await DLMM.create(this.txConn || this.readConn, new PublicKey(poolAddr), {
        cluster: "mainnet-beta",
        skipSolWrappingOperation: true,
      });
      this.dlmmCache.set(poolAddr, d);
    }
    return this.dlmmCache.get(poolAddr);
  }

  positionSolFor(candidate) {
    return cfg.autoPositionSol > 0 ? cfg.autoPositionSol : cfg.initialSol;
  }

  /**
   * Non-refundable entry gate: both bin arrays touched by an immediate
   * open/flip (active-1 bid, active+1 ask) must already exist on-chain.
   * If either is missing, opening would pay its creation rent
   * (~0.02643 SOL each, non-refundable) - the pool is skipped entirely.
   * Existing arrays are cached for 5 minutes (they stay valid, barring rare
   * close_bin_array calls by third parties); missing results only 60
   * seconds, because anyone can create the array at any moment.
   */
  async checkNonRefundableGate(poolAddr) {
    const dlmm = await this.dlmmFor(poolAddr);
    await dlmm.refetchStates();
    const activeId = dlmm.lbPair.activeId;
    const needed = [...new Set([binArrayIndex(activeId - 1), binArrayIndex(activeId + 1)])];
    const existsByIndex = new Map();
    for (const idx of needed) {
      const key = `${poolAddr}:${idx}`;
      const hit = this.binArrayExistsCache.get(key);
      const ttl = hit && hit.exists ? 300_000 : 60_000;
      if (hit && Date.now() - hit.at < ttl) {
        existsByIndex.set(idx, hit.exists);
        continue;
      }
      const [ba] = DLMM.deriveBinArray(new PublicKey(poolAddr), new BN(idx), dlmm.program.programId);
      const info = await this.readConn.getAccountInfo(ba);
      const exists = Boolean(info);
      this.binArrayExistsCache.set(key, { exists, at: Date.now() });
      existsByIndex.set(idx, exists);
    }
    return { activeId, ...evaluateNonRefundableGate({ activeId, existsByIndex }) };
  }

  /**
   * Deliberate-stop markers printed by the bot child ("FAST STOP: ..." /
   * "RENT REFUSED: ..."), journalled exactly once per session.
   *
   * The child logs the rent refusal both at the refusal point and again as
   * its final line before exiting with code 43, so duplicates are expected
   * and must not double-journal (the exit-code fallback in
   * noteChildExitCode has the same guard). Returns true when a new reason
   * was recorded.
   */
  noteChildMarkerLine(run, line) {
    if (!run || this.runs.get(run.poolAddr) !== run) return false;
    const fsMatch = line.match(/FAST STOP:\s*(.+)$/);
    if (fsMatch && !run.fastStopReason) {
      run.fastStopReason = fsMatch[1].trim();
      journal({ type: "fast_stop", pool: run.poolAddr, mode: run.mode, reason: run.fastStopReason });
      return true;
    }
    const rrMatch = line.match(/RENT REFUSED:\s*(.+)$/);
    if (rrMatch && !run.rentRefuseReason) {
      run.rentRefuseReason = rrMatch[1].trim();
      journal({ type: "rent_refused", pool: run.poolAddr, mode: run.mode, reason: run.rentRefuseReason });
      return true;
    }
    return false;
  }

  /**
   * Fresh on-chain existence read for one bin array (used only when a paper
   * session first enters an array - a rare event, one read).
   *
   * No cache on purpose: the charge decision needs the state at entry time,
   * and a cached "missing" from minutes ago could phantom-charge an array
   * that somebody created in the meantime (the 17 Dec 09:00 false alarm,
   * where the array had existed on-chain for hours). Fail-safe: any read
   * error is treated as "does not exist" (charge), matching the child guard.
   */
  async verifyBinArrayExists(poolAddr, index) {
    try {
      const dlmm = await this.dlmmFor(poolAddr);
      const [ba] = DLMM.deriveBinArray(new PublicKey(poolAddr), new BN(index), dlmm.program.programId);
      const info = await Promise.race([
        this.txConn.getAccountInfo(ba),
        sleep(5_000).then(() => {
          throw new Error("cek bin array timeout");
        }),
      ]);
      return Boolean(info);
    } catch {
      return false;
    }
  }

  /**
   * Paper bin-array rent accounting for one observed paper bin.
   *
   * Live pays the 0.0264298 SOL creation rent ONLY when the entered array
   * does not exist on-chain yet. So the supervisor must not charge merely
   * because the array is new to this session: when a session first enters
   * an array, verify existence on-chain and charge (+ journal
   * rent_paid_unexpected when the guard is on) only if it is truly missing.
   * Entering a long-existing array is free, exactly as in live mode.
   */
  async applyPaperRentForLine(run, bin) {
    const index = binArrayIndex(bin);
    const state = run.paperArrayState;
    const isNewIndex = Boolean(
      state && Array.isArray(state.seenIndexes) && !state.seenIndexes.includes(index)
    );
    const existed = isNewIndex ? await this.verifyBinArrayExists(run.poolAddr, index) : null;
    const applied = applyPaperArrayRent(state, bin, undefined, { arrayExistedOnChain: existed });
    run.paperArrayState = applied;
    if (applied.chargedRent) {
      journal({
        type: "paper_array_rent",
        pool: run.poolAddr,
        arrayIndex: applied.arrayIndex,
        cumulativeRentSol: applied.rentSol,
      });
      // With AUTO_REFUSE_ARRAY_RENT=1 the child refuses such a move, so a
      // genuine charge here means the guard has a hole (e.g. stale cache).
      if (cfg.autoRefuseArrayRent) {
        journal({
          type: "rent_paid_unexpected",
          pool: run.poolAddr,
          mode: run.mode,
          arrayIndex: applied.arrayIndex,
          rentSol: applied.rentSol,
          note: "array tujuan terbukti belum ada on-chain saat posisi masuk (AUTO_REFUSE_ARRAY_RENT=1)",
        });
      }
    } else if (applied.enteredExistingArray) {
      log(
        `paper pool ${run.poolAddr.slice(0, 6)} masuk array lama index ${index} ` +
          `(sudah ada on-chain, tanpa rent)`
      );
    }
    return applied;
  }

  /**
   * Carry the previous run's NAV baseline into a crash-resumed run, so the
   * profitability protections (drawdown/max-loss/no-profit clock, peak)
   * keep measuring from the ORIGINAL entry instead of restarting fresh at
   * resume time after every crash.
   */
  applyInheritedRunState(newRun, oldRun) {
    if (!newRun || !oldRun) return newRun;
    newRun.startNavSol = oldRun.startNavSol ?? null;
    newRun.peakNavSol = oldRun.peakNavSol ?? null;
    newRun.baselineWalletSol = oldRun.baselineWalletSol ?? null;
    newRun.startedAtMs = oldRun.startedAtMs || newRun.startedAtMs;
    newRun.snapshots = Array.isArray(oldRun.snapshots) ? [...oldRun.snapshots] : [];
    newRun.slowTrendStreak = oldRun.slowTrendStreak || 0;
    return newRun;
  }

  spawnBot(candidate, { resumePosition = "", crashRestarts = 0, inheritFrom = null } = {}) {
    const poolAddr = candidate.pool.address;
    if (this.runs.has(poolAddr)) {
      log(`spawn dilewati: ${poolAddr.slice(0, 6)} sudah jalan`);
      return null;
    }
    if (LIVE && this.runs.size >= 1 && !resumePosition) {
      log(`spawn live ditolak: sudah ada ${this.runs.size} posisi live (batas keras 1)`);
      return null;
    }
    if (!LIVE && this.runs.size >= cfg.autoMaxPaperPositions && !resumePosition) {
      log(`spawn paper dilewati: batas paper ${cfg.autoMaxPaperPositions} tercapai`);
      return null;
    }
    const positionSol = this.positionSolFor(candidate);
    const stateFile = this.poolStateFile(poolAddr);
    const env = {
      ...process.env,
      POOL: poolAddr,
      POSITION: resumePosition || "",
      STATE_FILE: stateFile,
      POOL_PROMPT: "0",
      DRY_RUN: LIVE ? "0" : "1",
      // Children must never inherit a manual-session BOT_MODE from the
      // supervisor's own env: the supervisor owns close-then-exit here.
      BOT_MODE: "auto",
      PAPER_SOL: String(positionSol),
      INITIAL_SOL: String(positionSol),
      MAX_POSITION_SOL: "0",
      // Paper children are only simulators; a slower watcher per child keeps
      // N children from multiplying public-RPC polling pressure.
      ...(!LIVE ? { WATCH_MS: "2000" } : {}),
    };
    delete env.AUTO_LIVE;
    delete env.AUTO_CONFIRM_LIVE;
    const child = spawn(process.execPath, ["src/bot.js", `--pool=${poolAddr}`], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run = {
      candidate,
      poolAddr,
      live: LIVE && !resumePosition ? true : LIVE,
      mode: LIVE ? "LIVE" : "PAPER",
      child,
      childExited: false,
      startedAtMs: Date.now(),
      positionAddr: resumePosition || null,
      stateFile,
      startNavSol: null,
      peakNavSol: null,
      baselineWalletSol: null,
      snapshots: [],
      lastPaper: null,
      paperArrayState: null,
      invert: candidate.pool.raw?.token_x?.address === SOL_MINT,
      crashRestarts,
      regimeFailures: 0,
      slowTrendStreak: 0,
      lastRegimeAt: 0,
      fastStopReason: null,
      rentRefuseReason: null,
    };
    this.applyInheritedRunState(run, inheritFrom);
    this.runs.set(poolAddr, run);

    const onLine = async (line) => {
      console.log(`[bot ${poolAddr.slice(0, 6)}] ${line}`);
      // Deliberate-stop markers from the child (FAST STOP / RENT REFUSED):
      // the session ended on purpose, not a crash. Deduplicated inside
      // noteChildMarkerLine (the child prints RENT REFUSED twice per stop).
      this.noteChildMarkerLine(run, line);
      const m = line.match(/PAPER .*bin=(-?\d+) .*value=([\d.]+) SOL pnl=([-\d.]+)%/);
      if (m && this.runs.get(poolAddr) === run) {
        run.lastPaper = { bin: Number(m[1]), valueSol: Number(m[2]), pnlPct: Number(m[3]), at: Date.now() };
        // Paper rent accounting: charge NAV only if the newly entered array
        // truly does not exist on-chain (live pays rent only then, via the
        // SDK's initBinArrayInstructions). Entering an array created long
        // ago by other LPs is free in live mode and must be free here too.
        await this.applyPaperRentForLine(run, Number(m[1]));
      }
    };
    let buf = "";
    // Lines are handled through a per-child promise chain: the paper-rent
    // branch verifies bin-array existence on-chain (rare, one read), and
    // ordering must be preserved so paperArrayState updates stay sequential.
    let lineChain = Promise.resolve();
    const enqueueLine = (line) => {
      lineChain = lineChain
        .then(() => onLine(line))
        .catch((e) => log(`line handler error pool ${poolAddr.slice(0, 6)}: ${e.message || e}`));
      return lineChain;
    };
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        enqueueLine(buf.slice(0, idx).replace(/\r$/, ""));
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on("data", (d) => console.error(`[bot ${poolAddr.slice(0, 6)}] ${String(d).trim()}`));
    child.on("exit", (code, signal) => {
      if (buf.trim()) enqueueLine(buf.trim());
      // Flush pending lines (bounded) before classifying the exit, so marker
      // lines set their reasons before handleChildExit dispatch. The exit
      // code fallback still classifies correctly if the flush times out.
      const finish = () => {
        run.childExited = true;
        this.noteChildExitCode(run, code);
        journal({ type: "child_exit", pool: poolAddr, mode: run.mode, code, signal });
      };
      Promise.race([lineChain, sleep(10_000)]).then(finish, finish);
    });
    child.on("error", (e) => log(`spawn bot gagal untuk ${poolAddr}: ${e.message}`));
    log(`bot child spawn mode=${run.mode} pool=${poolAddr} positionSol=${positionSol}${resumePosition ? ` resume=${resumePosition}` : ""}`);
    // Jarak sejak sesi sebelumnya pada pool yang sama - ini data utama untuk
    // menentukan durasi cooldown terbaik (terlihat langsung di journal).
    const lastStopMs = this.lastStopAtMs.get(poolAddr);
    const reentryGapSec = lastStopMs ? Math.max(0, Math.round((Date.now() - lastStopMs) / 1000)) : null;
    if (reentryGapSec !== null) {
      log(`re-entry ${poolAddr.slice(0, 6)}: ${Math.round(reentryGapSec / 60)} menit sejak sesi sebelumnya`);
    }
    journal({
      type: "bot_started",
      pool: poolAddr,
      mode: run.mode,
      positionSol,
      resumePosition: resumePosition || null,
      reentryGapSec,
    });
    return run;
  }

  async waitChildExit(child, timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return true;
    const exited = await Promise.race([
      new Promise((r) => child.once("exit", () => r(true))),
      sleep(timeoutMs).then(() => false),
    ]);
    if (!exited) {
      try { child.kill("SIGKILL"); } catch {}
      await new Promise((r) => child.once("exit", () => r(true)));
    }
    return true;
  }

  readStatePosition(stateFile) {
    const s = readJson(stateFile, {});
    return s && s.pool ? s.position || null : null;
  }

  async liveNav(run) {
    if (!this.owner) throw new Error("wallet tidak ter-load untuk NAV live");
    const dlmm = await this.dlmmFor(run.poolAddr);
    await dlmm.refetchStates();
    const activeId = dlmm.lbPair.activeId;
    const price = binPriceUi(dlmm, activeId);
    let positionValueSol = 0;
    let lower = null;
    let upper = null;
    let distBins = 0;
    let inRange = false;
    const posAddr = run.positionAddr || this.readStatePosition(run.stateFile);
    if (posAddr) {
      const pos = await dlmm.getPosition(new PublicKey(posAddr));
      lower = pos.positionData.lowerBinId;
      upper = pos.positionData.upperBinId;
      inRange = activeId >= lower && activeId <= upper;
      distBins = activeId > upper ? activeId - upper : activeId < lower ? lower - activeId : 0;
      for (const b of pos.positionData.positionBinData || []) {
        const x = Number(new BN(b.positionXAmount).add(new BN(b.positionFeeXAmount)).toString()) / 10 ** dlmm.tokenX.mint.decimals;
        const y = Number(new BN(b.positionYAmount).add(new BN(b.positionFeeYAmount)).toString()) / 10 ** dlmm.tokenY.mint.decimals;
        positionValueSol += x * price + y;
      }
      run.positionAddr = posAddr;
    }
    const walletSol = (await this.readConn.getBalance(this.owner.publicKey)) / 1e9;
    const idleX = await readIdleUi(this.readConn, dlmm.tokenX.publicKey, this.owner.publicKey, dlmm.tokenX.owner);
    const idleY = await readIdleUi(this.readConn, dlmm.tokenY.publicKey, this.owner.publicKey, dlmm.tokenY.owner);
    const idleValueSol = idleX * price + idleY;
    const nav =
      run.baselineWalletSol === null
        ? null
        : computeNav({ walletSolDelta: walletSol - run.baselineWalletSol, positionValueSol, idleValueSol });
    return { navSol: nav, positionValueSol, idleValueSol, walletSol, activeId, lower, upper, distBins, inRange, price };
  }

  async paperNav(run) {
    if (!run.lastPaper) return null;
    const arrayRentSol = run.paperArrayState?.rentSol || 0;
    return {
      navSol: run.lastPaper.valueSol - arrayRentSol,
      positionValueSol: run.lastPaper.valueSol,
      idleValueSol: 0,
      walletSol: null,
      activeId: null,
      lower: run.lastPaper.bin,
      upper: run.lastPaper.bin,
      distBins: 0,
      inRange: true,
      price: null,
    };
  }

  async regimeCheck(run) {
    const nowSec = Math.floor(Date.now() / 1000);
    const start = nowSec - 6 * 3600;
    const [volRes, ohlcvRes] = await Promise.all([
      this.client.poolVolumeHistory(run.poolAddr, { timeframe: "5m", startTime: start, endTime: nowSec }),
      this.client.poolOhlcv(run.poolAddr, { timeframe: "5m", startTime: start, endTime: nowSec }),
    ]);
    let priceBars = normalizeBars(ohlcvRes?.data || []);
    if (run.invert) {
      priceBars = priceBars.map((b) => ({ ...b, open: 1 / b.open, high: 1 / b.low, low: 1 / b.high, close: 1 / b.close }));
    }
    const volBars = normalizeVolumeBars(volRes?.data || []);

    let positionInfo = null;
    let navInfo = null;
    try {
      if (run.mode === "LIVE") {
        navInfo = await this.liveNav(run);
        let lastEventAgeMin = null;
        if (run.positionAddr) {
          try {
            const h = await this.client.positionHistorical(run.positionAddr);
            const events = (Array.isArray(h) ? h : h?.events || []).slice().sort((a, b) => a.blockTime - b.blockTime);
            const lastEv = events[events.length - 1];
            if (lastEv?.blockTime) lastEventAgeMin = (Date.now() - lastEv.blockTime * 1000) / 60000;
          } catch {}
        }
        positionInfo = { inRange: navInfo.inRange, distBins: navInfo.distBins, lastEventAgeMin };
      } else {
        navInfo = await this.paperNav(run);
        positionInfo = null;
      }
    } catch (e) {
      log(`NAV/posisi check gagal (${run.poolAddr.slice(0, 6)}): ${e.message || e}`);
    }

    const regime = evaluateRegime({
      volBars,
      priceBars,
      binStep: run.candidate.pool.binStep,
      positionInfo,
      cfg: regimeCfgFromEnv(),
      nowSec,
    });
    return { regime, navInfo };
  }

  nav30Ago(run, nowMs) {
    const target = nowMs - 30 * 60000;
    let best = null;
    for (const s of run.snapshots) {
      if (s.at <= target) best = s;
      else break;
    }
    return best ? best.navSol : null;
  }

  /**
   * Post-exit NAV for a live run: wallet delta vs the baseline captured at
   * first NAV reading, plus idle token values (position is gone). The
   * recovered position rent shows up inside the wallet delta; it is also
   * reported separately when the position account no longer exists.
   * Bin-array rents paid during the run are already inside the wallet
   * delta (they never come back). Returns null when no baseline exists.
   */
  async finalNavAfterExit(run, posAddr, positionRentLamports = null) {
    if (run.baselineWalletSol === null || run.baselineWalletSol === undefined || !this.owner) return null;
    const dlmm = await this.dlmmFor(run.poolAddr);
    await dlmm.refetchStates();
    const price = binPriceUi(dlmm, dlmm.lbPair.activeId);
    const idleX = await readIdleUi(this.readConn, dlmm.tokenX.publicKey, this.owner.publicKey, dlmm.tokenX.owner);
    const idleY = await readIdleUi(this.readConn, dlmm.tokenY.publicKey, this.owner.publicKey, dlmm.tokenY.owner);
    const walletSol = (await this.readConn.getBalance(this.owner.publicKey)) / 1e9;
    const navSol = computeNav({
      walletSolDelta: walletSol - run.baselineWalletSol,
      positionValueSol: 0,
      idleValueSol: idleX * price + idleY,
    });
    let positionStillExists = null;
    let positionRentRecoveredSol = null;
    if (posAddr) {
      const info = await this.readConn.getAccountInfo(new PublicKey(posAddr));
      positionStillExists = Boolean(info);
      if (!info) {
        // Refunded amount = the lamports the account held before exit (read
        // in stopRun before the exit tx ran; equals its rent-exempt minimum
        // for the account's actual size). Fallback: measured minimum-size
        // rent. (The SDK's POSITION_FEE constant is stale - old sysvar rate.)
        positionRentRecoveredSol =
          positionRentLamports !== null && positionRentLamports !== undefined
            ? positionRentLamports / 1e9
            : POSITION_RENT_SOL;
      } else {
        positionRentRecoveredSol = 0;
      }
    }
    return { navSol, positionStillExists, positionRentRecoveredSol };
  }

  /**
   * Journal a summary for every still-running session at supervisor shutdown.
   * Paper sessions end here (their child was just killed), so this is their
   * final record; live positions are deliberately LEFT OPEN (only the bot
   * child stops) and are flagged as such - their reconcile path is resume
   * or manual exit.js, never an implicit close on shutdown.
   */
  journalShutdownSessions() {
    for (const run of this.runs.values()) {
      let finalNavSol = null;
      const lastSnap = run.snapshots?.[run.snapshots.length - 1];
      if (lastSnap) finalNavSol = lastSnap.navSol;
      if (run.mode === "PAPER" && run.lastPaper) {
        finalNavSol = run.lastPaper.valueSol - (run.paperArrayState?.rentSol || 0);
      }
      journal({
        type: "session_end_shutdown",
        pool: run.poolAddr,
        mode: run.mode,
        position: run.positionAddr || this.readStatePosition(run.stateFile),
        startNavSol: run.startNavSol,
        finalNavSol,
        pnlSol: finalNavSol !== null && run.startNavSol !== null ? finalNavSol - run.startNavSol : null,
        runtimeMin: Math.round((Date.now() - run.startedAtMs) / 60000),
        positionLeftOpen: run.mode === "LIVE",
      });
    }
  }

  /**
   * Freshest NAV available at stop time. Paper: the child's latest reported
   * value minus charged array rent (up to date as of the last PAPER line).
   * Live: a fresh on-chain NAV read (the position is still open at this
   * point - the exit path runs later in stopRun). Null when unavailable.
   */
  async freshFinalNavSol(run) {
    try {
      if (run.mode === "PAPER") {
        if (run.lastPaper) return run.lastPaper.valueSol - (run.paperArrayState?.rentSol || 0);
        return null;
      }
      if (this.owner && run.startNavSol !== null) {
        const navInfo = await this.liveNav(run);
        if (navInfo && Number.isFinite(navInfo.navSol)) return navInfo.navSol;
      }
    } catch (e) {
      log(`NAV segar saat stop gagal (${run.poolAddr.slice(0, 6)}): ${e.message || e}`);
    }
    return null;
  }

  /**
   * Run a signing child (exit.js / swap.js) with a hard timeout so a hung
   * RPC/confirm inside it can never freeze the supervisor loop. The child
   * inherits stdio (its logs land in the supervisor terminal). Resolves
   * with the exit code (1 on spawn error or timeout-kill).
   */
  async runNodeWithTimeout(args, timeoutMs, label) {
    return new Promise((resolve) => {
      const ex = spawn(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
      const timer = setTimeout(() => {
        log(`PERINGATAN: ${label} timeout ${timeoutMs}ms, membunuh proses; cek manual!`);
        try { ex.kill("SIGKILL"); } catch {}
      }, timeoutMs);
      let settled = false;
      const done = (c) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(c);
      };
      ex.on("exit", (c) => done(c ?? 1));
      ex.on("error", () => done(1));
    });
  }

  async stopRun(run, reason) {
    if (!run) return;
    const lastSnap = run.snapshots[run.snapshots.length - 1];
    const freshNavSol = await this.freshFinalNavSol(run);
    const finalNavSol =
      freshNavSol !== null ? freshNavSol : lastSnap ? lastSnap.navSol : run.lastPaper?.valueSol ?? null;
    log(`STOP pool ${run.poolAddr} (${run.mode}): ${reason}`);
    journal({
      type: "stop_requested",
      pool: run.poolAddr,
      mode: run.mode,
      reason,
      position: run.positionAddr,
      startNavSol: run.startNavSol,
      finalNavSol,
      pnlSol: finalNavSol !== null && run.startNavSol !== null ? finalNavSol - run.startNavSol : null,
      runtimeMin: Math.round((Date.now() - run.startedAtMs) / 60000),
    });
    this.lastStopAtMs.set(run.poolAddr, Date.now());
    if (run.child && !run.childExited) {
      try { run.child.kill("SIGINT"); } catch {}
      await this.waitChildExit(run.child, 10_000);
    }
    if (run.mode === "LIVE") {
      const posAddr = run.positionAddr || this.readStatePosition(run.stateFile);
      if (posAddr) {
        // Measure the position account's lamports BEFORE exit removes it:
        // that balance (its rent-exempt minimum) is what closing refunds, and
        // the account is gone afterwards. Sizes vary with bin count, and the
        // rent sysvar rate itself changes over time, so never hardcode it.
        let positionRentLamports = null;
        try {
          const preInfo = await this.readConn.getAccountInfo(new PublicKey(posAddr));
          if (preInfo) positionRentLamports = preInfo.lamports;
        } catch (e) {
          log(`baca lamports posisi pre-exit gagal (${String(posAddr).slice(0, 6)}): ${e.message || e}`);
        }
        log(`menjalankan exit live untuk posisi ${posAddr}...`);
        const code = await this.runNodeWithTimeout(
          ["src/exit.js", `--pool=${run.poolAddr}`, `--position=${posAddr}`, "--yes"],
          180_000,
          `exit live posisi ${posAddr}`
        );
        journal({ type: "exit_result", pool: run.poolAddr, position: posAddr, code });
        if (code !== 0) log(`PERINGATAN: exit live berakhir code=${code}; cek posisi ${posAddr} manual!`);
        if (code === 0 && cfg.autoSwapAfterExit) {
          // Sell the leftover non-SOL token in the wallet ATA back to SOL
          // (slippage-guarded; the swap child signs and closes the empty
          // ATA). A swap failure only leaves the token in the ATA - the
          // exit itself already succeeded.
          const swapCode = await this.runNodeWithTimeout(
            ["src/swap.js", `--pool=${run.poolAddr}`, "--yes"],
            180_000,
            "swap token sisa"
          );
          journal({ type: "swap_result", pool: run.poolAddr, position: posAddr, code: swapCode });
          if (swapCode !== 0) {
            log(
              `PERINGATAN: swap token sisa gagal (code=${swapCode}); token kemungkinan tetap di ATA wallet. ` +
                `Manual: node src/swap.js --pool=${run.poolAddr} --yes`
            );
          }
        }
        try {
          const fin = await this.finalNavAfterExit(run, posAddr, positionRentLamports);
          if (fin) {
            journal({
              type: "exit_final_nav",
              pool: run.poolAddr,
              position: posAddr,
              finalNavSol: fin.navSol,
              pnlSol: run.startNavSol !== null ? fin.navSol - run.startNavSol : null,
              positionRentRecoveredSol: fin.positionRentRecoveredSol,
              positionStillExists: fin.positionStillExists,
            });
            log(
              `exit final NAV ${fin.navSol.toFixed(4)} SOL (rent posisi kembali ~${fin.positionRentRecoveredSol} SOL, akun masih ada=${fin.positionStillExists})`
            );
          }
        } catch (e) {
          log(`hitung NAV pasca-exit gagal: ${e.message || e}`);
        }
      } else {
        log("PERINGATAN: tidak tahu alamat posisi live; posisi mungkin masih terbuka. Cek state file.");
      }
    }
    if (cfg.autoCooldownSec > 0) {
      this.blacklist = blacklistPool(this.blacklist, blacklistFile, run.poolAddr, {
        cooldownMs: cfg.autoCooldownSec * 1000,
        reason,
      });
      journal({ type: "cooldown_set", pool: run.poolAddr, cooldownSec: cfg.autoCooldownSec, reason });
    } else {
      // Cooldown dimatikan (AUTO_COOLDOWN_SEC=0): pool boleh di-entry lagi di
      // scan berikutnya. Jarak re-entry dicatat di bot_started.reentryGapSec
      // supaya panjang cooldown terbaik bisa ditentukan dari data, bukan tebakan.
      journal({ type: "cooldown_set", pool: run.poolAddr, cooldownSec: 0, disabled: true, reason });
      log(`cooldown dimatikan - pool ${run.poolAddr.slice(0, 6)} boleh masuk lagi di scan berikutnya`);
    }
    if (this.runs.get(run.poolAddr) === run) this.runs.delete(run.poolAddr);
  }

  /**
   * Classify a child exit code.
   *
   * The child prints a marker line (FAST STOP / RENT REFUSED) AND exits with
   * a dedicated code. The marker can be lost in a stdout race, so the exit
   * code is the fallback that still tells the supervisor "this was a
   * deliberate stop, run the exit path - do not treat it as a crash".
   */
  noteChildExitCode(run, code) {
    if (!run) return null;
    if (code === FAST_STOP_EXIT_CODE && !run.fastStopReason) {
      run.fastStopReason = "harga crash saat memegang token (fast-stop, kode child)";
      journal({ type: "fast_stop", pool: run.poolAddr, mode: run.mode, reason: run.fastStopReason });
      return run.fastStopReason;
    }
    if (code === RENT_REFUSE_EXIT_CODE && !run.rentRefuseReason) {
      run.rentRefuseReason = "rebalance butuh bin array baru (rent refuse, kode child)";
      journal({ type: "rent_refused", pool: run.poolAddr, mode: run.mode, reason: run.rentRefuseReason });
      return run.rentRefuseReason;
    }
    return null;
  }

  /**
   * Child exit dispatch. A fast stop (the child detected a price collapse
   * while holding the token) or a rent refusal (a move that would have to
   * create a new bin array, whose rent is non-refundable for a normal LP) is
   * a STOP, not a crash: it must be journalled as such and, in live mode, go
   * through the audited exit path. Anything else is an unexpected exit
   * (paper -> cooldown, live -> resume/force exit).
   */
  async handleChildExit(run) {
    if (!run) return;
    if (run.fastStopReason) {
      await this.stopRun(run, `fast-stop: ${run.fastStopReason}`);
      return;
    }
    if (run.rentRefuseReason) {
      await this.stopRun(run, `rent refused: ${run.rentRefuseReason}`);
      return;
    }
    await this.handleUnexpectedChildExit(run);
  }

  async handleUnexpectedChildExit(run) {
    if (!run || this.stopping) return;
    if (this.runs.get(run.poolAddr) !== run) return; // already stopped/removed
    log(`bot child keluar tak terduga (pool ${run.poolAddr.slice(0, 6)}, mode ${run.mode})`);
    journal({ type: "unexpected_child_exit", pool: run.poolAddr, mode: run.mode });
    if (run.mode === "PAPER") {
      // Crash-loop guard (bukan cooldown strategi): pool yang bot-nya tumbang
      // tetap ditahan 5 menit supaya tidak spawn/crash berulang. When
      // AUTO_COOLDOWN_SEC=0 this guard stays active on purpose.
      this.blacklist = blacklistPool(this.blacklist, blacklistFile, run.poolAddr, {
        cooldownMs: 300_000,
        reason: "paper child exited unexpectedly",
      });
      this.runs.delete(run.poolAddr);
      return;
    }
    // LIVE: a crashed child may leave a real position resting on-chain.
    const posAddr = run.positionAddr || this.readStatePosition(run.stateFile);
    if (!posAddr) {
      log("child live mati sebelum posisi tercatat di state; tidak ada yang perlu di-exit.");
      this.runs.delete(run.poolAddr);
      return;
    }
    if (run.crashRestarts < 2) {
      log(`mencoba resume posisi ${posAddr} (percobaan ${run.crashRestarts + 1}/2)`);
      await sleep(10_000);
      // Remove the dead run first so the live single-position guard allows
      // the resume spawn for the same pool.
      this.runs.delete(run.poolAddr);
      this.spawnBot(run.candidate, {
        resumePosition: posAddr,
        crashRestarts: run.crashRestarts + 1,
        inheritFrom: run,
      });
      return;
    }
    log(`resume gagal berulang; menutup posisi ${posAddr} via exit`);
    run.positionAddr = posAddr;
    await this.stopRun(run, "child live crash berulang saat resume");
  }

  async ensureBaseline(run) {
    if (run.startNavSol !== null) return true;
    if (run.mode === "PAPER") {
      if (!run.lastPaper) return false;
      run.startNavSol = this.positionSolFor(run.candidate);
      run.peakNavSol = run.startNavSol;
      run.snapshots.push({ at: Date.now(), navSol: run.startNavSol });
      log(`baseline PAPER NAV dicatat: ${run.startNavSol.toFixed(4)} SOL`);
      return true;
    }
    // LIVE
    if (!run.positionAddr) {
      run.positionAddr = this.readStatePosition(run.stateFile);
      if (!run.positionAddr) return false;
    }
    if (run.baselineWalletSol === null) {
      // Baseline wallet balance must predate the position purchase; the child
      // spends from the same wallet, so capture it as early as possible. If we
      // only learn the position address after creation, approximate the
      // baseline as current wallet + position value - position value now,
      // i.e. startNav from the first full NAV reading minus its position part.
      // Simplest correct-by-construction approach: startNav = first NAV, and
      // walletSolDelta measured from this first reading onward.
      const navInfo = await this.liveNav(run);
      if (navInfo.walletSol === null) return false;
      run.baselineWalletSol = navInfo.walletSol;
      run.startNavSol = computeNav({
        walletSolDelta: 0,
        positionValueSol: navInfo.positionValueSol,
        idleValueSol: navInfo.idleValueSol,
      });
      run.peakNavSol = run.startNavSol;
      run.snapshots.push({ at: Date.now(), navSol: run.startNavSol });
      log(`baseline LIVE NAV dicatat: ${run.startNavSol.toFixed(4)} SOL (posisi ${navInfo.positionValueSol.toFixed(4)}, idle ${navInfo.idleValueSol.toFixed(4)})`);
      return true;
    }
    return false;
  }

  async monitorTick(run) {
    if (!run) return;
    let result;
    try {
      result = await this.regimeCheck(run);
    } catch (e) {
      run.regimeFailures = (run.regimeFailures || 0) + 1;
      log(`regime check gagal ${run.poolAddr.slice(0, 6)} (${run.regimeFailures}/3): ${e.message || e}`);
      journal({ type: "regime_check_failed", pool: run.poolAddr, failures: run.regimeFailures, error: String(e.message || e).slice(0, 200) });
      if (run.regimeFailures >= 3) {
        await this.stopRun(run, "regime check gagal 3x beruntun (datapi tidak sehat)");
      }
      return;
    }
    run.regimeFailures = 0;
    const { regime, navInfo } = result;
    try {
      await this.ensureBaseline(run);
    } catch (e) {
      // Baseline capture must never kill the supervisor (or orphan the
      // child): log it and retry on the next check.
      log(`baseline NAV gagal (${run.poolAddr.slice(0, 6)}): ${e.message || e}`);
    }
    let navSol = null;
    if (run.startNavSol !== null && navInfo && navInfo.navSol !== null && navInfo.navSol !== undefined) {
      navSol = run.mode === "PAPER" ? navInfo.navSol : navInfo.navSol;
      run.peakNavSol = Math.max(run.peakNavSol ?? run.startNavSol, navSol);
      run.snapshots.push({ at: Date.now(), navSol });
      const cutoff = Date.now() - 35 * 60000;
      run.snapshots = run.snapshots.filter((s) => s.at >= cutoff);
    }
    run.slowTrendStreak = nextSlowTrendStreak(
      run.slowTrendStreak,
      regime.ok ? regime.metrics : null,
      cfg.autoSlowTrendEfficiency
    );
    journal({
      type: "regime_check",
      pool: run.poolAddr,
      mode: run.mode,
      verdict: regime.verdict,
      reasons: regime.reasons,
      navSol,
      startNavSol: run.startNavSol,
      slowTrendStreak: run.slowTrendStreak || 0,
      metrics: regime.ok ? regime.metrics : {},
    });
    log(
      `check ${run.poolAddr.slice(0, 6)} verdict=${regime.verdict} nav=${navSol === null ? "n/a" : navSol.toFixed(4)} ` +
        `(awal=${run.startNavSol === null ? "n/a" : run.startNavSol.toFixed(4)}) - ${regime.reasons.join("; ")}`
    );

    if (regime.verdict === "STOP") {
      await this.stopRun(run, `regime STOP: ${regime.reasons.join("; ")}`);
      return;
    }
    // Strong-trend exit (learned from paper sessions): a one-way 30m trend is
    // toxic to a 1-bin position even when it is not yet in the timing STOP
    // state; both losing 1-SOL paper sessions showed exactly this pattern.
    // Mode "nav_guard" (AUTO_STRONG_TREND_EXIT_MODE) only exits when the
    // position actually hurts: NAV <= NAV awal, or giveback from the peak
    // >= AUTO_STRONG_TREND_GIVEBACK_PCT% of NAV awal.
    const trendStop = evaluateRegimeStop({
      metrics: regime.ok ? regime.metrics : null,
      navSol,
      startNavSol: run.startNavSol,
      peakNavSol: run.peakNavSol,
      mode: cfg.autoStrongTrendExitMode,
      givebackPct: cfg.autoStrongTrendGivebackPct,
    });
    if (trendStop.stop) {
      await this.stopRun(run, `strong-trend exit: ${trendStop.reasons.join("; ")}`);
      return;
    }
    // Slow-trend exit: efficiency pinned high across consecutive checks while
    // NAV is below start = one-way bleed below the strong-trend threshold.
    // (Streak itself is updated above, before journaling.)
    const slowStop = evaluateSlowTrendExit({
      metrics: regime.ok ? regime.metrics : null,
      highEffStreak: run.slowTrendStreak,
      requiredStreak: cfg.autoSlowTrendChecks,
      navSol,
      startNavSol: run.startNavSol,
    });
    if (slowStop.stop) {
      await this.stopRun(run, `slow-trend exit: ${slowStop.reasons.join("; ")}`);
      return;
    }
    if (navSol !== null && run.startNavSol !== null) {
      const stop = evaluateProfitStop({
        startNavSol: run.startNavSol,
        navSol,
        peakNavSol: run.peakNavSol,
        nav30AgoSol: this.nav30Ago(run, Date.now()),
        enteredAtMs: run.startedAtMs,
        nowMs: Date.now(),
        cfg: {
          minRuntimeMin: cfg.autoStopMinRuntimeMin,
          drawdownPct: cfg.autoStopDrawdownPct,
          maxLossPct: cfg.autoStopMaxLossPct,
        },
      });
      if (stop.stop) {
        await this.stopRun(run, `profitability stop: ${stop.reasons.join("; ")}`);
      }
    }
  }

  async scanOnceAndMaybeStart() {
    const res = await scanCandidates(this.client, scannerCfg);

    // Entry persistence: track full-gate passes across distinct 5m bars.
    const evaluatedPools = new Set();
    for (const d of res.evaluated) {
      evaluatedPools.add(d.pool.address);
      if (d.pass) {
        this.startStreaks.set(d.pool.address, nextStartStreak(this.startStreaks.get(d.pool.address) || null, d.lastBarTs));
      } else {
        this.startStreaks.delete(d.pool.address);
      }
    }
    for (const key of [...this.startStreaks.keys()]) {
      if (!evaluatedPools.has(key)) this.startStreaks.delete(key);
    }

    // Dedup logging/journal: identical scans inside the same bar carry no new
    // evidence (the persistence tracker above already handled them as such).
    // Coarse signature: within one completed bar the evidence is the same
    // even if floating scores drift a little; a new bar always changes it.
    const signature = res.evaluated
      .map((d) => `${d.pool.address}:${d.pass ? 1 : 0}:${d.lastBarTs || 0}`)
      .join("|");
    // Duplicate scans (same bar, same pass set) skip the chatty logging and
    // journal write, but NOT the spawn checks below: a candidate blocked
    // earlier in this bar (rent gate, TVL cap, no free slot) must be retried
    // once the blocker clears instead of waiting for the next bar.
    const duplicateScan = signature === this.lastScanSignature;
    if (duplicateScan) {
      log("scan tidak berubah (bar sama); log dijeda - pemeriksaan spawn tetap berjalan");
    } else {
      this.lastScanSignature = signature;
      log("scan kandidat...");
    log(
      `scan: listed=${res.totalListed} lolos tahap B=${res.stageBCount} deep-check=${res.evaluated.length} lolos gate=${res.candidates.length}`
    );
    journal({
      type: "scan",
      totalListed: res.totalListed,
      stageBCount: res.stageBCount,
      evaluated: res.evaluated.map((d) => ({
        pool: d.pool.address,
        name: d.pool.name || "",
        pass: d.pass,
        score: d.score,
        failures: d.failures,
        backtestPnlPct: d.backtest?.pnlPct,
        backtestExpandedPnlPct: d.backtestExpanded?.avgPnlPct,
        lastBarTs: d.lastBarTs,
        startStreak: this.startStreaks.get(d.pool.address)?.count ?? 0,
      })),
    });
    for (const d of res.evaluated) {
      const streak = this.startStreaks.get(d.pool.address)?.count ?? 0;
      log(
        `  ${d.pool.address} ${d.pool.name} pass=${d.pass} score=${Number(d.score).toFixed?.(1) ?? d.score} streak=${streak} ` +
          `bt=${d.backtest ? `${d.backtest.pnlPct.toFixed(2)}% fills=${d.backtest.fills}` : "n/a"} ` +
          `btX=${d.backtestExpanded ? `${d.backtestExpanded.avgPnlPct.toFixed(1)}%` : "n/a"} ${d.failures.join("; ")}`
      );
    }
    }
    const positionSol = cfg.autoPositionSol > 0 ? cfg.autoPositionSol : cfg.initialSol;
    const spawned = [];
    const slog = (...a) => {
      if (!duplicateScan) log(...a);
    };
    for (const cand of res.candidates) {
      const addr = cand.pool.address;
      if (this.runs.has(addr)) {
        slog(`  skip ${addr.slice(0, 6)} (sudah jalan)`);
        continue;
      }
      if (isBlacklisted(this.blacklist, addr)) {
        slog(`  skip ${addr.slice(0, 6)} (cooldown/blacklist)`);
        continue;
      }
      const requiredBars = Math.max(0, Math.floor(cfg.autoRequireStartBars));
      const streak = this.startStreaks.get(addr)?.count ?? 0;
      if (requiredBars > 1 && streak < requiredBars) {
        slog(`  tunggu ${addr.slice(0, 6)}: konfirmasi START baru ${streak}/${requiredBars} bar 5m`);
        continue;
      }
      // Position-size cap vs TVL. Fail-open in paper (learning funnel), but
      // fail-CLOSED in live: without a SOL price we cannot prove the size
      // is within the cap, so don't trade.
      const solPrice = cand.pool.solPriceUsd;
      if (LIVE && !(solPrice && cand.pool.tvl)) {
        slog(
          `  skip ${addr.slice(0, 6)}: harga SOL/TVL tidak tersedia - cap ukuran tidak bisa dibuktikan (fail-closed live)`
        );
        continue;
      }
      if (solPrice && cand.pool.tvl) {
        const posUsd = positionSol * solPrice;
        if (posUsd > (cfg.autoMaxPositionTvlPct / 100) * cand.pool.tvl) {
          slog(`  skip ${addr.slice(0, 6)}: posisi $${posUsd.toFixed(0)} > ${cfg.autoMaxPositionTvlPct}% TVL`);
          continue;
        }
      }
      if (cfg.autoSkipNonRefundable) {
        try {
          const gate = await this.checkNonRefundableGate(addr);
          if (!gate.ok) {
            slog(
              `  skip ${addr.slice(0, 6)}: non-refundable bin array belum ada ${JSON.stringify(gate.missingIndexes)} ` +
                `(~${gate.estimatedNonRefundableSol.toFixed(5)} SOL) active=${gate.activeId}`
            );
            if (!duplicateScan) {
              journal({
                type: "rent_gate_skip",
                pool: addr,
                mode: LIVE ? "LIVE" : "PAPER",
                activeId: gate.activeId,
                missingIndexes: gate.missingIndexes,
                estimatedNonRefundableSol: gate.estimatedNonRefundableSol,
              });
            }
            continue;
          }
        } catch (e) {
          slog(`  skip ${addr.slice(0, 6)}: rent gate check gagal (${e.message || e}) - fail-closed`);
          if (!duplicateScan) {
            journal({
              type: "rent_gate_skip",
              pool: addr,
              mode: LIVE ? "LIVE" : "PAPER",
              failClosed: true,
              error: String(e.message || e).slice(0, 200),
            });
          }
          continue;
        }
      }
      const run = this.spawnBot(cand);
      if (run) {
        spawned.push(run);
        this.startStreaks.delete(addr);
      }
      if (LIVE) break; // live: exactly one position, never preempted by a better score
    }
    if (spawned.length) {
      log(`spawned ${spawned.length} bot (${LIVE ? "LIVE" : "PAPER"}); total jalan=${this.runs.size}`);
    }
    return spawned;
  }

  async runLoop() {
    let lastScanAt = 0;
    while (!this.stopping) {
      // Top up: live scans only with an empty book (never while a position
      // runs); paper keeps scanning while slots are free so every passing
      // candidate gets a comparative paper run. Scans are paced by
      // AUTO_SCAN_INTERVAL_SEC regardless of how many slots are free.
      const shouldScan = LIVE ? this.runs.size === 0 : this.runs.size < cfg.autoMaxPaperPositions;
      const scanDue = lastScanAt === 0 || Date.now() - lastScanAt >= cfg.autoScanIntervalSec * 1000;
      if (shouldScan && scanDue) {
        lastScanAt = Date.now();
        try {
          await this.scanOnceAndMaybeStart();
        } catch (e) {
          log(`scan gagal: ${e.message || e}`);
          journal({ type: "scan_failed", error: String(e.message || e).slice(0, 300) });
        }
      }

      // Monitor each run independently; one pool stopping never affects the
      // others (paper), and in live mode there is only ever one run.
      for (const run of [...this.runs.values()]) {
        if (this.stopping) break;
        try {
          if (run.childExited) {
            await this.handleChildExit(run);
            continue;
          }
          const now = Date.now();
          if (run.lastRegimeAt === 0 || now - run.lastRegimeAt >= Math.max(5000, cfg.autoRegimeCheckSec * 1000)) {
            run.lastRegimeAt = now;
            await this.monitorTick(run);
            run.tickFailures = 0;
          }
        } catch (e) {
          // One run's failure must never take the supervisor (and its other
          // children) down with it: journal it, count it, and only stop
          // this run after repeated failures.
          run.tickFailures = (run.tickFailures || 0) + 1;
          log(`run ${run.poolAddr.slice(0, 6)} error (${run.tickFailures}/5): ${e.message || e}`);
          journal({
            type: "run_tick_failed",
            pool: run.poolAddr,
            failures: run.tickFailures,
            error: String(e.message || e).slice(0, 200),
          });
          if (run.tickFailures >= 5) {
            try {
              await this.stopRun(run, `run error berulang: ${String(e.message || e).slice(0, 120)}`);
            } catch (e2) {
              log(`stopRun untuk run error gagal: ${e2.message || e2}`);
              if (this.runs.get(run.poolAddr) === run) this.runs.delete(run.poolAddr);
            }
          }
        }
      }
      await this.sleepInterruptible(2000);
    }
  }

  async sleepInterruptible(ms) {
    const end = Date.now() + ms;
    while (!this.stopping && Date.now() < end) {
      await sleep(Math.min(1000, end - Date.now()));
    }
  }
}

async function main() {
  const argv = process.argv;
  const once = argv.includes("--once");
  fs.mkdirSync(stateDir, { recursive: true });

  if (LIVE) {
    console.log("=".repeat(72));
    console.log("AUTO MODE: LIVE - bot child AKAN mengirim transaksi sungguhan.");
    console.log(`wallet: ${loadKeypair(process.env.WALLET || "")?.publicKey.toBase58() || "(tidak ter-load)"}`);
    console.log("=".repeat(72));
  } else {
    console.log("[auto] mode PAPER (tidak ada transaksi). Live butuh AUTO_LIVE=1 + AUTO_CONFIRM_LIVE=1 + DRY_RUN=0.");
  }
  console.log(
    `[auto] strong-trend exit mode=${cfg.autoStrongTrendExitMode}` +
      (cfg.autoStrongTrendExitMode === "nav_guard"
        ? ` (giveback >= ${cfg.autoStrongTrendGivebackPct}% NAV awal atau NAV <= NAV awal)`
        : " (tren kuat 30m => langsung exit)")
  );

  const sup = new Supervisor();
  acquireLock();
  // Backstop: release the lock on every exit path (including process.exit
  // from the signal handler, which bypasses main's finally block).
  process.on("exit", () => releaseLock());

  // Dashboard follows the supervisor lifecycle: spawn it (read-only) and
  // let it stop itself once EVERY supervisor is down (--exit-when-idle).
  // If the other branch's supervisor already spawned one, this child exits
  // quietly on the busy port and the serving instance keeps running.
  if (cfg.autoDashboard) {
    try {
      const dash = spawn(process.execPath, ["src/dashboard.js", "--exit-when-idle"], {
        cwd: ROOT,
        stdio: "inherit",
      });
      sup.dashboardChild = dash;
      dash.on("error", (e) => log(`spawn dashboard gagal: ${e.message || e}`));
      dash.on("exit", (code, signal) => {
        if (code !== 0) log(`dashboard child berhenti code=${code} signal=${signal} (cek manual: npm run dashboard)`);
      });
      log("dashboard monitoring dijalankan bersama supervisor");
    } catch (e) {
      log(`spawn dashboard gagal: ${e.message || e}`);
    }
  }

  const onSignal = async () => {
    if (sup.stopping) {
      // A second signal (e.g. delivered to the whole process group, which
      // includes the bot child) must not cut the cleanup short: the first
      // handler invocation is already waiting for the child to exit.
      log("sinyal tambahan diterima saat shutdown; diabaikan sampai child keluar");
      return;
    }
    sup.stopping = true;
    log("sinyal berhenti diterima; meneruskan SIGINT ke semua bot child (posisi live DIBIARKAN terbuka, cek journal)");
    journal({ type: "supervisor_signal" });
    const children = [...sup.runs.values()].map((r) => r.child).filter(Boolean);
    for (const child of children) {
      try { child.kill("SIGINT"); } catch {}
    }
    await Promise.all(children.map((child) => sup.waitChildExit(child, 10_000)));
    // Children are down and their final output has been parsed; record each
    // in-flight session's summary before leaving (paper ends, live stays open).
    try {
      sup.journalShutdownSessions();
    } catch (e) {
      log(`jurnal shutdown sesi gagal: ${e.message || e}`);
    }
    releaseLock();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // tmux kill-session delivers SIGHUP to the pane process; without a handler
  // the supervisor died instantly and in-flight paper sessions were lost
  // without a stop record (observed 2026-12-15).
  process.on("SIGHUP", onSignal);

  try {
    if (once) {
      const res = await scanCandidates(sup.client, scannerCfg);
      console.log(`\nscan --once: listed=${res.totalListed} tahapB=${res.stageBCount} lolos gate=${res.candidates.length}`);
      for (const d of res.evaluated) {
        console.log(
          `${d.pool.address} ${d.pool.name} pass=${d.pass} score=${Number.isFinite(d.score) ? d.score.toFixed(1) : d.score} ` +
            `rej=${d.failures.join(" | ") || "-"}`
        );
      }
      journal({ type: "scan_once", totalListed: res.totalListed, stageBCount: res.stageBCount, passed: res.candidates.length });
      return;
    }
    if (LIVE && sup.owner) log(`wallet live ${sup.owner.publicKey.toBase58()}`);
    await sup.runLoop();
  } finally {
    releaseLock();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error("[auto] fatal:", e.message || e);
    releaseLock();
    process.exit(1);
  });
}

module.exports = { Supervisor, scannerCfg, LIVE };

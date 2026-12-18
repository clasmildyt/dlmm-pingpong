/**
 * 1-bin ping-pong market maker for Meteora DLMM.
 *
 * Reconstructed from the live bot on pool cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV
 * (wallet HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv, position 2vWm...).
 *
 * Every rebalance is a single Meteora instruction:
 *   rebalance_liquidity(remove 100% of the 1 bin, claim fees, add 100% at a new bin)
 * so the position is moved without swapping outside the pool and fees compound.
 *
 * This code is for research/education. A 1-bin strategy on a volatile memecoin
 * has severe adverse-selection risk. There is no profit guarantee.
 */
const BN = require("bn.js");
const path = require("path");
const { spawn } = require("child_process");
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  ComputeBudgetProgram,
} = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  AccountLayout,
} = require("@solana/spl-token");

const DLMM = require("@meteora-ag/dlmm");
const cfg = require("./config");
const { loadKeypair, loadState, saveState } = require("./wallet");
const { decide } = require("./strategy");
const { positionSides, shouldCompoundInPlace } = require("./position");
const { createPaperPosition, paperStep, applyPaperRebalance, formatPaper } = require("./paper");
const { parsePoolArg, promptForSessionPool } = require("./pool");
const {
  FAST_STOP_EXIT_CODE,
  RENT_REFUSE_EXIT_CODE,
} = require("./exitcodes");
const {
  createPriceBuffer,
  pushPrice,
  evaluateFastStop,
} = require("./faststop");
const {
  BIN_ARRAY_RENT_SOL,
  ArrayExistenceCache,
  missingArrayIndexes,
} = require("./binarray");
const { POSITION_RENT_SOL } = require("./pnl");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () =>
  new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }); // WIB clock
const log = (...a) => console.log(`[${ts()}]`, ...a);

const stateFile = cfg.stateFile;
let state = loadState(stateFile);
let stopping = false;
let lastTickActiveId = null;
// Fast-stop state: rolling price buffer from the watcher (no extra RPC),
// the side the position currently holds and when it started holding the token.
const priceBuffer = createPriceBuffer();
let currentSide = null;
let tokenEntryAtMs = null;
let tokenEntryPrice = null;
let fastStopReason = null;
// Bin-array rent guard: the reason a rebalance was refused (if any) and the
// cache of bin-array existence (read-only, TTL-based).
let rentRefuseReason = null;
const binArrayCache = new ArrayExistenceCache();

/** Connection used for the (rare) bin-array existence reads. */
function rentCheckConnection(connection, txConnection) {
  // The tx RPC is a dedicated endpoint (measured ~30 ms vs ~280 ms on the
  // public one) and these reads are rare, so prefer it.
  return txConnection || connection;
}

/**
 * Check whether the bins a move would occupy need a bin array that does not
 * exist yet. Returns null when the check is disabled or not needed.
 */
async function checkRentForBins({ connection, txConnection, poolPubkey, programId, bins }) {
  if (!cfg.autoRefuseArrayRent) return null;
  const conn = rentCheckConnection(connection, txConnection);
  try {
    return await missingArrayIndexes({
      conn,
      poolPubkey,
      programId,
      bins,
      cache: binArrayCache,
    });
  } catch (e) {
    // Fail-safe: if the check itself fails we must not pay rent unknowingly.
    log(`cek bin array gagal (${scrubSecrets(e.message || e)}) - diasumsikan butuh array baru (fail-safe)`);
    return {
      indexes: [],
      missing: [],
      needsNew: true,
      estimatedSol: BIN_ARRAY_RENT_SOL,
      checkFailed: true,
    };
  }
}

/** Record which side the position holds and when the token side started. */
function notePositionSide(side, nowMs = Date.now(), fillPrice = null) {
  if (side === currentSide) return;
  currentSide = side;
  if (side === "X") {
    tokenEntryAtMs = nowMs;
    tokenEntryPrice = Number.isFinite(fillPrice) && fillPrice > 0 ? fillPrice : null;
  }
}

// Second connection for the transaction path (simulate/build/send/confirm),
// when TX_RPC_URL is configured. Falls back to the main connection.
let txConnection = null;
// Free official Solana RPC as an extra broadcast/confirm endpoint (no key,
// same signature dedup makes parallel submission safe).
let fallbackConnection = null;

// Never write the state file during a dry run: it may point at someone else's
// position while the same STATE_FILE is used by a live bot.
function persist() {
  if (!cfg.dryRun) saveState(stateFile, state);
}

let sigintCount = 0;
process.on("SIGINT", () => {
  sigintCount++;
  if (sigintCount >= 2) {
    // Second Ctrl-C (e.g. stuck in a hanging RPC read): exit now instead of
    // waiting for the current action that may never return.
    log("SIGINT kedua diterima, keluar paksa");
    process.exit(130);
  }
  log("SIGINT received, stopping after current action... (Ctrl-C lagi untuk keluar paksa)");
  stopping = true;
});

function buildDeposit(dlmm, side, delta, amount, activeId = dlmm.lbPair.activeId) {
  const builder = DLMM.getLiquidityStrategyParameterBuilder(DLMM.StrategyType.Spot);
  const binStep = new BN(dlmm.lbPair.binStep);
  const active = new BN(activeId);
  const d = new BN(delta);

  if (side === "X") {
    const { base, delta: dx } = builder.findXParameters(amount, d, d, binStep, active);
    return {
      minDeltaId: d,
      maxDeltaId: d,
      x0: base,
      y0: new BN(0),
      deltaX: dx,
      deltaY: new BN(0),
      favorXInActiveBin: true,
    };
  }

  const { base, delta: dy } = builder.findYParameters(amount, d, d, active);
  return {
    minDeltaId: d,
    maxDeltaId: d,
    x0: new BN(0),
    y0: base,
    deltaX: new BN(0),
    deltaY: dy,
    favorXInActiveBin: false,
  };
}

function binPriceUi(dlmm, binId) {
  const rawPrice = DLMM.getPriceOfBinByBinId(binId, dlmm.lbPair.binStep).toNumber();
  const decX = dlmm.tokenX.mint.decimals;
  const decY = dlmm.tokenY.mint.decimals;
  return rawPrice * Math.pow(10, decX - decY); // token Y (SOL) per token X, UI units
}

function positionValueSol(dlmm, activeId, amountX, amountY) {
  const uiPrice = binPriceUi(dlmm, activeId);
  const decX = dlmm.tokenX.mint.decimals;
  const decY = dlmm.tokenY.mint.decimals;
  const x = Number(amountX.toString()) / Math.pow(10, decX);
  const y = Number(amountY.toString()) / Math.pow(10, decY);
  return x * uiPrice + y;
}

function formatPos(dlmm, activeId, binId, principalX, principalY, feeX, feeY) {
  const decX = dlmm.tokenX.mint.decimals;
  const decY = dlmm.tokenY.mint.decimals;
  const uiX = (v) => Number(v.toString()) / Math.pow(10, decX);
  const uiY = (v) => Number(v.toString()) / Math.pow(10, decY);
  const x = uiX(principalX);
  const y = uiY(principalY);
  const fx = uiX(feeX);
  const fy = uiY(feeY);
  const xLabel = dlmm.tokenX.publicKey.toBase58().slice(0, 4);
  const fees = fx > 0 || fy > 0 ? ` (fees x=${fx.toFixed(2)} y=${fy.toFixed(4)})` : "";
  const value = positionValueSol(dlmm, activeId, principalX.add(feeX), principalY.add(feeY));
  return `active=${activeId} bin=${binId} x=${x.toFixed(2)} ${xLabel} y=${y.toFixed(4)} SOL${fees} value=${value.toFixed(4)} SOL`;
}

async function confirmSignature(connection, sig, timeoutMs) {
  const conns = [
    ...new Set((Array.isArray(connection) ? connection : [connection]).filter(Boolean)),
  ];
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const conn of conns) {
      let failed = null;
      try {
        const { value } = await conn.getSignatureStatuses([sig], {
          searchTransactionHistory: false,
        });
        const status = value && value[0];
        if (status) {
          if (status.err) {
            failed = new Error(`tx ${sig} failed: ${JSON.stringify(status.err)}`);
          } else if (
            status.confirmationStatus === "confirmed" ||
            status.confirmationStatus === "finalized"
          ) {
            return status;
          }
        }
      } catch {
        // Ignore per-endpoint RPC errors; another endpoint (or the next
        // poll) may still report the signature.
      }
      if (failed) throw failed;
    }
    await sleep(400);
  }
  throw new Error(`tx ${sig} confirmation timeout`);
}

// Strip RPC credentials (full URL and any api-key value) from error text
// before it reaches the log.
function scrubSecrets(text) {
  let out = String(text);
  for (const url of [cfg.txRpcUrl, cfg.rpcUrl]) {
    if (!url) continue;
    out = out.split(url).join("***");
    const key = url.split("api-key=")[1];
    if (key) out = out.split(key).join("***");
  }
  return out;
}

// Broadcast the same signed transaction through all configured RPCs and take
// whichever send returns first. Every submission carries the identical
// signature, so a double landing is impossible (Solana dedups by signature);
// this only buys propagation redundancy if one endpoint silently drops the
// transaction or throttles sends (Helius Free RPC sendTransaction is 1/sec).
async function sendTransaction(raw, endpoints) {
  const opts = { skipPreflight: true, maxRetries: 3 };
  const conns = [...new Set((Array.isArray(endpoints) ? endpoints : [endpoints]).filter(Boolean))];
  if (!conns.length) throw new Error("sendTransaction: no rpc endpoints configured");
  if (conns.length === 1) return conns[0].sendRawTransaction(raw, opts);
  const attempts = conns.map((conn) => conn.sendRawTransaction(raw, opts));
  attempts.forEach((p) => p.catch(() => {}));
  try {
    return await Promise.any(attempts);
  } catch (e) {
    const msgs = (e.errors || []).map((x) => String((x && x.message) || x)).join("; ");
    throw new Error(`send failed on all rpcs: ${scrubSecrets(msgs)}`);
  }
}

// Raw balance of a token sitting idle in the wallet ATA (fees claimed by
// earlier withdraws on the opposite side plus rounding leftovers). Returns 0
// when the ATA does not exist or cannot be read.
async function readIdleTokenBalance(conn, mint, ownerPubkey, tokenProgram) {
  try {
    const ata = getAssociatedTokenAddressSync(mint, ownerPubkey, false, tokenProgram);
    try {
      const bal = await conn.getTokenAccountBalance(ata);
      return new BN(bal.value.amount);
    } catch {
      // Some public endpoints block getTokenAccountBalance (indexer-only);
      // fall back to decoding the token account directly.
      const info = await conn.getAccountInfo(ata);
      if (!info) return new BN(0);
      return new BN(AccountLayout.decode(info.data).amount.toString());
    }
  } catch {
    return new BN(0);
  }
}

// The compute-unit simulation inside DLMM.rebalancePosition() only simulates
// the rebalance instruction (after a compute-budget instruction), and the SDK
// swallows its error and falls back to a fixed CU limit. These two errors are
// deterministic and mean the transaction would fail on-chain:
//   6004 ExceededBinSlippageTolerance (active bin moved too far)
//   6003 ExceededAmountSlippageTolerance (withdraw amounts changed)
//   1    Token transfer failed (deposit exceeds the amount withdrawn)
function isFatalSimulationError(err) {
  if (!err || !Array.isArray(err.InstructionError)) return false;
  const [ixIndex, detail] = err.InstructionError;
  if (ixIndex !== 1 || !detail || typeof detail !== "object") return false;
  return detail.Custom === 6003 || detail.Custom === 6004 || detail.Custom === 1;
}

// Never log credentials embedded in an RPC URL (e.g. ?api-key=...).
function redactRpcUrl(url) {
  try {
    const u = new URL(url);
    if (u.search) u.search = "?***";
    return u.toString();
  } catch {
    return "(invalid rpc url)";
  }
}

// Run fn() with the DLMM SDK's provider pointed at conn, then restore. The SDK
// routes its simulation/build reads through program.provider.connection, so
// this directs those calls (and the CU simulation) onto the tx RPC while the
// bot's own reads/watcher keep using the main RPC.
async function withProviderConnection(dlmm, conn, fn) {
  if (!conn || !dlmm.program || !dlmm.program.provider) return fn();
  const provider = dlmm.program.provider;
  const original = provider.connection;
  if (original === conn) return fn();
  provider.connection = conn;
  try {
    return await fn();
  } finally {
    provider.connection = original;
  }
}

async function ensureAtas(connection, owner, dlmm) {
  const ixs = [];
  const pairs = [
    [dlmm.tokenX.publicKey, dlmm.tokenX.owner],
    [dlmm.tokenY.publicKey, dlmm.tokenY.owner],
  ];
  for (const [mint, programId] of pairs) {
    const ata = getAssociatedTokenAddressSync(mint, owner.publicKey, false, programId);
    const info = await connection.getAccountInfo(ata);
    if (!info) {
      log(`creating ATA ${ata.toBase58()} for mint ${mint.toBase58()}`);
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner.publicKey,
          ata,
          owner.publicKey,
          mint,
          programId
        )
      );
    }
  }
  if (!ixs.length) return;
  const tx = new Transaction().add(...ixs);
  tx.feePayer = owner.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash("processed")).blockhash;
  tx.sign(owner);
  try {
    const sig = await sendTransaction(tx.serialize(), [connection, fallbackConnection]);
    log(`creating ATAs tx sent ${sig}`);
    await confirmSignature([connection, fallbackConnection], sig, cfg.confirmTimeoutMs);
    log(`ATAs ready (${sig})`);
  } catch (e) {
    // Non-fatal: the SDK adds ATA-creation instructions to the first
    // rebalance build if they are still missing, so a dropped ATA tx must
    // not kill an otherwise healthy start.
    log(
      `ATA creation tidak terkonfirmasi (${scrubSecrets(e.message || e)}); lanjut - ` +
        `SDK akan membuat ATA saat rebalance pertama bila perlu`
    );
  }
}

/**
 * Run a signing child (exit.js / swap.js) for the manual-session shutdown,
 * with a hard timeout so a hung RPC/confirm cannot trap the operator.
 * Stdio is inherited: the child's own logs are the session record.
 */
function runManualChild(args, label, timeoutMs = 180_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: path.resolve(__dirname, ".."),
      stdio: "inherit",
    });
    const timer = setTimeout(() => {
      log(`PERINGATAN: ${label} timeout ${timeoutMs}ms, membunuh proses; cek manual!`);
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    let settled = false;
    const done = (c) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(c);
    };
    child.on("exit", (c) => done(c ?? 1));
    child.on("error", () => done(1));
  });
}

/**
 * Manual session end-of-life: a manual run is one-shot - pool in, bot works,
 * and when a terminal strategy event (fast stop / rent refusal) ends the
 * session the bot closes the position itself (exit.js, then the leftover
 * swap) BEFORE exiting. There is no supervisor in manual mode to do it.
 * Only invoked for strategy-terminal stops; operator aborts (SIGINT) and
 * safety stops (owner mismatch, multi-bin) deliberately leave the position
 * resting untouched.
 */
async function closePositionBeforeManualExit({ poolAddr, positionPubkey }) {
  const exitCode = await runManualChild(
    ["src/exit.js", `--pool=${poolAddr}`, `--position=${positionPubkey.toBase58()}`, "--yes"],
    "exit posisi (manual)"
  );
  log(`exit posisi manual selesai code=${exitCode}`);
  if (exitCode === 0 && cfg.autoSwapAfterExit) {
    const swapCode = await runManualChild(["src/swap.js", `--pool=${poolAddr}`, "--yes"], "swap token sisa (manual)");
    log(
      `swap token sisa manual selesai code=${swapCode}` +
        (swapCode !== 0 ? " (token kemungkinan tetap di ATA; swap manual bila perlu)" : "")
    );
  }
}

async function createPosition(connection, owner, poolPubkey) {
  const bal = await connection.getBalance(owner.publicKey);
  // The creation tx also funds the position account's rent-exempt minimum
  // (minimum-size account for our 1-bin positions; refundable on close) on
  // top of the deposit, so itemize it instead of relying on MIN_WALLET_SOL
  // to cover it implicitly.
  const needed = cfg.initialSol * 1e9 + POSITION_RENT_SOL * 1e9 + cfg.minWalletSol * 1e9;
  if (bal < needed) {
    throw new Error(
      `wallet has ${(bal / 1e9).toFixed(4)} SOL, need at least ${(needed / 1e9).toFixed(4)} ` +
        `(INITIAL_SOL + rent posisi ${POSITION_RENT_SOL} + MIN_WALLET_SOL)`
    );
  }

  // Use a wrapping-enabled instance so the SDK creates ATAs, wraps the initial
  // SOL and closes the wSOL account after the add-liquidity.
  const wrapping = await DLMM.create(connection, poolPubkey);
  await wrapping.refetchStates();
  const active = wrapping.lbPair.activeId;
  const positionKp = Keypair.generate();
  const amountY = new BN(Math.floor(cfg.initialSol * 1e9));

  log(
    `creating position ${positionKp.publicKey.toBase58()} at bin ${active - 1} with ${cfg.initialSol} SOL`
  );

  const tx = await wrapping.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: positionKp.publicKey,
    totalXAmount: new BN(0),
    totalYAmount: amountY,
    strategy: {
      minBinId: active - 1,
      maxBinId: active - 1,
      strategyType: DLMM.StrategyType.Spot,
    },
    user: owner.publicKey,
    slippage: 1,
  });

  // Bin-array rent guard (entry): creating a position in an array that does
  // not exist yet would pay 0.0264298 SOL of NON-refundable rent. The SDK's
  // strategy path does not auto-create arrays (the tx would just fail), so we
  // check first and refuse instead of paying.
  if (cfg.autoRefuseArrayRent) {
    const check = await checkRentForBins({
      connection,
      txConnection: null,
      poolPubkey,
      programId: wrapping.program.programId,
      bins: [active - 1],
    });
    if (check && check.needsNew) {
      const err = new Error(
        `rent refused: entry butuh bin array baru (index ${check.missing.join(",") || "?"}, ` +
          `~${check.estimatedSol.toFixed(5)} SOL non-refundable)`
      );
      err.rentRefused = true;
      err.rentReason = err.message;
      throw err;
    }
  }

  tx.partialSign(owner, positionKp);
  const sig = await sendTransaction(tx.serialize(), [connection, fallbackConnection]);
  try {
    await confirmSignature([connection, fallbackConnection], sig, cfg.confirmTimeoutMs);
  } catch (e) {
    const info = await connection.getAccountInfo(positionKp.publicKey);
    if (!info) throw e;
    log(`tx ${sig} tidak terkonfirmasi lewat polling, tapi akun posisi ada - lanjut`);
  }
  log(`position created (${sig})`);

  state.position = positionKp.publicKey.toBase58();
  state.pool = poolPubkey.toBase58();
  state.lastActionActiveId = active;
  state.createdAt = Date.now();
  state.rebalanceTimes = [];
  persist();

  return positionKp.publicKey;
}

async function tick(connection, owner, dlmm, positionPubkey) {
  await dlmm.refetchStates();
  const activeId = dlmm.lbPair.activeId;
  const previousTickActiveId = lastTickActiveId;
  lastTickActiveId = activeId;

  let pos;
  try {
    pos = await dlmm.getPosition(positionPubkey);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    if (msg.includes("not found") || msg.includes("could not find")) {
      log(`position account ${positionPubkey.toBase58()} no longer exists, stopping`);
      stopping = true;
      return "stop";
    }
    throw e;
  }
  if (!pos || !pos.positionData) throw new Error("position not found");
  if (owner && !pos.positionData.owner.equals(owner.publicKey)) {
    log(
      `position owner is ${pos.positionData.owner.toBase58()}, not our wallet ${owner.publicKey.toBase58()}, stopping`
    );
    stopping = true;
    return "stop";
  }

  const bins = pos.positionData.positionBinData.filter(
    (b) =>
      b.positionXAmount !== "0" ||
      b.positionYAmount !== "0" ||
      b.positionFeeXAmount !== "0" ||
      b.positionFeeYAmount !== "0"
  );

  if (!bins.length) {
    log("position has no liquidity left, stopping");
    stopping = true;
    return "stop";
  }
  if (bins.length > 1) {
    log(`expected a single-bin position, found ${bins.length} bins with liquidity, stopping`);
    stopping = true;
    return "stop";
  }

  const bin = bins[0];
  const binId = bin.binId;
  const principalX = new BN(bin.positionXAmount);
  const principalY = new BN(bin.positionYAmount);
  const feeX = new BN(bin.positionFeeXAmount);
  const feeY = new BN(bin.positionFeeYAmount);
  const amountX = principalX.add(feeX);
  const amountY = principalY.add(feeY);

  log(formatPos(dlmm, activeId, binId, principalX, principalY, feeX, feeY));

  const sides = positionSides({
    principalX,
    principalY,
    feeX,
    feeY,
    valueX: positionValueSol(dlmm, activeId, principalX, new BN(0)),
    valueY: positionValueSol(dlmm, activeId, new BN(0), principalY),
  });
  // Fast-stop bookkeeping: when the position starts holding the token, the
  // position's own bin price is the fill reference.
  notePositionSide(sides.side, Date.now(), sides.side === "X" ? binPriceUi(dlmm, binId) : null);
  if (sides.ignored) {
    log(
      `side ${sides.side}: ignoring ${sides.ignored.kind} ${sides.ignored.side} for the decision`
    );
  }

  if (cfg.maxPositionSol > 0) {
    const value = positionValueSol(dlmm, activeId, amountX, amountY);
    if (value > cfg.maxPositionSol) {
      log(`position value ${value.toFixed(4)} SOL exceeds MAX_POSITION_SOL=${cfg.maxPositionSol}, stopping`);
      stopping = true;
      return "stop";
    }
  }

  let decision = decide({
    activeId,
    binId,
    amountX: sides.amountX,
    amountY: sides.amountY,
  });

  // Compound-in-place: resting exactly at target but material same-side fees
  // are still unclaimed in the position (e.g. a SOL bid just filled to token
  // and now rests as an ask at active+1 holding accrued token fees). A
  // self-rebalance at the same bin folds them into principal so they sell
  // with the position instead of emerging later as idle wallet fees. Only
  // fires once price has settled at this active bin for a tick (see
  // shouldCompoundInPlace thresholds/cooldown).
  if (decision.action !== "rebalance" && decision.reason === "position already at target bin") {
    const feeSide = decision.side === "X" ? feeX : feeY;
    const feeSideSol =
      decision.side === "X"
        ? positionValueSol(dlmm, activeId, feeSide, new BN(0))
        : positionValueSol(dlmm, activeId, new BN(0), feeSide);
    if (
      shouldCompoundInPlace({
        atRestingTarget: true,
        activePaused: previousTickActiveId === activeId,
        feeSideSol,
        positionValueSol: positionValueSol(dlmm, activeId, amountX, amountY),
        binId,
        lastCompoundBinId: state.lastCompoundBinId ?? null,
        lastCompoundAtMs: state.lastCompoundAt ?? 0,
        nowMs: Date.now(),
      })
    ) {
      decision = {
        action: "rebalance",
        side: decision.side,
        delta: decision.delta,
        targetBin: decision.targetBin,
        amount: decision.side === "X" ? sides.amountX : sides.amountY,
        reason: "compound fees at resting bin",
      };
      log(
        `compound in place: same-side fee ${feeSideSol.toFixed(6)} SOL ` +
          `at resting bin ${binId}, self-rebalancing`
      );
    }
  }

  if (decision.action !== "rebalance") {
    log(`no action: ${decision.reason}`);
    // Resting at active±1 (or waiting at the active bin): the watcher triggers
    // the next full tick on the next active-bin change, with the periodic
    // safety refresh as a backstop.
    return "none";
  }

  // rate limit
  const now = Date.now();
  state.rebalanceTimes = (state.rebalanceTimes || []).filter((t) => now - t < 3600_000);
  if (state.rebalanceTimes.length >= cfg.maxRebalancesPerHour) {
    log(`rate limit: ${state.rebalanceTimes.length} rebalances in the last hour, waiting`);
    return "none";
  }

  log(
    `rebalance: hold ${decision.side}, delta ${decision.delta > 0 ? "+" : ""}${decision.delta} ` +
      `(target ${decision.targetBin}), ${decision.reason}`
  );

  const dryKey = `${activeId}:${decision.side}:${decision.targetBin}:${decision.delta}`;
  if (cfg.dryRun && state.dryRunKey === dryKey) {
    log("DRY_RUN=1, this target was already simulated; waiting for the active bin to change");
    return "none";
  }

  // Rent-refuse "hold": don't redo the expensive simulation+build on every
  // tick while stuck at the array boundary; re-attempt at most once a minute
  // (the previous build already proved this move needs a new array).
  if (
    cfg.autoRefuseArrayRent &&
    cfg.autoRentRefuseAction === "hold" &&
    state.lastRentHoldAt &&
    now - state.lastRentHoldAt < 60_000
  ) {
    return "none";
  }

  // Sweep idle wallet balance of the deposit token into this deposit so all
  // claimed fees compound: same-side fees already ride along in
  // decision.amount, and this adds opposite-side fees claimed by earlier
  // withdraws (they land in the wallet ATA, never in the position) plus
  // rounding leftovers. The withdraw in the same transaction tops the ATA up
  // to at least the deposit amount, so the sweep is always covered on-chain.
  // Only the token ATA is swept - native SOL stays reserved for fees/rent.
  let depositAmount = decision.amount;
  if (owner) {
    const depositToken = decision.side === "X" ? dlmm.tokenX : dlmm.tokenY;
    const idle = await readIdleTokenBalance(
      txConnection || connection,
      depositToken.publicKey,
      owner.publicKey,
      depositToken.owner
    );
    if (idle.gtn(0)) {
      depositAmount = decision.amount.add(idle);
      log(
        `sweeping idle ${decision.side} from wallet into deposit: ` +
          `${idle.toString()} raw (deposit ${decision.amount.toString()} -> ${depositAmount.toString()})`
      );
    }
  }

  const withdraws = [
    { minBinId: new BN(binId), maxBinId: new BN(binId), bps: new BN(10000) },
  ];

  const simulate = async (params) =>
    withProviderConnection(dlmm, txConnection, () =>
      dlmm.simulateRebalancePosition(
        positionPubkey,
        pos.positionData,
        true, // claim fee
        false, // claim reward (observed bot never claimed rewards)
        [params],
        withdraws
      )
    );

  // The simulator re-reads the pair and may see a different active bin than the
  // tick. Spot deposit params are price-sensitive, so building them for the
  // stale active bin can make the deposit exceed the amount withdrawn (token
  // transfer fails with "insufficient funds"). Rebuild for the active bin the
  // transaction will actually use, and skip if the bin is still moving.
  let deposit = buildDeposit(dlmm, decision.side, decision.delta, depositAmount, activeId);
  let sim = await simulate(deposit);
  let simActive = sim.rebalancePosition.lbPair.activeId;
  if (simActive !== activeId) {
    log(`active moved during simulation (${activeId} -> ${simActive}), rebuilding deposit`);
    deposit = buildDeposit(dlmm, decision.side, decision.delta, depositAmount, simActive);
    sim = await simulate(deposit);
    const nextActive = sim.rebalancePosition.lbPair.activeId;
    if (nextActive !== simActive) {
      log(`active still moving (${simActive} -> ${nextActive}), skipping this attempt`);
      return "followup";
    }
    simActive = nextActive;
  }

  const r = sim.simulationResult;
  log(
    `sim: active=${simActive} target=${simActive + decision.delta} ` +
      `deposit x=${r.amountXDeposited.toString()} y=${r.amountYDeposited.toString()} | ` +
      `leftover after deposit x=${r.actualAmountXWithdrawn.toString()} y=${r.actualAmountYWithdrawn.toString()} | ` +
      `deposit param x0=${deposit.x0.toString()} y0=${deposit.y0.toString()}`
  );

  if (cfg.dryRun) {
    state.dryRunKey = dryKey;
    log("DRY_RUN=1, transaction not sent");
    state.lastActionActiveId = simActive;
    state.lastActionAt = now;
    if (decision.reason === "compound fees at resting bin") {
      state.lastCompoundAt = now;
      state.lastCompoundBinId = binId;
    }
    persist();
    return "rebalance";
  }

  const simConn = txConnection || connection;
  simConn.lastSimulationError = null;
  const buildStarted = Date.now();
  connection.cacheAccounts = true;
  if (txConnection && txConnection !== connection) txConnection.cacheAccounts = true;
  let built;
  try {
    built = await withProviderConnection(dlmm, txConnection, () =>
      dlmm.rebalancePosition(
        sim,
        new BN(cfg.maxActiveBinSlippage),
        owner.publicKey,
        cfg.slippagePct
      )
    );
  } finally {
    connection.cacheAccounts = false;
    if (txConnection && txConnection !== connection) txConnection.cacheAccounts = false;
  }
  const { initBinArrayInstructions, rebalancePositionInstruction } = built;
  if (initBinArrayInstructions.length) {
    // New bin arrays cost rent (~0.02643 SOL each on-chain) that Meteora's
    // cost breakdown treats as non-refundable. Surface it in the log so a
    // trailing session's rent spend is visible instead of silent.
    const rentSol = initBinArrayInstructions.length * BIN_ARRAY_RENT_SOL;
    log(
      `init bin array x${initBinArrayInstructions.length} (rent ~${rentSol.toFixed(5)} SOL, non-refundable)`
    );
    if (cfg.autoRefuseArrayRent) {
      // The SDK already told us exactly which arrays would have to be created
      // (no extra RPC, no extra latency: this is the result of the build we
      // were going to do anyway). Paying is optional for us but the rent is
      // permanent (close_bin_array requires the pool admin), so refuse.
      if (cfg.autoRentRefuseAction === "hold") {
        state.lastRentHoldAt = Date.now();
        log(
          `RENT HOLD: ${rentSol.toFixed(5)} SOL non-refundable - rebalance dibatalkan, ` +
            `posisi ditahan (tidak ada tx dikirim)`
        );
        return "none";
      }
      rentRefuseReason =
        `rebalance butuh bin array baru (rent ~${rentSol.toFixed(5)} SOL non-refundable, ` +
        `tidak bisa dikembalikan oleh LP)`;
      log(`RENT REFUSED: ${rentRefuseReason} - rebalance dibatalkan, tidak ada tx dikirim`);
      return "rent_refused";
    }
  }
  const buildMs = Date.now() - buildStarted;
  if (buildMs > 2000) log(`tx build took ${buildMs}ms`);

  if (isFatalSimulationError(simConn.lastSimulationError)) {
    log(
      `not sending: compute-unit simulation failed (${JSON.stringify(simConn.lastSimulationError)}); will retry`
    );
    return "followup";
  }

  const ixs = [...initBinArrayInstructions, ...rebalancePositionInstruction];
  if (cfg.priorityFeeMicroLamports > 0) {
    ixs.unshift(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: cfg.priorityFeeMicroLamports,
      })
    );
  }

  const sender = txConnection || connection;
  const { blockhash } = await sender.getLatestBlockhash("processed");
  const tx = new Transaction({ feePayer: owner.publicKey, recentBlockhash: blockhash });
  tx.add(...ixs);
  tx.sign(owner);

  const sig = await sendTransaction(tx.serialize(), [sender, connection, fallbackConnection]);
  log(`sent ${sig}`);
  // Count sent attempts (not only confirmed ones) so a stream of failures
  // cannot drain the wallet through fees.
  state.rebalanceTimes.push(now);
  persist();

  try {
    await confirmSignature([sender, connection, fallbackConnection], sig, cfg.confirmTimeoutMs);
    log(`confirmed ${sig}`);
    state.lastActionActiveId = simActive;
    state.lastActionAt = now;
    if (decision.reason === "compound fees at resting bin") {
      state.lastCompoundAt = now;
      state.lastCompoundBinId = binId;
    }
    persist();
  } catch (e) {
    log(scrubSecrets(String(e)));
    // The position may or may not have moved; the next tick re-reads it anyway.
  }
  return "rebalance";
}

async function paperFeeRate(dlmm) {
  if (cfg.paperFeePct > 0) return cfg.paperFeePct;
  try {
    const dyn = Number(await dlmm.getDynamicFee());
    const info = await dlmm.getFeeInfo();
    const protocol = Number(info.protocolFeePercentage || 0) / 100;
    if (Number.isFinite(dyn) && dyn > 0) {
      // getDynamicFee() is a percentage (e.g. 2.018 = 2.018%).
      return (dyn / 100) * (1 - protocol);
    }
  } catch (e) {
    log(`paper fee lookup failed, using 0: ${scrubSecrets(e.message || e)}`);
  }
  return 0;
}

// Fee inputs for the paper model: volume traded through our bin since the
// last tick (valued in SOL) and our share of that bin's liquidity. Only
// meaningful while our bin IS the active bin, so we only fetch the active
// bin's amounts then (fail-safe: any error means zero accrual this tick).
// Volume is approximated from the change in the bin's token-X amount since
// the previous tick, valued at the bin price; liquidity adds/removes by
// other LPs between ticks can contaminate it slightly. Our hypothetical
// share uses our position value over (bin total + our value), as if our
// virtual position were deposited into the bin.
async function paperBinFeeInputs(dlmm, paper, activeId) {
  const zero = { volumeThroughBinSol: 0, ourShare: 0 };
  if (activeId !== paper.binId) {
    paper.lastBinSnapshot = null;
    return zero;
  }
  try {
    const bin = await dlmm.getActiveBin();
    if (!bin || bin.binId !== paper.binId) {
      paper.lastBinSnapshot = null;
      return zero;
    }
    const decX = dlmm.tokenX.mint.decimals;
    const decY = dlmm.tokenY.mint.decimals;
    const xAmt = Number(bin.xAmount.toString()) / Math.pow(10, decX);
    const yAmt = Number(bin.yAmount.toString()) / Math.pow(10, decY);
    const px = binPriceUi(dlmm, paper.binId);
    const prev = paper.lastBinSnapshot;
    const volumeThroughBinSol =
      prev && prev.binId === paper.binId ? Math.abs(xAmt - prev.xAmt) * px : 0;
    const binTotalValue = xAmt * px + yAmt; // tokenY is SOL in this bot's convention
    const ourValue = paper.side === "X" ? paper.token * px : paper.sol;
    const denom = binTotalValue + ourValue;
    const ourShare = denom > 0 ? Math.min(1, Math.max(0, ourValue / denom)) : 0;
    paper.lastBinSnapshot = { binId: paper.binId, xAmt, yAmt };
    return { volumeThroughBinSol, ourShare };
  } catch {
    paper.lastBinSnapshot = null;
    return zero;
  }
}

async function paperTick(dlmm, paper, { connection, txConnection } = {}) {
  const prevActiveId = lastTickActiveId;
  await dlmm.refetchStates();
  const activeId = dlmm.lbPair.activeId;
  lastTickActiveId = activeId;

  const feePct = await paperFeeRate(dlmm);
  const priceOfBin = (binId) => binPriceUi(dlmm, binId);
  const feeInputs = await paperBinFeeInputs(dlmm, paper, activeId);

  // Step 1 - apply the fills and compute the decision, but do NOT move the
  // position yet. The rent guard must see the EXACT target that would be
  // used, and a fill can change the held side (and therefore the target).
  const { fill, decision, value, activePrice } = paperStep(paper, {
    activeId,
    prevActiveId,
    priceOfBin,
    feePct,
    volumeThroughBinSol: feeInputs.volumeThroughBinSol,
    ourShare: feeInputs.ourShare,
    allowRebalance: false,
  });

  // Step 2 - bin-array rent guard on that exact target.
  let rentCheck = null;
  if (cfg.autoRefuseArrayRent && decision.action === "rebalance") {
    rentCheck = await checkRentForBins({
      connection,
      txConnection,
      poolPubkey: dlmm.pubkey,
      programId: dlmm.program.programId,
      bins: [decision.targetBin],
    });
  }
  const refuseMove = Boolean(rentCheck && rentCheck.needsNew);
  const plannedTarget = decision.action === "rebalance" ? decision.targetBin : null;

  // Step 3 - move the position unless the guard stopped it.
  if (decision.action === "rebalance" && !refuseMove) applyPaperRebalance(paper, decision, priceOfBin);

  const now = Date.now();
  // Fast-stop bookkeeping: the token side starts at the fill, and the fill
  // price is the reference for the adverse-move window.
  notePositionSide(paper.side, now, fill && fill.to === "X" ? fill.price : null);
  const changed = paper.lastActiveId !== activeId;
  const due = cfg.paperLogMs <= 0 || now - paper.lastLogAt >= cfg.paperLogMs;
  if (fill || decision.action === "rebalance" || changed || due) {
    if (fill) {
      log(
        `PAPER fill ${fill.from}->${fill.to} at bin ${fill.binId} ` +
          `price=${fill.price.toExponential(4)} fee~${fill.feeSol.toFixed(6)} SOL`
      );
    }
    log(formatPaper(paper, value, activeId, activePrice));
    if (refuseMove) {
      const rentSol = rentCheck.estimatedSol;
      if (cfg.autoRentRefuseAction === "hold") {
        if (!paper.lastRentHoldLogAt || now - paper.lastRentHoldLogAt >= 60_000) {
          log(
            `RENT HOLD: rebalance ke bin ${plannedTarget} butuh bin array baru ` +
              `(~${rentSol.toFixed(5)} SOL non-refundable) - posisi ditahan, tanpa rebalance`
          );
          paper.lastRentHoldLogAt = now;
        }
      } else {
        rentRefuseReason =
          `rebalance ke bin ${plannedTarget} butuh bin array baru ` +
          `(~${rentSol.toFixed(5)} SOL non-refundable, tidak bisa dikembalikan oleh LP)`;
        log(`RENT REFUSED: ${rentRefuseReason} - rebalance dibatalkan, tidak ada tx dikirim`);
        paper.lastActiveId = activeId;
        return "rent_refused";
      }
    } else if (decision.action === "rebalance") {
      log(
        `PAPER rebalance: hold ${decision.side}, delta ${decision.delta > 0 ? "+" : ""}${decision.delta} ` +
          `(target ${decision.targetBin}), ${decision.reason}`
      );
    } else {
      log(`PAPER no action: ${decision.reason}`);
    }
    paper.lastLogAt = now;
  }
  paper.lastActiveId = activeId;
  return decision.action;
}

async function main() {
  // Interactive pool selection for `npm start`: prompt (TTY only, not --once)
  // with the .env pool as default. Session-only - .env is never rewritten.
  let sessionPool = cfg.pool;
  // Manual one-shot session (launcher `m` / BOT_MODE=manual): when a terminal
  // strategy event ends the run, this process closes the position itself and
  // only then exits (see closePositionBeforeManualExit).
  const manualSession = cfg.botMode === "manual";
  let poolChanged = false;
  let positionPoolMismatch = false;
  try {
    const resolved = await promptForSessionPool({
      currentPool: cfg.pool,
      poolArg: parsePoolArg(process.argv),
      once: cfg.once,
      promptEnabled: cfg.poolPrompt,
    });
    sessionPool = resolved.pool;
    poolChanged = resolved.changed;
    if (resolved.source === "prompt") log(`pool (dari prompt): ${sessionPool}`);
    else if (resolved.source === "--pool") log(`pool (dari --pool): ${sessionPool}`);
    if (poolChanged) log(`pool berbeda dari .env: ${sessionPool}`);
    positionPoolMismatch = state.pool ? sessionPool !== state.pool : poolChanged;
    if (positionPoolMismatch && state.position) {
      log("posisi tersimpan dari pool lain diabaikan untuk sesi ini");
    }
  } catch (e) {
    if (e && e.code === "POOL_PROMPT_CANCELLED") {
      log("prompt pool dibatalkan, keluar");
      process.exit(130);
    }
    throw e;
  }

  if (!cfg.wallet) {
    if (!cfg.dryRun) throw new Error("WALLET is required for live mode (set WALLET atau DRY_RUN=1)");
    log("no WALLET set: dry-run only (simulasi paper bila tidak ada POSITION)");
  }

  const owner = loadKeypair(cfg.wallet);
  const connection = new Connection(cfg.rpcUrl, "confirmed");

  // Accounts whose existence the SDK re-checks on every rebalance build (ATAs,
  // bin-array bitmap, bin arrays). They are permanent once created, so cache
  // positive checks while a transaction is being built (see patchConnection).
  const accountCache = new Map();
  const ACCOUNT_CACHE_MS = 10 * 60_000; // ATAs, bitmap and bin arrays never disappear
  const cached = (pubkey) => {
    const hit = accountCache.get(pubkey.toBase58());
    if (!hit) return undefined;
    if (Date.now() - hit.at > ACCOUNT_CACHE_MS) {
      accountCache.delete(pubkey.toBase58());
      return undefined;
    }
    return hit.value;
  };

  // Patch a Connection with simulateTransaction recording/guard, chunked
  // getMultipleAccountsInfo, and the build-time existence cache. Applied to
  // the read RPC (chunk 10: some public endpoints cap requests there) and,
  // when TX_RPC_URL is set, to the tx RPC (chunk 100).
  const patchConnection = (conn, chunkSize) => {
    // Record the result of every simulateTransaction call. The DLMM SDK uses one
    // internally for compute-unit estimation; tick() checks it so a transaction
    // that is already known to fail (6004 or a deposit larger than the withdraw)
    // is not sent and charged. A slow RPC can take many seconds for this
    // simulation, during which the active bin moves; cap the wait and fall back
    // to a fixed compute-unit limit so the send window stays short.
    const SIM_ESTIMATE_TIMEOUT_MS = 1500;
    const origSimulateTransaction = conn.simulateTransaction.bind(conn);
    conn.simulateTransaction = async (...args) => {
      const started = Date.now();
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SIM_ESTIMATE_TIMEOUT_MS);
      });
      const res = await Promise.race([origSimulateTransaction(...args), timeout]);
      clearTimeout(timer);
      if (res === null) {
        conn.lastSimulationError = "timeout";
        log(
          `compute-unit simulation timed out after ${Date.now() - started}ms, using a fixed limit`
        );
        return {
          context: { slot: 0 },
          value: { err: null, logs: [], accounts: null, unitsConsumed: 600000, returnData: null },
        };
      }
      const simErr = res && res.value ? res.value.err : null;
      conn.lastSimulationError = simErr;
      if (isFatalSimulationError(simErr)) {
        // Return a successful estimate so the SDK does not print its stack trace;
        // tick() will skip sending because lastSimulationError is fatal.
        return {
          context: res.context,
          value: {
            err: null,
            logs: (res.value && res.value.logs) || [],
            accounts: null,
            unitsConsumed: 600000,
            returnData: null,
          },
        };
      }
      return res;
    };

    // Some RPCs cap getMultipleAccountsInfo per call while the SDK may request
    // 11+ accounts at once (refetchStates). Chunk transparently.
    const origGetMultiple = conn.getMultipleAccountsInfo.bind(conn);
    conn.getMultipleAccountsInfo = async (pubkeys, commitment) => {
      const out = [];
      for (let i = 0; i < pubkeys.length; i += chunkSize) {
        out.push(...(await origGetMultiple(pubkeys.slice(i, i + chunkSize), commitment)));
      }
      return out;
    };

    // The SDK re-checks ATAs, the bin-array bitmap and bin arrays on every
    // rebalance. Those accounts are permanent once created, and on a slow RPC
    // the checks can take seconds while the active bin runs away. Cache only
    // positive existence checks, and only while a transaction is being built.
    const origGetAccountInfo = conn.getAccountInfo.bind(conn);
    conn.getAccountInfo = async (pubkey, commitment) => {
      if (!conn.cacheAccounts) return origGetAccountInfo(pubkey, commitment);
      const hit = cached(pubkey);
      if (hit !== undefined) return hit;
      const value = await origGetAccountInfo(pubkey, commitment);
      if (value) accountCache.set(pubkey.toBase58(), { at: Date.now(), value });
      return value;
    };

    const chunkedGetMultiple = conn.getMultipleAccountsInfo;
    conn.getMultipleAccountsInfo = async (pubkeys, commitment) => {
      if (!conn.cacheAccounts) return chunkedGetMultiple(pubkeys, commitment);
      const out = new Array(pubkeys.length);
      const missing = [];
      pubkeys.forEach((pubkey, i) => {
        const hit = cached(pubkey);
        if (hit !== undefined) out[i] = hit;
        else missing.push(i);
      });
      if (missing.length) {
        const fetched = await chunkedGetMultiple(
          missing.map((i) => pubkeys[i]),
          commitment
        );
        missing.forEach((idx, j) => {
          out[idx] = fetched[j];
          if (fetched[j]) {
            accountCache.set(pubkeys[idx].toBase58(), { at: Date.now(), value: fetched[j] });
          }
        });
      }
      return out;
    };
  };

  patchConnection(connection, 10);
  if (cfg.txRpcUrl && cfg.txRpcUrl !== cfg.rpcUrl) {
    txConnection = new Connection(cfg.txRpcUrl, "confirmed");
    patchConnection(txConnection, 100);
  } else {
    txConnection = connection;
  }
  fallbackConnection = new Connection("https://api.mainnet-beta.solana.com", "confirmed");
  const poolPubkey = new PublicKey(sessionPool);

  log(`pool ${poolPubkey.toBase58()}`);
  log(`rpc ${redactRpcUrl(cfg.rpcUrl)}`);
  if (txConnection !== connection) {
    log(`tx rpc ${redactRpcUrl(cfg.txRpcUrl)} (simulate/build/send/confirm)`);
  }
  log("broadcast fallback: solana official rpc (send/confirm)");
  if (owner) log(`wallet ${owner.publicKey.toBase58()}`);
  log(`mode ${cfg.dryRun ? "DRY_RUN" : "LIVE"}`);

  // Tick reads (refetchStates/getPosition) go through the tx RPC when one is
  // configured: fresh state at decision time matters, and full ticks are rare
  // (active-bin change / safety refresh). The cheap 400ms watcher loop keeps
  // using the read connection, so quota-heavy polling stays off the tx RPC.
  const dlmm = await DLMM.create(txConnection || connection, poolPubkey, {
    cluster: "mainnet-beta",
    skipSolWrappingOperation: true,
  });
  await dlmm.refetchStates();
  log(
    `activeId=${dlmm.lbPair.activeId} binStep=${dlmm.lbPair.binStep} ` +
      `x=${dlmm.tokenX.publicKey.toBase58()} y=${dlmm.tokenY.publicKey.toBase58()}`
  );

  let positionPubkey = null;
  let paper = null;
  const configured = cfg.position || (positionPoolMismatch ? null : state.position);
  if (configured) {
    positionPubkey = new PublicKey(configured);
    log(`position ${positionPubkey.toBase58()}`);
    if (state.position !== positionPubkey.toBase58() || state.pool !== poolPubkey.toBase58()) {
      state.position = positionPubkey.toBase58();
      state.pool = poolPubkey.toBase58();
      persist();
    }
  } else if (cfg.dryRun) {
    paper = createPaperPosition({ activeId: dlmm.lbPair.activeId, sol: cfg.paperSol });
    log(
      `PAPER position: bid ${cfg.paperSol} SOL at bin ${paper.binId} ` +
        `(active ${dlmm.lbPair.activeId}); no transaction will be sent`
    );
  } else {
    positionPubkey = await createPosition(txConnection || connection, owner, poolPubkey);
  }

  if (owner && !cfg.dryRun) {
    const bal = await connection.getBalance(owner.publicKey);
    log(`wallet balance ${(bal / 1e9).toFixed(4)} SOL`);
    if (bal < cfg.minWalletSol * 1e9) {
      throw new Error(
        `wallet balance ${(bal / 1e9).toFixed(4)} SOL is below MIN_WALLET_SOL=${cfg.minWalletSol}`
      );
    }
    try {
      await ensureAtas(txConnection || connection, owner, dlmm);
    } catch (e) {
      log(
        `ensureAtas gagal (${scrubSecrets(e.message || e)}); lanjut - ` +
          `SDK akan membuat ATA saat rebalance pertama bila perlu`
      );
    }
  }

  // Two-tier watcher. The cheap tier reads only the LbPair account (public RPC)
  // to catch active-bin changes (~215 ms). The expensive tier (refetchStates:
  // 11 accounts, position read, simulate/build/send - via the tx RPC when one
  // is configured) runs only when the bin changes, right after an action, or
  // on a periodic safety tick.
  const watchMs = Math.max(100, cfg.watchMs);
  const fullRefreshMs = Math.max(1000, cfg.fullRefreshMs);
  let nextFullAt = 0; // full tick immediately at startup
  let watchedActiveId = dlmm.lbPair.activeId;
  let watchErrors = 0;
  let lastWatchErrorLog = 0;
  let lastBalanceCheck = Date.now();

  while (!stopping) {
    const now = Date.now();
    let due = cfg.once || now >= nextFullAt;

    if (!due) {
      try {
        const ai = await connection.getAccountInfo(poolPubkey, "confirmed");
        if (!ai) throw new Error("pool account not found");
        const activeId = dlmm.program.coder.accounts.decode("lbPair", ai.data).activeId;
        if (activeId !== watchedActiveId) {
          log(`watch: active ${watchedActiveId} -> ${activeId}`);
          due = true;
        }
        watchedActiveId = activeId;
        watchErrors = 0;
        // Price sample for the fast stop (pure math on the decoded bin id,
        // no extra RPC). The LbPair read above is the only network call.
        pushPrice(priceBuffer, now, binPriceUi(dlmm, activeId));
      } catch (e) {
        watchErrors++;
        const now2 = Date.now();
        if (now2 - lastWatchErrorLog >= 60_000) {
          lastWatchErrorLog = now2;
          log(`watch error (${watchErrors}): ${scrubSecrets(e.message || e)}`);
        }
      }
    }

    if (due) {
      let result = "error";
      try {
        result = paper
          ? await paperTick(dlmm, paper, { connection, txConnection })
          : await tick(connection, owner, dlmm, positionPubkey);
        watchedActiveId = dlmm.lbPair.activeId;
        watchErrors = 0;
        // Keep the price series continuous across full ticks as well.
        pushPrice(priceBuffer, Date.now(), binPriceUi(dlmm, dlmm.lbPair.activeId));
      } catch (e) {
        // The rent guard refuses the position creation before any tx is
        // signed; report it as a deliberate stop, not a crash.
        if (e && e.rentRefused) {
          rentRefuseReason = e.rentReason || e.message;
          log(`RENT REFUSED: ${rentRefuseReason} - entry dibatalkan, tidak ada tx dikirim`);
          stopping = true;
          break;
        }
        log(`tick error: ${scrubSecrets(e.message || e)}`);
      }

      // After a rebalance, come back in one poll interval for a quick verify tick;
      // otherwise rely on the next active-bin change or the safety refresh.
      if (result === "rent_refused") {
        stopping = true;
        break;
      }
      if (result === "rebalance" || result === "followup") nextFullAt = Date.now() + cfg.pollMs;
      else if (result === "error") nextFullAt = Date.now() + Math.min(cfg.pollMs, 1500);
      else nextFullAt = Date.now() + fullRefreshMs;
    }

    // Fast stop: adverse price move while holding the token. Evaluated on
    // every watcher iteration (400ms live / 2s for paper children) so a crash
    // cannot blow through the supervisor's multi-minute check window.
    if (cfg.fastStopMovePct > 0 && currentSide === "X") {
      const fs = evaluateFastStop({
        samples: priceBuffer.samples,
        side: currentSide,
        nowMs: Date.now(),
        windowSec: cfg.fastStopWindowSec,
        movePct: cfg.fastStopMovePct,
        tokenEntryAtMs,
        tokenEntryPrice,
      });
      if (fs.stop) {
        fastStopReason = fs.reasons[0];
        log(`fast-stop terpicu: ${fastStopReason}`);
        stopping = true;
        break;
      }
    }

    if (owner && !cfg.dryRun && Date.now() - lastBalanceCheck >= 60_000) {
      lastBalanceCheck = Date.now();
      try {
        const bal = await connection.getBalance(owner.publicKey);
        if (bal < cfg.minWalletSol * 1e9) {
          log(`wallet balance ${(bal / 1e9).toFixed(4)} SOL below minimum, stopping`);
          stopping = true;
        }
      } catch (e) {
        log(`balance check failed: ${scrubSecrets(e.message || e)}`);
      }
    }

    if (cfg.once) break;
    await sleep(due ? 0 : watchMs);
  }

  // Manual one-shot session: close first, then exit (below). In auto mode
  // the supervisor owns this sequence; here there is no supervisor.
  if (manualSession && !cfg.dryRun && positionPubkey && (fastStopReason || rentRefuseReason)) {
    log("mode manual: menutup posisi sebelum keluar...");
    await closePositionBeforeManualExit({ poolAddr: sessionPool, positionPubkey });
  }

  if (fastStopReason) {
    // Dedicated exit code so the supervisor can tell a fast stop apart from a
    // crash. In LIVE it then runs the audited exit path (remove + claim +
    // close) for the still-open position.
    log(`FAST STOP: ${fastStopReason}`);
    process.exit(FAST_STOP_EXIT_CODE);
  }

  if (rentRefuseReason) {
    // Same contract as the fast stop: a deliberate stop, not a crash. The
    // supervisor journals it as rent_refused and (in LIVE) closes the still
    // open position through the audited exit path - without creating any new
    // bin array, so no rent is paid.
    log(`RENT REFUSED: ${rentRefuseReason}`);
    process.exit(RENT_REFUSE_EXIT_CODE);
  }

  log("stopped");
}

main().catch((e) => {
  console.error(scrubSecrets(e && e.stack ? e.stack : String(e)));
  process.exit(1);
});

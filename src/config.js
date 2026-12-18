require("dotenv/config");

const DEFAULT_POOL = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";

function num(name, def) {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} is not a finite number: ${v}`);
  return n;
}

function bool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

// Strong-trend exit policy: only two known modes, fail loudly on typos
// instead of silently falling back to a different exit behaviour.
const STRONG_TREND_EXIT_MODES = ["always", "nav_guard"];
const strongTrendExitMode = String(process.env.AUTO_STRONG_TREND_EXIT_MODE || "always").trim().toLowerCase();
if (!STRONG_TREND_EXIT_MODES.includes(strongTrendExitMode)) {
  throw new Error(
    `Env AUTO_STRONG_TREND_EXIT_MODE harus salah satu dari ${STRONG_TREND_EXIT_MODES.join(" | ")} (dapat: "${strongTrendExitMode}")`
  );
}

// What to do when a rebalance would have to create a new bin array (rent
// 0.0264298 SOL, NOT refundable for a normal LP - verified on-chain:
// close_bin_array demands the pool admin, error 6015 InvalidAdmin).
//   close = jangan rebalance, tutup posisi sekarang (default)
//   hold  = jangan rebalance, tahan posisi; aturan stop normal yang menutup
const RENT_REFUSE_ACTIONS = ["close", "hold"];
const rentRefuseAction = String(process.env.AUTO_RENT_REFUSE_ACTION || "close").trim().toLowerCase();
if (!RENT_REFUSE_ACTIONS.includes(rentRefuseAction)) {
  throw new Error(
    `Env AUTO_RENT_REFUSE_ACTION harus salah satu dari ${RENT_REFUSE_ACTIONS.join(" | ")} (dapat: "${rentRefuseAction}")`
  );
}

// Start-mode selection for the unified launcher (src/start.js, `npm start`):
// "" = ask at a terminal (default manual, the historic single-bot start),
// "auto"/"a" = supervisor (src/auto.js) which picks pool candidates itself,
// "manual"/"m" = single bot (src/bot.js) where the operator supplies the
// pool address and the bot handles the rest - candidate selection skipped.
const BOT_MODE_VALUES = ["auto", "a", "manual", "m"];
const botModeRaw = String(process.env.BOT_MODE || "").trim().toLowerCase();
if (botModeRaw && !BOT_MODE_VALUES.includes(botModeRaw)) {
  throw new Error(`Env BOT_MODE harus auto|manual atau kosong (dapat: "${botModeRaw}")`);
}
const botModeEnv = botModeRaw === "a" ? "auto" : botModeRaw === "m" ? "manual" : botModeRaw;

const config = {
  rpcUrl: process.env.RPC_URL || "https://solana-rpc.publicnode.com",
  // Optional second RPC used only for the latency-sensitive transaction path
  // (rebalance simulation, tx build, send, confirmation). Reads and the
  // watcher stay on rpcUrl to save quota on metered endpoints. Empty = rpcUrl.
  txRpcUrl: process.env.TX_RPC_URL || "",
  pool: process.env.POOL || DEFAULT_POOL,
  poolPrompt: bool("POOL_PROMPT", true), // prompt for the pool at interactive startup
  wallet: process.env.WALLET || "",
  position: process.env.POSITION || "",
  stateFile: process.env.STATE_FILE || ".state.json",

  dryRun: bool("DRY_RUN", true),
  botMode: botModeEnv, // "" = launcher prompt (default manual), "auto" = supervisor, "manual" = single bot
  pollMs: num("POLL_MS", 1500),
  // Two-tier watcher: cheap single-account activeId check, then a full
  // refetch only when the bin changes (or every FULL_REFRESH_MS as a safety net).
  watchMs: num("WATCH_MS", 400),
  fullRefreshMs: num("FULL_REFRESH_MS", 30000),
  once: process.argv.includes("--once"),

  // Mode switching is deliberately ONLY DRY_RUN: DRY_RUN=1 + no POSITION
  // simulates a virtual 1-bin paper position; DRY_RUN=0 manages/creates a
  // real position. (The old PAPER=1 knob is gone - DRY_RUN alone decides.)
  paperSol: num("PAPER_SOL", 1),
  // Override the fee estimate as a fraction (0.02 = 2%). 0 = derive from pool.
  paperFeePct: num("PAPER_FEE_PCT", 0),
  // Paper log heartbeat when nothing changes; <=0 logs every tick.
  paperLogMs: num("PAPER_LOG_MS", 30000),

  // Initial position (used only when no POSITION/state exists and DRY_RUN=0)
  initialSol: num("INITIAL_SOL", 0.5),

  // Risk limits
  minWalletSol: num("MIN_WALLET_SOL", 0.05),
  maxPositionSol: num("MAX_POSITION_SOL", 0), // 0 = disabled
  maxRebalancesPerHour: num("MAX_REBALANCES_PER_HOUR", 240),

  // Instruction parameters, mirroring the observed bot
  maxActiveBinSlippage: num("MAX_ACTIVE_BIN_SLIPPAGE", 0),
  slippagePct: num("SLIPPAGE_PCT", 100), // 100 = no min/max limits (SDK caps at 100)
  priorityFeeMicroLamports: num("PRIORITY_FEE_MICROLAMPORTS", 0),

  confirmTimeoutMs: num("CONFIRM_TIMEOUT_MS", 30000),

  // Auto supervisor (src/auto.js). Paper by default: live entries require
  // AUTO_LIVE=1 AND AUTO_CONFIRM_LIVE=1 AND DRY_RUN=0 in the child env the
  // supervisor builds, so a stray `npm run auto` can never send transactions.
  autoLive: bool("AUTO_LIVE", false),
  autoConfirmLive: bool("AUTO_CONFIRM_LIVE", false),
  autoScanIntervalSec: num("AUTO_SCAN_INTERVAL_SEC", 30),
  autoDeepCheckLimit: num("AUTO_DEEP_CHECK_LIMIT", 5),
  // Paper mode runs this many candidate bots in parallel for comparative
  // data collection. Live mode ignores it and is hard-capped at 1 position.
  autoMaxPaperPositions: num("AUTO_MAX_PAPER_POSITIONS", 5),
  autoRegimeCheckSec: num("AUTO_REGIME_CHECK_SEC", 120),
  autoStateDir: process.env.AUTO_STATE_DIR || "auto-state",
  autoDatapiMinIntervalMs: num("AUTO_DATAPI_MIN_INTERVAL_MS", 250),
  // Scanner stage A/B thresholds
  autoMinTvlUsd: num("AUTO_MIN_TVL_USD", 10000),
  autoMinVol30Usd: num("AUTO_MIN_VOL30_USD", 5000),
  autoMinFeeTvl30Pct: num("AUTO_MIN_FEE_TVL_30M_PCT", 0.05),
  autoMinBinStep: num("AUTO_MIN_BIN_STEP", 20),
  autoMaxBinStep: num("AUTO_MAX_BIN_STEP", 125),
  autoMinBaseFeePct: num("AUTO_MIN_BASE_FEE_PCT", 1),
  autoMinFeeBinRatio: num("AUTO_MIN_FEE_BIN_RATIO", 1.5),
  autoMinHolders: num("AUTO_MIN_HOLDERS", 1000),
  autoMinAgeMin: num("AUTO_MIN_AGE_MIN", 15),
  // Deep-check gate thresholds
  // Entry persistence: require the full gate to pass on this many distinct
  // 5m bars before spawning (0/1 = no persistence requirement).
  autoRequireStartBars: num("AUTO_REQUIRE_START_BARS", 2),
  // Paper-mode discovery loosening (learning funnel only; LIVE always uses
  // the strict AUTO_MIN_* thresholds above).
  autoPaperMinTvlUsd: num("AUTO_PAPER_MIN_TVL_USD", 5000),
  autoPaperMinVol30Usd: num("AUTO_PAPER_MIN_VOL30_USD", 2500),
  autoPaperMinFeeTvl30Pct: num("AUTO_PAPER_MIN_FEE_TVL_30M_PCT", 0.03),
  // Entry gate: skip pools whose active±1 bin arrays do not exist yet
  // (opening would pay non-refundable bin-array rent). Set 0 to disable.
  autoSkipNonRefundable: bool("AUTO_SKIP_NONREFUNDABLE", true),
  autoMinBacktestPnlPct: num("AUTO_MIN_BACKTEST_PNL_PCT", 0),
  autoMinBacktestFills: num("AUTO_MIN_BACKTEST_FILLS", 10),
  autoMaxTrendEfficiency: num("AUTO_MAX_TREND_EFFICIENCY", 0.7),
  autoMaxPositionTvlPct: num("AUTO_MAX_POSITION_TVL_PCT", 2),
  // 0 = fall back to INITIAL_SOL
  autoPositionSol: num("AUTO_POSITION_SOL", 0),
  // Cooldown per pool setelah sesi selesai (blacklist). 0 = dimatikan: pool
  // boleh di-entry lagi di scan berikutnya, dan jarak re-entry dicatat di
  // journal (bot_started.reentryGapSec) supaya durasi cooldown terbaik bisa
  // ditentukan dari data, bukan dari tebakan.
  autoCooldownSec: num("AUTO_COOLDOWN_SEC", 7200),
  // Bin-array rent guard: refuse any rebalance that would create a new
  // 70-bin array (rent 0.0264298 SOL, non-refundable for a normal LP).
  // 1 = refuse (close/hold per AUTO_RENT_REFUSE_ACTION), 0 = pay the rent
  // as before (only for comparison runs).
  autoRefuseArrayRent: bool("AUTO_REFUSE_ARRAY_RENT", true),
  autoRentRefuseAction: rentRefuseAction,
  // Post-exit leftover swap (src/swap.js): after a successful live exit the
  // supervisor spawns it to swap the non-SOL token in the wallet ATA back to
  // SOL (Jupiter, slippage-guarded) and close the empty ATA. 0 = leave the
  // token in the ATA as before.
  autoSwapAfterExit: bool("AUTO_SWAP_AFTER_EXIT", true),
  // Dashboard follows the supervisor lifecycle: spawning the supervisor
  // also spawns the read-only dashboard (src/dashboard.js, --exit-when-idle
  // so it stops itself once no supervisor is alive). 0 = manual only.
  autoDashboard: bool("AUTO_DASHBOARD", true),
  autoSwapSlippageBps: num("AUTO_SWAP_SLIPPAGE_BPS", 100),
  autoSwapMaxPriceImpactPct: num("AUTO_SWAP_MAX_IMPACT_PCT", 2),
  // Dust guard: if the quoted SOL value is below this, don't swap at all -
  // the leftover token stays in the wallet ATA and the next deposit of that
  // token sweeps it back into the position automatically. 0 = always swap.
  autoSwapMinOutSol: num("AUTO_SWAP_MIN_OUT_SOL", 0.001),
  // Optional Jupiter API key (x-api-key header). Empty = keyless endpoint
  // (low rate limit, plenty for occasional post-exit swaps). Never logged.
  jupiterApiKey: process.env.JUPITER_API_KEY || "",
  jupiterApiUrl: process.env.JUPITER_API_URL || "https://api.jup.ag",
  // Fast stop inside the bot child: while the position holds the token, a
  // price drop of >= movePct within windowSec ends the session immediately
  // (the watcher already tracks the price every WATCH_MS, no extra RPC).
  // 0 disables it. Learned from paper data: one 5-minute check gap was enough
  // for a -15.47% session (drawdown 8.97% past a 5% limit).
  fastStopMovePct: num("AUTO_FAST_STOP_MOVE_PCT", 3),
  fastStopWindowSec: num("AUTO_FAST_STOP_WINDOW_SEC", 180),
  // Entry gate: skip pools whose price just collapsed. A one-sided filter -
  // only a DROP is rejected (a sharp rise was profitable in the paper sample:
  // +52.5% total vs -22.0% for the sharp-drop group). 0 disables it.
  autoMaxEntryDropPct: num("AUTO_MAX_ENTRY_DROP_PCT", 8),
  // Profitability stops (see src/pnl.js). Semua batas dalam PERSEN dari NAV
  // awal, bukan SOL absolut, supaya berlaku sama untuk posisi kecil (0,005)
  // maupun besar (1 SOL): 5% dari 1 SOL = 0,05 SOL; 5% dari 0,005 = 0,00025.
  autoStopMinRuntimeMin: num("AUTO_STOP_MIN_RUNTIME_MIN", 45),
  autoStopDrawdownPct: num("AUTO_STOP_DRAWDOWN_PCT", 5),
  autoStopMaxLossPct: num("AUTO_STOP_MAX_LOSS_PCT", 10),
  // Slow-trend exit: stop after this many consecutive regime checks with
  // trend efficiency >= threshold while NAV is below its starting value.
  autoSlowTrendEfficiency: num("AUTO_SLOW_TREND_EFFICIENCY", 0.9),
  autoSlowTrendChecks: num("AUTO_SLOW_TREND_CHECKS", 2),
  // Strong-trend exit policy:
  //   always    - tren kuat 30m => langsung keluar (perilaku tervalidasi)
  //   nav_guard - tren kuat keluar HANYA kalau NAV <= NAV awal (rugi/datar)
  //               atau giveback dari puncak >= AUTO_STRONG_TREND_GIVEBACK_PCT%
  //               dari NAV awal; winner yang masih hijau dibiarkan lanjut.
  // Default "always" supaya tidak ada perubahan perilaku tanpa keputusan
  // eksplisit; bandingkan lewat `npm run replay` sebelum mengganti.
  autoStrongTrendExitMode: strongTrendExitMode,
  autoStrongTrendGivebackPct: num("AUTO_STRONG_TREND_GIVEBACK_PCT", 5),
};

// Range validation: a typo'd env value must fail loudly at startup instead
// of silently changing behaviour (negative intervals busy-looping the RPC,
// a zero paper cap disabling spawning, infinite timeouts hanging forever).
function requireRange(name, value, min, max = Infinity) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(
      `Env ${name} harus dalam rentang ${min}..${max === Infinity ? "tak hingga" : max} (dapat: ${value})`
    );
  }
  return value;
}
requireRange("POLL_MS", config.pollMs, 50);
requireRange("WATCH_MS", config.watchMs, 50);
requireRange("FULL_REFRESH_MS", config.fullRefreshMs, 1000);
requireRange("CONFIRM_TIMEOUT_MS", config.confirmTimeoutMs, 1000);
requireRange("INITIAL_SOL", config.initialSol, 0.000001);
requireRange("PAPER_SOL", config.paperSol, 0.000001);
requireRange("MIN_WALLET_SOL", config.minWalletSol, 0);
requireRange("MAX_POSITION_SOL", config.maxPositionSol, 0);
requireRange("MAX_REBALANCES_PER_HOUR", config.maxRebalancesPerHour, 1);
requireRange("PAPER_LOG_MS", config.paperLogMs, 0); // <=0 = log tiap tick, memang diizinkan
requireRange("AUTO_SCAN_INTERVAL_SEC", config.autoScanIntervalSec, 1);
requireRange("AUTO_REGIME_CHECK_SEC", config.autoRegimeCheckSec, 5);
requireRange("AUTO_MAX_PAPER_POSITIONS", config.autoMaxPaperPositions, 1);
requireRange("AUTO_COOLDOWN_SEC", config.autoCooldownSec, 0);
requireRange("AUTO_STOP_MIN_RUNTIME_MIN", config.autoStopMinRuntimeMin, 0);
requireRange("AUTO_STOP_DRAWDOWN_PCT", config.autoStopDrawdownPct, 0);
requireRange("AUTO_STOP_MAX_LOSS_PCT", config.autoStopMaxLossPct, 0);
requireRange("AUTO_REQUIRE_START_BARS", config.autoRequireStartBars, 0);
requireRange("AUTO_DATAPI_MIN_INTERVAL_MS", config.autoDatapiMinIntervalMs, 0);
requireRange("AUTO_FAST_STOP_MOVE_PCT", config.fastStopMovePct, 0);
requireRange("AUTO_FAST_STOP_WINDOW_SEC", config.fastStopWindowSec, 1);
requireRange("AUTO_MAX_ENTRY_DROP_PCT", config.autoMaxEntryDropPct, 0);
requireRange("AUTO_STRONG_TREND_GIVEBACK_PCT", config.autoStrongTrendGivebackPct, 0);
requireRange("AUTO_SWAP_SLIPPAGE_BPS", config.autoSwapSlippageBps, 1, 2000);
requireRange("AUTO_SWAP_MAX_IMPACT_PCT", config.autoSwapMaxPriceImpactPct, 0, 50);
requireRange("AUTO_SWAP_MIN_OUT_SOL", config.autoSwapMinOutSol, 0);

module.exports = config;

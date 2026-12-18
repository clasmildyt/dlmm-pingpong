/**
 * NAV accounting and stop decisions for the auto supervisor.
 *
 * NAV is measured in SOL terms from the bot's point of view:
 *   NAV = (wallet SOL now - wallet SOL at entry)
 *       + value of the open position (principal + unclaimed fees)
 *       + value of idle token balances swept into the wallet by withdraws
 *
 * This assumes a dedicated bot wallet (no other activity moving its SOL/token
 * balances); the supervisor warns when the wallet already holds the pool's X
 * token at entry so the assumption is visible instead of silently wrong.
 * PnL attribution (fees vs inventory) is not separated here: NAV change is
 * the total the stop rules act on, which is the quantity that matters.
 */

function computeNav({ walletSolDelta, positionValueSol = 0, idleValueSol = 0 }) {
  const parts = [walletSolDelta, positionValueSol, idleValueSol];
  if (parts.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    throw new Error(`computeNav: non-finite component in ${JSON.stringify(parts)}`);
  }
  return walletSolDelta + positionValueSol + idleValueSol;
}

/**
 * Decide whether to stop a running position for profitability reasons.
 * Regime-based stops are handled by the caller (regime verdict STOP).
 *
 * @param opts.startNavSol  NAV baseline at entry (position value just funded)
 * @param opts.navSol       current NAV (same definition as startNavSol)
 * @param opts.peakNavSol   highest NAV seen since entry
 * @param opts.nav30AgoSol  NAV 30 minutes ago, or null if unavailable
 * @param opts.enteredAtMs  entry timestamp
 * @param opts.nowMs
 * @param opts.cfg { minRuntimeMin, drawdownPct, maxLossPct }
 *        Semua batas bersifat PERSEN dari NAV awal (startNavSol), bukan SOL
 *        absolut, supaya ukurannya tetap konsisten untuk posisi 0,005 SOL
 *        maupun 1 SOL:
 *          drawdown limit = drawdownPct% × |startNavSol| (0 disables)
 *          maxLoss limit  = maxLossPct%  × |startNavSol| (0 disables)
 * @returns {{ stop: boolean, reasons: string[] }}
 */
function evaluateProfitStop({ startNavSol, navSol, peakNavSol, nav30AgoSol = null, enteredAtMs, nowMs, cfg = {} }) {
  const reasons = [];
  if (!Number.isFinite(navSol) || !Number.isFinite(startNavSol)) {
    return { stop: false, reasons: ["NAV tidak tersedia"] };
  }
  const runtimeMin = (nowMs - enteredAtMs) / 60000;
  const base = Math.abs(startNavSol);

  const maxLossPct = Number(cfg.maxLossPct ?? 0);
  const maxLossLimit = (maxLossPct / 100) * base;
  if (maxLossPct > 0 && startNavSol - navSol >= maxLossLimit) {
    reasons.push(
      `kerugian kumulatif ${(startNavSol - navSol).toFixed(4)} SOL >= batas ${maxLossPct}% ` +
        `(${maxLossLimit.toFixed(4)} SOL dari NAV awal ${startNavSol.toFixed(4)} SOL)`
    );
  }

  const peak = Number.isFinite(peakNavSol) ? Math.max(peakNavSol, startNavSol) : startNavSol;
  const drawdownPct = Number(cfg.drawdownPct ?? 0);
  const ddLimit = (drawdownPct / 100) * base;
  if (drawdownPct > 0 && ddLimit > 0 && peak - navSol >= ddLimit) {
    reasons.push(
      `drawdown dari puncak ${(peak - navSol).toFixed(4)} SOL >= batas ${drawdownPct}% ` +
        `(${ddLimit.toFixed(4)} SOL dari NAV awal ${startNavSol.toFixed(4)} SOL)`
    );
  }

  const minRuntimeMin = Number(cfg.minRuntimeMin ?? 45);
  // Kedua batas dimatikan (0) = profitability stop mati sepenuhnya,
  // termasuk aturan no-profit ini.
  if (
    (drawdownPct > 0 || maxLossPct > 0) &&
    runtimeMin >= minRuntimeMin &&
    navSol <= startNavSol &&
    nav30AgoSol !== null &&
    nav30AgoSol !== undefined &&
    navSol < nav30AgoSol
  ) {
    reasons.push(
      `tidak profit setelah ${Math.round(runtimeMin)} menit (NAV ${navSol.toFixed(4)} <= awal ${startNavSol.toFixed(4)} SOL dan turun dalam 30m terakhir)`
    );
  }
  return { stop: reasons.length > 0, reasons };
}

/**
 * Regime-trend exit rule, learned from paper data (2026-12-15): both 1-SOL
 * paper sessions that built +3.6%/+4.7% then lost their gains within one
 * 5-minute check of the first strong-trend (30m) reading, ending -2.5%/-4.3%.
 * Exiting on the first strong-trend check would have locked the profit at
 * the first warning. This deliberately overrides the timing checker, where a
 * strong trend with the position still near range is only TUNGGU.
 *
 * Two modes (AUTO_STRONG_TREND_EXIT_MODE):
 *   "always"    - strong trend alone exits, whatever the NAV is (default,
 *                 the behaviour validated by the first paper sessions).
 *   "nav_guard" - strong trend only exits when the position is actually
 *                 hurting the account:
 *                   (A) navSol <= startNavSol (loss or flat), or
 *                   (B) giveback from the peak >= givebackPct% of start NAV.
 *                 Winners that are still above their entry NAV and have not
 *                 yet given back the threshold keep running; the drawdown
 *                 stop (same 5% default) still bounds the downside.
 *                 Fail-safe: when NAV data is unavailable the mode behaves
 *                 like "always" (cut instead of guessing).
 *
 * @param metrics regime metrics from evaluateRegime (strongTrend, chg30)
 * @param navSol current NAV, startNavSol entry NAV, peakNavSol highest NAV
 * @param mode "always" | "nav_guard"
 * @param givebackPct giveback threshold in percent of start NAV (mode nav_guard)
 * @returns {{ stop: boolean, reasons: string[] }}
 */
const STRONG_TREND_EXIT_MODES = ["always", "nav_guard"];

function evaluateRegimeStop({ metrics, navSol = null, startNavSol = null, peakNavSol = null, mode = "always", givebackPct = 5 } = {}) {
  if (!metrics || !metrics.strongTrend) {
    return { stop: false, reasons: [] };
  }
  const trendText = `trend satu arah kuat terdeteksi (${((metrics.chg30 || 0) * 100).toFixed(1)}% dalam 30m)`;
  const exitMode = String(mode || "always");
  if (exitMode !== "nav_guard") {
    return {
      stop: true,
      reasons: [
        `${trendText} - exit sekarang, jangan tunggu drawdown (pelajaran sesi paper)`,
      ],
    };
  }

  // nav_guard: butuh data NAV untuk menilai, kalau tidak ada -> fail-safe keluar.
  if (!Number.isFinite(navSol) || !Number.isFinite(startNavSol)) {
    return {
      stop: true,
      reasons: [
        `${trendText} - NAV tidak tersedia, keluar (fail-safe nav_guard)`,
      ],
    };
  }

  const start = startNavSol;
  const peak = Number.isFinite(peakNavSol) ? Math.max(peakNavSol, start) : start;
  const gbPct = Number(givebackPct ?? 5);
  const givebackSol = peak - navSol;
  const givebackActualPct = start !== 0 ? (givebackSol / Math.abs(start)) * 100 : Infinity;
  const navAtOrBelowStart = navSol <= start;
  const givebackExceeded = gbPct > 0 && givebackActualPct >= gbPct;

  if (navAtOrBelowStart) {
    return {
      stop: true,
      reasons: [
        `${trendText} dan NAV ${navSol.toFixed(4)} <= awal ${start.toFixed(4)} SOL - exit sekarang (nav_guard)`,
      ],
    };
  }
  if (givebackExceeded) {
    return {
      stop: true,
      reasons: [
        `${trendText} dan giveback dari puncak ${givebackSol.toFixed(4)} SOL (${givebackActualPct.toFixed(1)}% dari NAV awal) ` +
          `>= batas ${gbPct}% - kunci profit (nav_guard)`,
      ],
    };
  }
  return { stop: false, reasons: [] };
}

/**
 * Slow-trend streak tracker: counts consecutive regime checks whose 30m
 * trend efficiency is at/above the threshold (price moving one-way, even if
 * the total 30m move is below the strong-trend threshold).
 */
function nextSlowTrendStreak(prevStreak, metrics, efficiencyThreshold = 0.9) {
  const eff = metrics?.trendEfficiency30;
  if (typeof eff === "number" && eff >= efficiencyThreshold) return (prevStreak || 0) + 1;
  return 0;
}

/**
 * Slow-trend exit rule, learned from the 2026-12-15 TWO-SOL paper session:
 * trend efficiency was 1.00 for four consecutive checks with NAV bleeding
 * 1.018 -> 0.959, but the 30m move never reached the strong-trend threshold
 * (-4%..-7%), so only the drawdown stop eventually fired at -4.09%. Exiting
 * after 2 high-efficiency checks while NAV is below start would have cut
 * that session near -2.2%.
 *
 * @param metrics regime metrics (trendEfficiency30)
 * @param highEffStreak current streak from nextSlowTrendStreak
 * @param requiredStreak consecutive high-efficiency checks required
 * @param navSol current NAV, startNavSol entry NAV
 */
function evaluateSlowTrendExit({ metrics, highEffStreak = 0, requiredStreak = 2, navSol, startNavSol } = {}) {
  const eff = metrics?.trendEfficiency30;
  if (
    typeof eff === "number" &&
    highEffStreak >= requiredStreak &&
    Number.isFinite(navSol) &&
    Number.isFinite(startNavSol) &&
    navSol < startNavSol
  ) {
    return {
      stop: true,
      reasons: [
        `trend lambat satu arah: efficiency ${eff.toFixed(2)} selama ${highEffStreak} cek beruntun dan NAV ${navSol.toFixed(4)} < awal ${startNavSol.toFixed(4)} SOL`,
      ],
    };
  }
  return { stop: false, reasons: [] };
}

// Verified on-chain 2026-12-15 (DMR-SOL pool 2bo4...): one DLMM bin array
// account is 10,136 bytes with 26,429,800 lamports rent = 0.0264298 SOL.
// Meteora's own cost breakdown treats bin-array creation rent as the
// non-refundable component (position rent is the refundable one).
const BIN_ARRAY_RENT_SOL = 0.0264298;
// Rent-exempt minimum for a minimum-size DLMM position account (8,120 bytes:
// 8-byte discriminator + POSITION_MIN_SIZE 8,112) at the CURRENT rent sysvar
// rate of 2,575 lamports/byte (measured on-chain 2026-12-17; every sampled
// position account's lamports == (dataLen + 128) * 2575):
//   (8120 + 128) * 2575 = 21,238,600 lamports = 0.0212386 SOL.
// The SDK's POSITION_FEE constant (0.05740608) is STALE - it was computed at
// the old rate of 6,960 lamports/byte. Refundable in full when the position
// account closes. The sysvar rate is dynamic, so treat this as the current
// measured minimum (our 1-bin positions always use the minimum size), not a
// protocol constant.
const POSITION_RENT_SOL = 0.0212386;

/**
 * Paper-mode bin-array rent accounting. The paper bot never pays rent, so
 * without this adjustment paper PnL is optimistic by one array rent for
 * every new 70-bin array the trailing position enters that does not exist
 * on-chain yet. State: { seenIndexes (null until seeded), rentSol }. The
 * first observed array is seeded without charge (it is the entry array,
 * already reflected in the baseline).
 *
 * Live pays creation rent ONLY when the entered array is missing on-chain
 * (the SDK then includes an initialize_bin_array instruction). Entering an
 * array that already exists on-chain - created long ago by other LPs - is
 * free in live mode and must be free here too. Callers that can verify
 * on-chain existence pass `arrayExistedOnChain`; the charge applies only
 * when it is exactly `false` (proven missing) or unknown (`null`, legacy
 * behaviour for callers that cannot verify).
 *
 * Returns { seenIndexes, rentSol, newArray, chargedRent,
 * enteredExistingArray, arrayIndex }. `newArray` is kept for compatibility
 * and means "a rent was charged for this newly entered array".
 */
function applyPaperArrayRent(
  state,
  bin,
  rentPerArraySol = BIN_ARRAY_RENT_SOL,
  { arrayExistedOnChain = null } = {}
) {
  const arrayIndex = Math.floor(bin / 70);
  if (!state || state.seenIndexes === null || state.seenIndexes === undefined) {
    return {
      seenIndexes: [arrayIndex],
      rentSol: 0,
      newArray: false,
      chargedRent: false,
      enteredExistingArray: false,
      arrayIndex,
    };
  }
  if (state.seenIndexes.includes(arrayIndex)) {
    return {
      seenIndexes: state.seenIndexes,
      rentSol: state.rentSol || 0,
      newArray: false,
      chargedRent: false,
      enteredExistingArray: false,
      arrayIndex,
    };
  }
  if (arrayExistedOnChain === true) {
    // New to this session but long since created on-chain: live pays nothing.
    return {
      seenIndexes: [...state.seenIndexes, arrayIndex],
      rentSol: state.rentSol || 0,
      newArray: false,
      chargedRent: false,
      enteredExistingArray: true,
      arrayIndex,
    };
  }
  return {
    seenIndexes: [...state.seenIndexes, arrayIndex],
    rentSol: (state.rentSol || 0) + rentPerArraySol,
    newArray: true,
    chargedRent: true,
    enteredExistingArray: false,
    arrayIndex,
  };
}

module.exports = {
  computeNav,
  evaluateProfitStop,
  evaluateRegimeStop,
  STRONG_TREND_EXIT_MODES,
  nextSlowTrendStreak,
  evaluateSlowTrendExit,
  applyPaperArrayRent,
  BIN_ARRAY_RENT_SOL,
  POSITION_RENT_SOL,
};

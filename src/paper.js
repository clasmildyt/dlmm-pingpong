/**
 * Paper position for DRY_RUN when no real on-chain position exists.
 *
 * It models the same 1-bin state machine as the live bot:
 *  - starts as a Y (SOL) bid one bin below the active bin;
 *  - a downward move through the bid fills it: Y -> X;
 *  - an upward move through the ask fills it: X -> Y;
 *  - `decide()` then trails the resting order to active-1 / active+1.
 *
 * This is an approximation, not an on-chain simulation: the real active bin is
 * mixed while price sits in it, and fees/IL are estimates. It never sends a
 * transaction and never reads a position account.
 *
 * Fee model (fixed 2026-12-18): fills convert at the bin price with NO fee
 * bonus. Fees accrue only while our bin is the active bin, as
 *   fee = volumeThroughBin * ourShareOfBinLiquidity * feeRate
 * where the caller supplies the traded volume through the bin since the
 * last tick and our share of that bin's liquidity. Merely touching the bin
 * and leaving earns (almost) nothing, like the real pool. Accrued fees sit
 * in feesSol (counted in value) and are folded into the position amount on
 * rebalance, mimicking claimFees during a real remove/redeposit.
 */
const BN = require("bn.js");
const { decide } = require("./strategy");

function createPaperPosition({ activeId, sol = 1 }) {
  if (!Number.isFinite(sol) || sol <= 0) {
    throw new Error(`PAPER_SOL must be > 0, got ${sol}`);
  }
  return {
    binId: activeId - 1,
    side: "Y",
    sol,
    token: 0,
    feesSol: 0, // accrued but not yet claimed/folded into the position
    feesClaimedSol: 0, // cumulative fees already folded in on rebalances
    lastBinSnapshot: null, // last active-bin amounts seen by the caller (bot.js)
    fills: 0,
    rebalances: 0,
    startSol: sol,
    createdAt: Date.now(),
    lastActiveId: activeId,
    lastLogAt: 0,
  };
}

/**
 * One paper tick.
 *
 * allowRebalance=false keeps the position where it is (the caller decided
 * the move is not allowed, e.g. it would have to create a new bin array and
 * pay non-refundable rent). The decision is still returned so the caller can
 * report it; `applied` tells whether the position actually moved.
 */
function paperStep(
  paper,
  {
    activeId,
    prevActiveId,
    priceOfBin,
    feePct = 0,
    volumeThroughBinSol = 0,
    ourShare = 0,
    allowRebalance = true,
  }
) {
  let fill = null;
  const prev = prevActiveId === null || prevActiveId === undefined ? activeId : prevActiveId;

  // Fee accrual for this tick: only from volume actually traded through our
  // bin while it is active, times our share of that bin's liquidity. A mere
  // touch of the bin with no volume through it accrues nothing.
  const vol = Number.isFinite(volumeThroughBinSol) && volumeThroughBinSol > 0 ? volumeThroughBinSol : 0;
  const share = Number.isFinite(ourShare) ? Math.min(1, Math.max(0, ourShare)) : 0;
  const rate = Number.isFinite(feePct) && feePct > 0 ? feePct : 0;
  const feeAccrued = vol * share * rate;
  paper.feesSol = (paper.feesSol || 0) + feeAccrued;

  // Y bid filled by a downward move through its bin.
  if (paper.side === "Y" && activeId < prev && paper.binId >= activeId && paper.binId <= prev) {
    const px = priceOfBin(paper.binId);
    // Convert at the bin price exactly - no fee bonus on the fill itself.
    paper.token = paper.sol / px;
    paper.sol = 0;
    paper.side = "X";
    paper.fills += 1;
    fill = { from: "Y", to: "X", binId: paper.binId, price: px, feeSol: feeAccrued };
  } else if (
    // X ask filled by an upward move through its bin.
    paper.side === "X" &&
    activeId > prev &&
    paper.binId >= prev &&
    paper.binId <= activeId
  ) {
    const px = priceOfBin(paper.binId);
    paper.sol = paper.token * px;
    paper.token = 0;
    paper.side = "Y";
    paper.fills += 1;
    fill = { from: "X", to: "Y", binId: paper.binId, price: px, feeSol: feeAccrued };
  }

  const activePrice = priceOfBin(activeId);
  // Accrued (unclaimed) fees are claimable value, so they count in NAV.
  const value = (paper.side === "X" ? paper.token * activePrice : paper.sol) + (paper.feesSol || 0);

  // `decide()` only needs to know which side is non-zero, not the exact size.
  const amountX = paper.side === "X" && paper.token > 0 ? new BN(1) : new BN(0);
  const amountY = paper.side === "Y" && paper.sol > 0 ? new BN(1) : new BN(0);

  const decision = decide({
    activeId,
    binId: paper.binId,
    amountX,
    amountY,
  });

  const willRebalance = decision.action === "rebalance";
  const applied = willRebalance && allowRebalance;
  if (applied) applyPaperRebalance(paper, decision, priceOfBin);

  return { fill, decision, value, activePrice, applied, feeAccrued };
}

/**
 * Move the paper position to the decision's target bin.
 *
 * Split out from paperStep() so the caller can decide BETWEEN the decision
 * and the move: the rent guard has to see the exact target (after any fill
 * changed the held side) before the position is allowed to move.
 */
function applyPaperRebalance(paper, decision, priceOfBin = null) {
  if (!decision || decision.action !== "rebalance") return false;
  // Rebalancing claims accrued fees into the position (like claimFees on a
  // real remove/redeposit). Without a price function we cannot fold, so the
  // fees simply stay accrued and still count in value.
  if (priceOfBin && paper.feesSol > 0) {
    if (paper.side === "X") paper.token += paper.feesSol / priceOfBin(paper.binId);
    else paper.sol += paper.feesSol;
    paper.feesClaimedSol = (paper.feesClaimedSol || 0) + paper.feesSol;
    paper.feesSol = 0;
  }
  paper.binId = decision.targetBin;
  paper.rebalances += 1;
  return true;
}

function formatPaper(paper, value, activeId, activePrice) {
  const pnl = paper.startSol > 0 ? (value / paper.startSol - 1) * 100 : 0;
  return (
    `PAPER active=${activeId} price=${activePrice.toExponential(4)} bin=${paper.binId} ` +
    `side=${paper.side} value=${value.toFixed(4)} SOL pnl=${pnl.toFixed(2)}% ` +
    `fills=${paper.fills} rebalances=${paper.rebalances} fees~${((paper.feesSol || 0) + (paper.feesClaimedSol || 0)).toFixed(4)} SOL`
  );
}

module.exports = { createPaperPosition, paperStep, applyPaperRebalance, formatPaper };

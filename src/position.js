/**
 * Decide which side a 1-bin position is on.
 *
 * Every rebalance withdraws 100% and claims fees, so fees are not principal.
 * A fee accrued in the opposite token must never make a one-sided position look
 * mixed. When both principal sides are present (the active bin is composed of
 * both tokens), a side worth at most `dustRatio` of the principal value is
 * treated as rounding dust and ignored.
 */
const BN = require("bn.js");

function positionSides({
  principalX,
  principalY,
  feeX = new BN(0),
  feeY = new BN(0),
  valueX = 0,
  valueY = 0,
  dustRatio = 0.001,
}) {
  const totalX = principalX.add(feeX);
  const totalY = principalY.add(feeY);
  const hasX = principalX.gtn(0);
  const hasY = principalY.gtn(0);
  const zero = new BN(0);

  if (hasX && !hasY) {
    return {
      amountX: totalX,
      amountY: zero,
      side: "X",
      ignored: totalY.gtn(0) ? { side: "Y", kind: "fee" } : null,
    };
  }

  if (hasY && !hasX) {
    return {
      amountX: zero,
      amountY: totalY,
      side: "Y",
      ignored: totalX.gtn(0) ? { side: "X", kind: "fee" } : null,
    };
  }

  if (hasX && hasY) {
    const dust = (valueX + valueY) * dustRatio;
    if (valueX <= dust) {
      return {
        amountX: zero,
        amountY: totalY,
        side: "Y",
        ignored: { side: "X", kind: "dust" },
      };
    }
    if (valueY <= dust) {
      return {
        amountX: totalX,
        amountY: zero,
        side: "X",
        ignored: { side: "Y", kind: "dust" },
      };
    }
  }

  return { amountX: totalX, amountY: totalY, side: null, ignored: null };
}

/**
 * Compound-in-place eligibility: the position rests exactly at its target
 * (active+-1) and price has settled there for a tick, but material same-side
 * fees are still sitting unclaimed in the position (e.g. a SOL bid just
 * filled to token: the position rests as an ask at active+1 holding accrued
 * token fees). A self-rebalance (withdraw 100% + claim + redeposit at the
 * same bin) folds them into principal so they sell with the position instead
 * of emerging later as idle opposite-side wallet balances. Thresholds keep
 * dust churn below tx-fee value, and the cooldown stops repeat fires.
 */
function shouldCompoundInPlace({
  atRestingTarget,
  activePaused,
  feeSideSol,
  positionValueSol,
  minFeeSol = 0.00002, // ~4x a rebalance tx fee (5_000 lamports)
  minFeeRatio = 0.001, // 0.1% of position value
  binId = null,
  lastCompoundBinId = null,
  lastCompoundAtMs = 0,
  nowMs = 0,
  cooldownMs = 60_000,
}) {
  if (!atRestingTarget || !activePaused) return false;
  if (!(feeSideSol > minFeeSol)) return false;
  if (!(feeSideSol > positionValueSol * minFeeRatio)) return false;
  if (binId !== null && binId === lastCompoundBinId && nowMs - lastCompoundAtMs < cooldownMs) {
    return false;
  }
  return true;
}

module.exports = { positionSides, shouldCompoundInPlace };

/**
 * Decision logic for the 1-bin ping-pong / trailing single-bin market maker,
 * reconstructed from the observed bot (wallet HEv8...) on pool cC5k...AuJV.
 *
 * Observed on-chain rules (136 decoded rebalances):
 *  - The position is always ONE bin wide.
 *  - The deposited token is always the token the position currently holds (the
 *    bot never swaps; the side flips through the AMM when price crosses the bin).
 *  - After the active bin changes, the resting target is `active - 1` when
 *    holding Y (SOL, bid) or `active + 1` when holding X (TWO, ask).
 *  - The position is NEVER deposited into the active bin itself. Depositing
 *    there (delta 0) makes the program convert part of the deposit to the
 *    opposite token at spot to match the active bin's composition - verified
 *    live: the bin ends up partially swapped with zero accrued fees. Resting
 *    placements stay one bin away (active-1 / active+1), where the position
 *    is single-sided and only changes via real trades that pay fees.
 *  - The position is only rebalanced once it is fully one-sided; while the
 *    active bin equals the position bin the bot waits.
 *  - If the computed target equals the current bin, no transaction is sent.
 */
/**
 * The bin a single-sided position wants to rest at for the current active bin.
 *
 * Single source of truth: decide() uses it, and the bin-array rent guard uses
 * it to predict the next rebalance target BEFORE the move happens (so we can
 * check whether the target bin sits in an array that does not exist yet).
 *
 *   side "X" (holding the token) -> rest at active+1 (ask)
 *   side "Y" (holding SOL)      -> rest at active-1 (bid)
 */
function restingTargetBin({ activeId, side }) {
  const restingDelta = side === "X" ? 1 : -1;
  return activeId + restingDelta;
}

function decide({
  activeId,
  binId,
  amountX,
  amountY,
}) {
  if (binId === null || binId === undefined) {
    return { action: "none", reason: "no bin with liquidity" };
  }

  if (binId === activeId) {
    return {
      action: "none",
      reason: "position bin is the active bin (not fully one-sided yet)",
    };
  }

  let side;
  let amount;
  if (amountX.gtn(0) && amountY.isZero()) {
    side = "X";
    amount = amountX;
  } else if (amountY.gtn(0) && amountX.isZero()) {
    side = "Y";
    amount = amountY;
  } else {
    return {
      action: "none",
      reason: `position is not single-sided (x=${amountX.toString()} y=${amountY.toString()})`,
    };
  }

  const restingDelta = side === "X" ? 1 : -1;
  const targetBin = restingTargetBin({ activeId, side });
  if (targetBin === binId) {
    return {
      action: "none",
      reason: "position already at target bin",
      side,
      delta: restingDelta,
      targetBin,
    };
  }

  return { action: "rebalance", side, delta: restingDelta, targetBin, amount, reason: "resting target" };
}

module.exports = { decide, restingTargetBin };

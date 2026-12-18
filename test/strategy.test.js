const assert = require("assert");
const BN = require("bn.js");
const { decide } = require("../src/strategy");

function run(name, input, expected) {
  const out = decide(input);
  for (const [k, v] of Object.entries(expected)) {
    assert.deepStrictEqual(out[k], v, `${name}: ${k} expected ${v}, got ${out[k]}`);
  }
  console.log("ok -", name);
}

const X = new BN("5000000000");
const Y = new BN("1000000000");
const Z = new BN(0);

// Active changed but the resting ask already sits exactly at active+1 -> no tx
run(
  "X resting exactly at target",
  { activeId: -334, binId: -333, amountX: X, amountY: Z, lastActionActiveId: -335, lastTickActiveId: -335 },
  { action: "none", reason: "position already at target bin" }
);

// Active unchanged: the resting ask simply stays at active+1. There is no
// delta-0 jump into the active bin (that converts part of the deposit at spot
// with zero fee income).
run(
  "X resting at active+1, active unchanged -> stays resting",
  { activeId: -334, binId: -333, amountX: X, amountY: Z },
  { action: "none", reason: "position already at target bin" }
);

// Y bid one bin below active, active unchanged -> stays resting at active-1
run(
  "Y bid at active-1, active unchanged -> stays resting",
  { activeId: -334, binId: -335, amountX: Z, amountY: Y },
  { action: "none", reason: "position already at target bin" }
);

// Active moved onto the resting bid and paused: the resting order stays at
// active-1. It is NOT chased into the active bin (that caused delta-0 chains).
run(
  "Y resting at active-1 after a move, active paused -> stays resting",
  { activeId: -331, binId: -332, amountX: Z, amountY: Y, lastActionActiveId: -335, lastTickActiveId: -331 },
  { action: "none", reason: "position already at target bin" }
);

// Y bid left behind by a rising price -> trail to the new active-1
run(
  "Y bid, active moved up -> trail",
  { activeId: -331, binId: -334, amountX: Z, amountY: Y, lastActionActiveId: -333, lastTickActiveId: -333 },
  { action: "rebalance", side: "Y", delta: -1, targetBin: -332 }
);

// X ask left behind by a falling price -> trail down to the new active+1
run(
  "X ask, active moved down -> trail",
  { activeId: -340, binId: -338, amountX: X, amountY: Z, lastActionActiveId: -339, lastTickActiveId: -339 },
  { action: "rebalance", side: "X", delta: 1, targetBin: -339 }
);

// Crossed bid: price fell through, position is now X above active -> ask at active+1
run(
  "filled bid flipped to X -> place ask",
  { activeId: -338, binId: -336, amountX: X, amountY: Z, lastActionActiveId: -340, lastTickActiveId: -337 },
  { action: "rebalance", side: "X", delta: 1, targetBin: -337 }
);

// Active bin == position bin -> wait for it to become one-sided
run(
  "position at active bin",
  { activeId: -334, binId: -334, amountX: X, amountY: Y, lastActionActiveId: -334, lastTickActiveId: -334 },
  { action: "none", reason: "position bin is the active bin (not fully one-sided yet)" }
);

// Mixed position off active (should not happen with a 1-bin position) -> wait
run(
  "mixed position off active",
  { activeId: -334, binId: -333, amountX: X, amountY: Y, lastActionActiveId: -334, lastTickActiveId: -334 },
  { action: "none" }
);

// Failed rebalance retry: active paused, but position is NOT at the resting
// target, so the bot must retry the resting target, not jump into the active bin.
run(
  "failed rebalance retries the resting target",
  { activeId: -334, binId: -336, amountX: Z, amountY: Y, lastActionActiveId: -330, lastTickActiveId: -334 },
  { action: "rebalance", side: "Y", delta: -1, targetBin: -335 }
);

// No delta-0 shortcut exists: the only target is ever the resting bin.
run(
  "same active as last action -> still resting placement only",
  { activeId: -334, binId: -336, amountX: Z, amountY: Y },
  { action: "rebalance", side: "Y", delta: -1, targetBin: -335 }
);

// Position left behind by a jump -> resting placement at active+1 only
run(
  "X left behind by a jump -> resting placement at active+1",
  { activeId: -334, binId: -336, amountX: X, amountY: Z },
  { action: "rebalance", side: "X", delta: 1, targetBin: -333 }
);

console.log("all strategy tests passed");

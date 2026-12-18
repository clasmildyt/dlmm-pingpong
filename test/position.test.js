const assert = require("assert");
const BN = require("bn.js");
const { positionSides, shouldCompoundInPlace } = require("../src/position");
const { decide } = require("../src/strategy");

function check(name, input, expected) {
  const out = positionSides(input);
  for (const [k, v] of Object.entries(expected)) {
    if (BN.isBN(v)) {
      assert(BN.isBN(out[k]) && out[k].eq(v), `${name}: ${k} expected ${v.toString()}, got ${out[k]}`);
    } else {
      assert.deepStrictEqual(out[k], v, `${name}: ${k} expected ${JSON.stringify(v)}, got ${JSON.stringify(out[k])}`);
    }
  }
  console.log("ok -", name);
  return out;
}

const Z = new BN(0);

// Live incident 2026-12-14 13:07 UTC: the position was 100% X principal but
// held 73,944 lamports of Y fees. The old code added fees to the side amounts
// and refused to rebalance for minutes while the active bin ran away.
const liveX = new BN("1567894174");
const liveFeeX = new BN("114199424");
const liveFeeY = new BN("73944");
const live = check(
  "fee-only Y does not make an X position mixed",
  { principalX: liveX, principalY: Z, feeX: liveFeeX, feeY: liveFeeY, valueX: 0.0047, valueY: 0 },
  {
    side: "X",
    amountX: liveX.add(liveFeeX),
    amountY: Z,
    ignored: { side: "Y", kind: "fee" },
  }
);

const liveDecision = decide({
  activeId: -470,
  binId: -467,
  amountX: live.amountX,
  amountY: live.amountY,
  lastActionActiveId: -467,
  lastTickActiveId: -467,
});
assert.strictEqual(liveDecision.action, "rebalance", "live incident should rebalance");
assert.strictEqual(liveDecision.side, "X");
assert.strictEqual(liveDecision.delta, 1);
assert.strictEqual(liveDecision.targetBin, -469);
console.log("ok - live incident decides to place the X ask");

// Mirror case: Y principal with X fees only.
check(
  "fee-only X does not make a Y position mixed",
  { principalX: Z, principalY: new BN("5000000"), feeX: new BN("59809"), feeY: new BN("2744"), valueX: 0, valueY: 0.005 },
  {
    side: "Y",
    amountX: Z,
    amountY: new BN("5002744"),
    ignored: { side: "X", kind: "fee" },
  }
);

// Both principals present, one is economically negligible -> treat as dust.
check(
  "dust principal X is ignored on a Y position",
  { principalX: new BN("1000"), principalY: new BN("1000000000"), feeX: Z, feeY: new BN("500"), valueX: 0.000003, valueY: 0.005 },
  {
    side: "Y",
    amountX: Z,
    amountY: new BN("1000000500"),
    ignored: { side: "X", kind: "dust" },
  }
);

// Both principals material -> the strategy must keep waiting for a fill.
const mixed = check(
  "material principal on both sides stays mixed",
  { principalX: new BN("1000000000"), principalY: new BN("2000000000"), feeX: Z, feeY: Z, valueX: 0.002, valueY: 0.003 },
  { side: null, amountX: new BN("1000000000"), amountY: new BN("2000000000"), ignored: null }
);
const mixedDecision = decide({
  activeId: -470,
  binId: -469,
  amountX: mixed.amountX,
  amountY: mixed.amountY,
  lastActionActiveId: -470,
  lastTickActiveId: -470,
});
assert.strictEqual(mixedDecision.action, "none");
assert.ok(/not single-sided/.test(mixedDecision.reason));
console.log("ok - material mixed position still waits");

// Clean one-sided position: nothing ignored.
check(
  "clean X position ignores nothing",
  { principalX: new BN("42"), principalY: Z, feeX: Z, feeY: Z, valueX: 0.004, valueY: 0 },
  { side: "X", amountX: new BN("42"), amountY: Z, ignored: null }
);

// Compound-in-place gating: settled at the resting target with material
// same-side fees -> fire once; moving/not settled/dust fees -> never.
const compoundBase = {
  atRestingTarget: true,
  activePaused: true,
  feeSideSol: 0.0001,
  positionValueSol: 0.005,
};
assert.strictEqual(shouldCompoundInPlace(compoundBase), true, "settled + material fee should compound");
assert.strictEqual(
  shouldCompoundInPlace({ ...compoundBase, activePaused: false }),
  false,
  "price still moving -> no compound"
);
assert.strictEqual(
  shouldCompoundInPlace({ ...compoundBase, atRestingTarget: false }),
  false,
  "not at resting target -> no compound"
);
assert.strictEqual(
  shouldCompoundInPlace({ ...compoundBase, feeSideSol: 0.00001 }),
  false,
  "fee below ~4x tx fee -> no compound"
);
assert.strictEqual(
  shouldCompoundInPlace({ ...compoundBase, feeSideSol: 0.00003, positionValueSol: 1 }),
  false,
  "fee below 0.1% of position -> no compound"
);
assert.strictEqual(
  shouldCompoundInPlace({
    ...compoundBase,
    binId: -287,
    lastCompoundBinId: -287,
    lastCompoundAtMs: 1000,
    nowMs: 2000,
  }),
  false,
  "cooldown at same bin -> no repeat fire"
);
assert.strictEqual(
  shouldCompoundInPlace({
    ...compoundBase,
    binId: -287,
    lastCompoundBinId: -287,
    lastCompoundAtMs: 1000,
    nowMs: 62000,
  }),
  true,
  "cooldown expired -> may fire again"
);
console.log("ok - compound-in-place gating");

console.log("all position tests passed");

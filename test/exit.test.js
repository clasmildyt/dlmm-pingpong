const assert = require("assert");
const { verifyExitPlan } = require("../src/exit");

const OWNER = "OwnerAddr11111111111111111111111111111111";
const POOL = "PoolAddr1111111111111111111111111111111111";

function pd(over = {}) {
  return {
    owner: { toBase58: () => OWNER },
    lbPair: { toBase58: () => POOL },
    lowerBinId: -10,
    upperBinId: -10,
    ...over,
  };
}

function run(name, fn) {
  fn();
  console.log("ok -", name);
}

run("matching owner+pool returns removal range", () => {
  const r = verifyExitPlan({ ownerPubkey: OWNER, positionData: pd(), pool: POOL });
  assert.strictEqual(r.fromBinId, -10);
  assert.strictEqual(r.toBinId, -10);
});

run("owner mismatch is rejected", () => {
  assert.throws(
    () => verifyExitPlan({ ownerPubkey: "SomeoneElse111111111111111111111111111", positionData: pd(), pool: POOL }),
    /owner posisi/
  );
});

run("missing wallet is rejected", () => {
  assert.throws(() => verifyExitPlan({ ownerPubkey: null, positionData: pd(), pool: POOL }), /tidak ter-load/);
});

run("pool mismatch is rejected", () => {
  assert.throws(
    () =>
      verifyExitPlan({
        ownerPubkey: OWNER,
        positionData: pd({ lbPair: { toBase58: () => "OtherPool111111111111111111111111111111" } }),
        pool: POOL,
      }),
    /bukan/
  );
});

run("invalid range is rejected", () => {
  assert.throws(
    () => verifyExitPlan({ ownerPubkey: OWNER, positionData: pd({ lowerBinId: 5, upperBinId: -5 }), pool: POOL }),
    /range bin tidak valid/
  );
});

console.log("all exit tests passed");

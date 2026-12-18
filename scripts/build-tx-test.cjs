require("dotenv/config");
const { Connection, PublicKey } = require("@solana/web3.js");
const BN = require("bn.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");

(async () => {
  const DLMM = require("@meteora-ag/dlmm");
  const { StrategyType, getLiquidityStrategyParameterBuilder } = DLMM;
  const connection = new Connection(process.env.RPC_URL || "https://solana-rpc.publicnode.com", "confirmed");
  const orig = connection.getMultipleAccountsInfo.bind(connection);
  connection.getMultipleAccountsInfo = async (pks, c) => {
    const out = [];
    for (let i = 0; i < pks.length; i += 10) out.push(...(await orig(pks.slice(i, i + 10), c)));
    return out;
  };

  const dlmm = await DLMM.create(connection, new PublicKey("cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV"), {
    cluster: "mainnet-beta",
    skipSolWrappingOperation: true,
  });
  await dlmm.refetchStates();

  const posPk = new PublicKey(process.env.POSITION || "6xR4Skj7rSbXNAHnEXi1VZLsZUG26bBDwdEyQe4dKCNH");
  const pos = await dlmm.getPosition(posPk);
  const owner = pos.positionData.owner;
  const bin = pos.positionData.positionBinData[0];
  const amountX = new BN(bin.positionXAmount).add(new BN(bin.positionFeeXAmount));
  const amountY = new BN(bin.positionYAmount).add(new BN(bin.positionFeeYAmount));
  const side = amountX.gtn(0) ? "X" : "Y";
  const delta = Number(process.env.DELTA ?? 0);
  console.log("active", dlmm.lbPair.activeId, "bin", bin.binId, "side", side, "x", amountX.toString(), "y", amountY.toString());

  const ataX = getAssociatedTokenAddressSync(dlmm.tokenX.publicKey, owner, false, dlmm.tokenX.owner);
  const ataY = getAssociatedTokenAddressSync(dlmm.tokenY.publicKey, owner, false, dlmm.tokenY.owner);
  console.log("ataX", !!(await connection.getAccountInfo(ataX)), "ataY", !!(await connection.getAccountInfo(ataY)));

  const builder = getLiquidityStrategyParameterBuilder(StrategyType.Spot);
  const d = new BN(delta);
  let deposit;
  if (side === "X") {
    const { base } = builder.findXParameters(amountX, d, d, new BN(dlmm.lbPair.binStep), new BN(dlmm.lbPair.activeId));
    deposit = { minDeltaId: d, maxDeltaId: d, x0: base, y0: new BN(0), deltaX: new BN(0), deltaY: new BN(0), favorXInActiveBin: true };
  } else {
    const { base } = builder.findYParameters(amountY, d, d, new BN(dlmm.lbPair.activeId));
    deposit = { minDeltaId: d, maxDeltaId: d, x0: new BN(0), y0: base, deltaX: new BN(0), deltaY: new BN(0), favorXInActiveBin: false };
  }

  const sim = await dlmm.simulateRebalancePosition(posPk, pos.positionData, true, false, [deposit], [
    { minBinId: new BN(bin.binId), maxBinId: new BN(bin.binId), bps: new BN(10000) },
  ]);
  const built = await dlmm.rebalancePosition(sim, new BN(0), owner, 100);
  console.log("simResult", JSON.stringify(sim.simulationResult, (k, v) => (v && v.constructor && v.constructor.name === "BN" ? v.toString() : v), 2));
  console.log("initBinArrays", built.initBinArrayInstructions.length, "ixs", built.rebalancePositionInstruction.length);
  built.rebalancePositionInstruction.forEach((ix, i) =>
    console.log(i, ix.programId.toBase58().slice(0, 10), "dataLen", ix.data.length, "keys", ix.keys.length)
  );
})().catch((e) => { console.error(e); process.exit(1); });

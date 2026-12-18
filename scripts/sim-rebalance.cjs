require("dotenv/config");
const { Connection, PublicKey, Transaction } = require("@solana/web3.js");
const BN = require("bn.js");

(async () => {
  const DLMM = require("@meteora-ag/dlmm");
  const { StrategyType, getLiquidityStrategyParameterBuilder } = DLMM;
  const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
  const POOL = process.env.POOL || "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
  const POSITION = process.env.POSITION || "2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK";
  const connection = new Connection(RPC, "confirmed");
  const dlmm = await DLMM.create(connection, new PublicKey(POOL), { cluster: "mainnet-beta" });
  const owner = new PublicKey("HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv");
  const pos = await dlmm.getPosition(new PublicKey(POSITION));
  const active = dlmm.lbPair.activeId;
  const bin = pos.positionData.positionBinData.find((b) => b.positionXAmount !== "0");
  const totalX = new BN(bin.positionXAmount).add(new BN(bin.positionFeeXAmount));
  console.log("active", active, "pos bin", bin.binId, "totalX", totalX.toString());

  const delta = 2;
  const builder = getLiquidityStrategyParameterBuilder(StrategyType.Spot);
  const xp = builder.findXParameters(totalX, new BN(delta), new BN(delta), new BN(dlmm.lbPair.binStep), new BN(active));
  console.log("x0", xp.base.toString(), "delta", xp.delta.toString());

  const withdraws = [{ minBinId: new BN(bin.binId), maxBinId: new BN(bin.binId), bps: new BN(10000) }];
  const deposits = [{
    minDeltaId: new BN(delta),
    maxDeltaId: new BN(delta),
    x0: xp.base,
    y0: new BN(0),
    deltaX: xp.delta,
    deltaY: new BN(0),
    favorXInActiveBin: true,
  }];
  const sim = await dlmm.simulateRebalancePosition(new PublicKey(POSITION), pos.positionData, true, false, deposits, withdraws);
  console.log("sim withdraw", sim.simulationResult.actualAmountXWithdrawn.toString(), sim.simulationResult.actualAmountYWithdrawn.toString());
  console.log("sim deposit", sim.simulationResult.actualAmountXDeposited.toString(), sim.simulationResult.actualAmountYDeposited.toString());
  console.log("params", JSON.stringify(sim.simulationResult.depositParams));
  const txs = await dlmm.rebalancePosition(sim, new BN(0), owner, 1);
  console.log("txs", txs.length);
  const tx = txs[0];
  console.log("feePayer", tx.feePayer?.toBase58());
  console.log("ix count", tx.instructions.length);
  tx.instructions.forEach((ix, i) => console.log(i, ix.programId.toBase58(), ix.keys.map(k => k.pubkey.toBase58().slice(0, 8)).join(",")));
  const res = await connection.simulateTransaction(tx, undefined, { sigVerify: false, replaceRecentBlockhash: true });
  console.log("err", JSON.stringify(res.value.err), "units", res.value.unitsConsumed);
  console.log((res.value.logs || []).slice(-15).join("\n"));
})().catch((e) => { console.error(e); process.exit(1); });

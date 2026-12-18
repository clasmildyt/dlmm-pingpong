require("dotenv/config");
const { Connection, PublicKey } = require("@solana/web3.js");
const BN = require("bn.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");

(async () => {
  const DLMM = require("@meteora-ag/dlmm");
  const { StrategyType, getLiquidityStrategyParameterBuilder } = DLMM;
  const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
  const POOL = process.env.POOL || "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
  const POSITION = process.env.POSITION || "2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK";
  const OWNER = new PublicKey("HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv");
  const connection = new Connection(RPC, "confirmed");
  const dlmm = await DLMM.create(connection, new PublicKey(POOL), { cluster: "mainnet-beta" });
  const pos = await dlmm.getPosition(new PublicKey(POSITION));
  const active = dlmm.lbPair.activeId;
  const bin = pos.positionData.positionBinData.find((b) => b.positionXAmount !== "0");
  const totalX = new BN(bin.positionXAmount).add(new BN(bin.positionFeeXAmount));
  console.log("active", active, "pos bin", bin.binId, "totalX", totalX.toString());

  const ataY = getAssociatedTokenAddressSync(dlmm.tokenY.publicKey, OWNER);
  const ataX = getAssociatedTokenAddressSync(dlmm.tokenX.publicKey, OWNER);
  const iy = await connection.getAccountInfo(ataY);
  const ix = await connection.getAccountInfo(ataX);
  console.log("ataX", ataX.toBase58(), "exists", !!ix);
  console.log("ataY", ataY.toBase58(), "exists", !!iy);

  const delta = 2;
  const builder = getLiquidityStrategyParameterBuilder(StrategyType.Spot);
  const xp = builder.findXParameters(totalX, new BN(delta), new BN(delta), new BN(dlmm.lbPair.binStep), new BN(active));
  console.log("x0", xp.base.toString(), "delta", xp.delta.toString());

  const withdraws = [{ minBinId: new BN(bin.binId), maxBinId: new BN(bin.binId), bps: new BN(10000) }];
  const deposits = [{
    minDeltaId: new BN(delta), maxDeltaId: new BN(delta),
    x0: xp.base, y0: new BN(0), deltaX: xp.delta, deltaY: new BN(0),
    favorXInActiveBin: true,
  }];
  const sim = await dlmm.simulateRebalancePosition(new PublicKey(POSITION), pos.positionData, true, false, deposits, withdraws);
  console.log(JSON.stringify(sim.simulationResult, (k, v) => (v && v.type === "Buffer" ? "<buf>" : v), 2).slice(0, 4000));
})().catch((e) => { console.error(e); process.exit(1); });

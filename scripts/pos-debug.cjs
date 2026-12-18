require("dotenv/config");
const { Connection, PublicKey } = require("@solana/web3.js");
const BN = require("bn.js");

(async () => {
  const DLMM = require("@meteora-ag/dlmm");
  const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
  const connection = new Connection(RPC, "confirmed");
  const pool = await DLMM.create(connection, new PublicKey("cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV"), { cluster: "mainnet-beta" });
  const p = await pool.getPosition(new PublicKey("2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK"));
  console.log("active", pool.lbPair.activeId, "lower", p.positionData.lowerBinId, "upper", p.positionData.upperBinId, "bins", p.positionData.positionBinData.length);
  for (const b of p.positionData.positionBinData) {
    if (b.positionXAmount !== "0" || b.positionYAmount !== "0" || b.positionFeeXAmount !== "0" || b.positionFeeYAmount !== "0") {
      console.log(JSON.stringify({ binId: b.binId, x: b.positionXAmount, y: b.positionYAmount, fx: b.positionFeeXAmount, fy: b.positionFeeYAmount, price: b.price }));
    }
  }
  const bin = p.positionData.positionBinData.find((b) => b.positionXAmount !== "0");
  if (bin) {
    const totalX = new BN(bin.positionXAmount).add(new BN(bin.positionFeeXAmount));
    console.log("firstXbin", bin.binId, "totalX", totalX.toString(), "inRange", bin.binId >= p.positionData.lowerBinId && bin.binId <= p.positionData.upperBinId);
  }
})().catch((e) => { console.error(e); process.exit(1); });

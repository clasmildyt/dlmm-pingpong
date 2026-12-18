require("dotenv/config");
const { Connection, PublicKey } = require("@solana/web3.js");

(async () => {
  const DLMM = require("@meteora-ag/dlmm");
  const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
  const POOL = process.env.POOL || "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
  const POSITION = process.env.POSITION || "2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK";

  const connection = new Connection(RPC, "confirmed");
  const dlmm = await DLMM.create(connection, new PublicKey(POOL), { cluster: "mainnet-beta" });

  console.log("pool", dlmm.pubkey.toBase58());
  console.log("activeId", dlmm.lbPair.activeId, "binStep", dlmm.lbPair.binStep);
  console.log("tokenX", dlmm.tokenX.publicKey.toBase58(), "decimals", dlmm.tokenX.mint.decimals);
  console.log("tokenY", dlmm.tokenY.publicKey.toBase58(), "decimals", dlmm.tokenY.mint.decimals);

  const pos = await dlmm.getPosition(new PublicKey(POSITION));
  console.log("position owner", pos.positionData.owner?.toBase58?.() || pos.positionData.owner);
  console.log("lowerBinId", pos.positionData.lowerBinId, "upperBinId", pos.positionData.upperBinId);
  for (const b of pos.positionData.positionBinData) {
    if (b.positionXAmount !== "0" || b.positionYAmount !== "0" || b.positionFeeXAmount !== "0" || b.positionFeeYAmount !== "0") {
      console.log("bin", b.binId, "x", b.positionXAmount, "y", b.positionYAmount, "feeX", b.positionFeeXAmount, "feeY", b.positionFeeYAmount);
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });

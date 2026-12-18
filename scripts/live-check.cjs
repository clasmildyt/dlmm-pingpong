require("dotenv/config");
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const { loadKeypair } = require("../src/wallet");

const POOL = new PublicKey(process.env.POOL || "FQVTmjvKs4DX6MKSUvtFdAc5dqhaycFEp71NFJjchSFu");
const POSITION = new PublicKey(process.env.POSITION || "CxTYk3L5uvKRVz7ivqhq5u574kg6c2FF1Y3gihhheaQ1");
const RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";

(async () => {
  const c = new Connection(RPC, "confirmed");
  const owner = loadKeypair(process.env.WALLET);
  console.log("wallet", owner.publicKey.toBase58());
  console.log("balance", (await c.getBalance(owner.publicKey)) / 1e9, "SOL");

  const d = await DLMM.create(c, POOL, { cluster: "mainnet-beta", skipSolWrappingOperation: true });
  console.log("pool", POOL.toBase58(), "active", d.lbPair.activeId, "binStep", d.lbPair.binStep);
  console.log("x", d.tokenX.publicKey.toBase58(), "dec", d.tokenX.mint.decimals);
  console.log("y", d.tokenY.publicKey.toBase58(), "dec", d.tokenY.mint.decimals);

  const pos = await d.getPosition(POSITION);
  console.log("position owner", pos.positionData.owner.toBase58());
  console.log("positionData keys", Object.keys(pos.positionData).join(","));
  console.log("position lbPair", pos.positionData.lbPair ? pos.positionData.lbPair.toBase58() : "(n/a)");
  console.log("bins", pos.positionData.lowerBinId, "-", pos.positionData.upperBinId);
  for (const b of pos.positionData.positionBinData) {
    console.log("bin", b.binId, "x", b.positionXAmount, "y", b.positionYAmount, "feeX", b.positionFeeXAmount, "feeY", b.positionFeeYAmount, "liq", String(b.positionLiquidity));
  }

  console.log("--- wallet signatures ---");
  const sigs = await c.getSignaturesForAddress(owner.publicKey, { limit: 8 });
  for (const s of sigs) {
    console.log(
      new Date(s.blockTime * 1000).toISOString(),
      s.signature,
      "slot", s.slot,
      "err", s.err ? JSON.stringify(s.err).slice(0, 200) : "ok",
      "memo", s.memo || ""
    );
  }

  console.log("--- position signatures ---");
  const psigs = await c.getSignaturesForAddress(POSITION, { limit: 8 });
  for (const s of psigs) {
    console.log(
      new Date(s.blockTime * 1000).toISOString(),
      s.signature,
      "slot", s.slot,
      "err", s.err ? JSON.stringify(s.err).slice(0, 200) : "ok"
    );
  }
})().catch((e) => console.error("ERR", e.stack || e));

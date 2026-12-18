/**
 * One-shot live exit: remove 100% liquidity from a position, claim fees,
 * and close the position account if it ends up empty.
 *
 * Safety guards (deliberately boring):
 *  - Without `--yes` this only prints the plan. It never signs anything.
 *  - The position owner must equal the WALLET pubkey from .env, otherwise
 *    the script aborts before building any transaction.
 *  - It only removes liquidity; it does not swap the proceeds. Token X
 *    proceeds land in the wallet ATA and must be handled separately
 *    (the supervisor journals their estimated SOL value at exit time).
 *
 * Usage:
 *   node src/exit.js --pool=<addr> --position=<addr>          (dry plan)
 *   node src/exit.js --pool=<addr> --position=<addr> --yes    (execute)
 */
require("dotenv").config();
const BN = require("bn.js");
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const { loadKeypair } = require("./wallet");

const RPC_URL = process.env.RPC_URL || "https://solana-rpc.publicnode.com";
const TX_RPC_URL = process.env.TX_RPC_URL || "";

// Public RPCs may cap getMultipleAccountsInfo at 10/call while DLMM
// refetchStates/remove building requests more; chunk transparently.
function patchChunkedGetMultiple(conn, chunkSize) {
  const orig = conn.getMultipleAccountsInfo.bind(conn);
  conn.getMultipleAccountsInfo = async (pubkeys, commitment) => {
    const out = [];
    for (let i = 0; i < pubkeys.length; i += chunkSize) {
      out.push(...(await orig(pubkeys.slice(i, i + chunkSize), commitment)));
    }
    return out;
  };
}

function parseArgs(argv) {
  const out = {};
  for (const a of argv.slice(2)) {
    if (a === "--yes") out.yes = true;
    else if (a.startsWith("--pool=")) out.pool = a.slice("--pool=".length);
    else if (a.startsWith("--position=")) out.position = a.slice("--position=".length);
    else if (a === "--yes=true") out.yes = true;
  }
  return out;
}

/**
 * Pure verification of an exit plan against a fetched position.
 * Throws on any mismatch; returns the removal range otherwise.
 */
function verifyExitPlan({ ownerPubkey, positionData, pool }) {
  if (!ownerPubkey) throw new Error("WALLET tidak ter-load; exit ditolak");
  if (!positionData) throw new Error("data posisi kosong; exit ditolak");
  const owner = positionData.owner?.toBase58?.() || String(positionData.owner);
  if (owner !== ownerPubkey) {
    throw new Error(`owner posisi ${owner} != wallet ${ownerPubkey}; exit ditolak`);
  }
  const lbPair = positionData.lbPair?.toBase58?.() || String(positionData.lbPair || "");
  if (pool && lbPair && lbPair !== pool) {
    throw new Error(`posisi untuk pool ${lbPair}, bukan ${pool}; exit ditolak`);
  }
  const fromBinId = Number(positionData.lowerBinId);
  const toBinId = Number(positionData.upperBinId);
  if (!Number.isFinite(fromBinId) || !Number.isFinite(toBinId) || toBinId < fromBinId) {
    throw new Error(`range bin tidak valid ${fromBinId}..${toBinId}`);
  }
  return { fromBinId, toBinId };
}

async function main() {
  const args = parseArgs(process.argv);
  const poolAddr = args.pool || process.env.POOL;
  const positionAddr = args.position || process.env.POSITION || "";
  if (!poolAddr) throw new Error("--pool=<addr> wajib (atau POOL di .env)");
  if (!positionAddr) throw new Error("--position=<addr> wajib (atau POSITION di .env)");

  const owner = loadKeypair(process.env.WALLET || "");
  const ownerPubkey = owner ? owner.publicKey.toBase58() : null;
  const readConn = new Connection(RPC_URL, "confirmed");
  patchChunkedGetMultiple(readConn, 10);
  const txConn = TX_RPC_URL && TX_RPC_URL !== RPC_URL ? new Connection(TX_RPC_URL, "confirmed") : readConn;
  if (txConn !== readConn) patchChunkedGetMultiple(txConn, 100);
  const dlmm = await DLMM.create(txConn, new PublicKey(poolAddr), { cluster: "mainnet-beta" });
  await dlmm.refetchStates();

  const positionPk = new PublicKey(positionAddr);
  let pos;
  try {
    pos = await dlmm.getPosition(positionPk);
  } catch (e) {
    const msg = String((e && e.message) || e);
    // "Not found" (already closed) is a successful no-op; any other error
    // (RPC down, decode failure) must NOT look like a finished exit.
    if (msg.includes("not found") || msg.includes("could not find")) {
      console.log(`posisi ${positionAddr} tidak ditemukan (sudah tutup)`);
      return;
    }
    throw e;
  }
  const plan = verifyExitPlan({ ownerPubkey, positionData: pos.positionData, pool: poolAddr });
  console.log(`exit plan: pool=${poolAddr} position=${positionAddr}`);
  console.log(
    `range bin ${plan.fromBinId}..${plan.toBinId} (remove 100%, claim fee, close-if-empty)`
  );
  console.log(`totalX=${pos.positionData.totalXAmount} totalY=${pos.positionData.totalYAmount}`);

  // Empty-position guard: SDK removeLiquidity dereferences the first active
  // bin and throws on a fully empty position. Handle it explicitly instead.
  const totalRaw =
    (pos.positionData.positionBinData || []).reduce((s, b) => {
      return (
        s +
        BigInt(b.positionXAmount || 0) +
        BigInt(b.positionYAmount || 0) +
        BigInt(b.positionFeeXAmount || 0) +
        BigInt(b.positionFeeYAmount || 0)
      );
    }, 0n);
  const isEmpty = totalRaw === 0n;

  if (!args.yes) {
    console.log(
      isEmpty
        ? "DRY (tanpa --yes): posisi kosong; dengan --yes hanya closePositionIfEmpty (reclaim rent)."
        : "DRY (tanpa --yes): tidak ada transaksi yang dikirim."
    );
    return;
  }
  if (!owner) throw new Error("WALLET wajib untuk eksekusi live");

  if (isEmpty) {
    const closeTx = await dlmm.closePositionIfEmpty({ owner: owner.publicKey, position: pos });
    closeTx.feePayer = owner.publicKey;
    const { blockhash } = await txConn.getLatestBlockhash("processed");
    closeTx.recentBlockhash = blockhash;
    closeTx.sign(owner);
    const sig = await txConn.sendRawTransaction(closeTx.serialize(), { skipPreflight: false, maxRetries: 3 });
    await txConn.confirmTransaction(sig, "confirmed");
    console.log(`posisi kosong ditutup (${sig})`);
    return;
  }

  const txs = await dlmm.removeLiquidity({
    user: owner.publicKey,
    position: positionPk,
    fromBinId: plan.fromBinId,
    toBinId: plan.toBinId,
    bps: new BN(10000),
    shouldClaimAndClose: true,
    skipUnwrapSOL: false,
  });
  console.log(`membangun ${txs.length} transaksi remove...`);
  for (const tx of txs) {
    tx.feePayer = owner.publicKey;
    const { blockhash } = await txConn.getLatestBlockhash("processed");
    tx.recentBlockhash = blockhash;
    tx.sign(owner);
    const sig = await txConn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    console.log(`terkirim ${sig}`);
    await txConn.confirmTransaction(sig, "confirmed");
    console.log(`terkonfirmasi ${sig}`);
  }

  // Close the (now empty) position account to reclaim rent, if it still exists.
  try {
    const still = await dlmm.getPosition(positionPk);
    const closeTx = await dlmm.closePositionIfEmpty({
      owner: owner.publicKey,
      position: still,
    });
    closeTx.feePayer = owner.publicKey;
    const { blockhash } = await txConn.getLatestBlockhash("processed");
    closeTx.recentBlockhash = blockhash;
    closeTx.sign(owner);
    const sig = await txConn.sendRawTransaction(closeTx.serialize(), { skipPreflight: false, maxRetries: 3 });
    await txConn.confirmTransaction(sig, "confirmed");
    console.log(`posisi ditutup (${sig})`);
  } catch (e) {
    console.log(`close-if-empty dilewati: ${String(e.message || e).slice(0, 200)}`);
  }
  console.log(
    "exit selesai. Proceeds (termasuk token X) ada di wallet ATA; swap kembali ke SOL: " +
      `node src/swap.js --pool=${poolAddr} --yes`
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error("exit gagal:", e.message || e);
    process.exit(1);
  });
}

module.exports = { parseArgs, verifyExitPlan };

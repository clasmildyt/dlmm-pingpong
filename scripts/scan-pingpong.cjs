require("dotenv/config");
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58");

// Usage: node scripts/scan-pingpong.cjs [--pool=ADDR] [--sigs=3000] [--concurrency=5] [--only-open]
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v === undefined ? true : v];
  })
);
const POOL_ADDR = args.pool || process.env.POOL || "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
// Prefer TX_RPC_URL (may be a paid endpoint) for the heavy scan; never log it.
const RPC = process.env.TX_RPC_URL || process.env.RPC_URL || "https://solana-rpc.publicnode.com";
const MAX_SIGS = parseInt(args.sigs || "3000", 10);
const CONC = parseInt(args.concurrency || "5", 10);
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const REBALANCE_DISC = Buffer.from([92, 4, 176, 193, 119, 185, 83, 9]); // rebalance_liquidity

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withRetry(fn, label, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      if (i === tries - 1) { console.error(`WARN ${label}: ${e.message}`); return null; }
      await sleep(500 * (i + 1));
    }
  }
}

async function poolSignatures(conn, poolPk, maxSigs) {
  const all = [];
  let before;
  while (all.length < maxSigs) {
    const limit = Math.min(1000, maxSigs - all.length);
    const page = await withRetry(() => conn.getSignaturesForAddress(poolPk, { limit, before }), "getSignaturesForAddress(pool)");
    if (!page || !page.length) break;
    all.push(...page);
    before = page[page.length - 1].signature;
    if (page.length < limit) break;
  }
  return all;
}

// Raw JSON-RPC fetch: web3.js 1.98 throws on Solana tx version 1.
async function rpcGetTransaction(sig) {
  const r = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}

function parseRebalance(tx) {
  if (!tx || tx.meta?.err) return null;
  const msg = tx.transaction.message;
  if (!msg) return null;
  // legacy & v1: accountKeys + instructions; v0: staticAccountKeys + compiledInstructions + loaded addresses
  let keys, ixs;
  if (Array.isArray(msg.accountKeys)) {
    keys = msg.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey.toBase58()));
    ixs = msg.instructions || [];
  } else {
    const loaded = [
      ...((tx.meta.loadedAddresses || {}).writable || []),
      ...((tx.meta.loadedAddresses || {}).readonly || []),
    ];
    keys = [...(msg.staticAccountKeys || []), ...loaded];
    ixs = (msg.compiledInstructions || []).map((c) => ({ programIdIndex: c.programIdIndex, accounts: c.accounts, data: c.data }));
  }
  const hits = [];
  for (const ix of ixs) {
    const prog = keys[ix.programIdIndex];
    if (prog !== DLMM_PROGRAM) continue;
    let data = null;
    try { data = bs58.decode(ix.data); } catch { continue; }
    if (data.length >= 8 && data.subarray(0, 8).equals(REBALANCE_DISC)) {
      hits.push({
        position: ix.accounts?.length ? keys[ix.accounts[0]] : null, // 1st account of rebalance_liquidity
        nInstr: ixs.length,
      });
    }
  }
  const logs = tx.meta?.logMessages || [];
  const logHit = logs.some((l) => /RebalanceLiquidity|rebalance_liquidity/i.test(l));
  if (!hits.length && !logHit) return null;
  return { signer: keys[0], hits, logHit };
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const poolPk = new PublicKey(POOL_ADDR);
  const dlmm = await DLMM.create(conn, poolPk, { cluster: "mainnet-beta", skipSolWrappingOperation: true });
  const price = (await dlmm.getActiveBin()).price;
  const fmt = (v, d) => Number(BigInt(v)) / 10 ** d;
  console.log(`POOL ${POOL_ADDR}`);
  console.log(`activeId=${dlmm.lbPair.activeId} binStep=${dlmm.lbPair.binStep} priceYperX=${price}`);
  console.log(`tokenX=${dlmm.tokenX.publicKey.toBase58()} dec=${dlmm.tokenX.mint.decimals}`);
  console.log(`tokenY=${dlmm.tokenY.publicKey.toBase58()} dec=${dlmm.tokenY.mint.decimals}`);
  console.log(`now=${new Date().toISOString()}\n`);

  // ---- A. Scan recent pool signatures for rebalance_liquidity ----
  let bySigner = new Map();
  let scanned = 0, fetched = 0, rebalances = 0;
  if (!args["only-open"]) {
    console.log(`--- Scanning up to ${MAX_SIGS} recent pool signatures ---`);
    const sigs = await poolSignatures(conn, poolPk, MAX_SIGS);
    console.log(`got ${sigs.length} sigs, span ${sigs.length ? new Date(sigs[sigs.length - 1].blockTime * 1000).toISOString() : "-"} .. ${sigs.length ? new Date(sigs[0].blockTime * 1000).toISOString() : "-"}`);
    const queue = [...sigs];
    async function worker() {
      while (queue.length) {
        const s = queue.shift();
        scanned++;
        if (s.err) continue;
        const tx = await withRetry(() => rpcGetTransaction(s.signature), `tx ${s.signature.slice(0, 12)}`, 3);
        if (!tx) continue;
        fetched++;
        const r = parseRebalance(tx);
        if (!r) continue;
        rebalances++;
        const e = bySigner.get(r.signer) || { signer: r.signer, count: 0, first: s.blockTime, last: s.blockTime, positions: new Set(), sigs: [] };
        e.count++;
        e.first = Math.min(e.first, s.blockTime); e.last = Math.max(e.last, s.blockTime);
        for (const h of r.hits) if (h.position) e.positions.add(h.position);
        e.sigs.push({ sig: s.signature, t: s.blockTime, positions: r.hits.map((h) => h.position) });
        bySigner.set(r.signer, e);
      }
    }
    await Promise.all(Array.from({ length: CONC }, worker));
    console.log(`scanned=${scanned} fetched=${fetched} rebalanceTx=${rebalances} signers=${bySigner.size}\n`);
    const sorted = [...bySigner.values()].sort((a, b) => b.count - a.count);
    for (const e of sorted) {
      const hrs = ((e.last - e.first) / 3600).toFixed(2);
      console.log(`REBALANCE signer=${e.signer} count=${e.count} span=${new Date(e.first*1000).toISOString()}..${new Date(e.last*1000).toISOString()} (${hrs}h, ${(e.count/Math.max((e.last-e.first)/3600, 0.017)).toFixed(1)}/h) positions=${[...e.positions].join(",")}`);
    }
    console.log("");
  }

  // ---- B. Enumerate currently-open positions, filter 1-bin ----
  console.log(`--- Open positions in pool (1-bin candidates) ---`);
  let openOneBin = [];
  try {
    const { chunkedGetProgramAccounts, positionLbPairFilter, positionV2Filter } = DLMM;
    const accs = await withRetry(() => chunkedGetProgramAccounts(conn, dlmm.program.programId, [positionLbPairFilter(poolPk), positionV2Filter()]), "getProgramAccounts(positions)");
    console.log(`open position accounts: ${accs ? accs.length : "?"}`);
    if (accs) {
      const q = [...accs];
      async function w2() {
        while (q.length) {
          const a = q.shift();
          const pos = await withRetry(() => dlmm.getPosition(a.pubkey), `getPosition ${a.pubkey.toBase58().slice(0,8)}`, 2);
          if (!pos) continue;
          const d = pos.positionData;
          const width = d.upperBinId - d.lowerBinId + 1;
          let x = 0n, y = 0n, fx = 0n, fy = 0n;
          for (const b of d.positionBinData || []) {
            x += BigInt(b.positionXAmount || 0); y += BigInt(b.positionYAmount || 0);
            fx += BigInt(b.positionFeeXAmount || 0); fy += BigInt(b.positionFeeYAmount || 0);
          }
          if (width === 1 && (x > 0n || y > 0n)) {
            openOneBin.push({
              owner: d.owner?.toBase58?.() || String(d.owner),
              position: a.pubkey.toBase58(), bin: d.lowerBinId, delta: d.lowerBinId - Number(dlmm.lbPair.activeId),
              x: x.toString(), y: y.toString(), feeX: fx.toString(), feeY: fy.toString(),
              xUi: fmt(x, dlmm.tokenX.mint.decimals), yUiSol: fmt(y, dlmm.tokenY.mint.decimals),
            });
          }
        }
      }
      await Promise.all(Array.from({ length: CONC }, w2));
    }
  } catch (e) { console.log("open-position enumeration failed:", e.message); }
  openOneBin.sort((a, b) => b.delta - a.delta);
  for (const p of openOneBin) {
    const inScan = bySigner.get(p.owner);
    console.log(`1BIN owner=${p.owner} pos=${p.position} bin=${p.bin} delta=${p.delta >= 0 ? "+" : ""}${p.delta} x=${p.x} y=${p.y} feeX=${p.feeX} feeY=${p.feeY} rebalanceInScan=${inScan ? inScan.count : 0}`);
  }
  console.log(`\n1-bin open positions: ${openOneBin.length}`);

  // ---- C. Known historical wallet ----
  console.log(`\n--- Known historical wallet HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv ---`);
  try {
    const known = new PublicKey("HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv");
    const bal = await conn.getBalance(known);
    console.log(`balance=${(bal/1e9).toFixed(4)} SOL`);
    const { userPositions } = await dlmm.getPositionsByUserAndLbPair(known);
    console.log(`openPositionsInPool=${userPositions.length}`);
    for (const p of userPositions) {
      const d = p.positionData || p;
      console.log(` pos=${p.pubkey?.toBase58?.() || p.positionPubKey?.toBase58?.() || "?"} lower=${d.lowerBinId} upper=${d.upperBinId}`);
    }
    const inScan = bySigner.get(known.toBase58());
    console.log(`rebalanceInScan=${inScan ? inScan.count : 0}`);
    const wsigs = await withRetry(() => conn.getSignaturesForAddress(known, { limit: 10 }), "known wallet sigs");
    if (wsigs) for (const s of wsigs) console.log(` lastTx ${new Date(s.blockTime*1000).toISOString()} ${s.signature.slice(0,16)}.. err=${s.err ? "ERR" : "ok"}`);
  } catch (e) { console.log("known wallet check failed:", e.message); }

  // Machine-readable summary for follow-up
  const summary = {
    pool: POOL_ADDR, activeId: dlmm.lbPair.activeId,
    scan: [...bySigner.values()].map((e) => ({ signer: e.signer, count: e.count, first: e.first, last: e.last, positions: [...e.positions] })),
    openOneBin,
  };
  require("fs").writeFileSync("/tmp/opencode/scan-pingpong-result.json", JSON.stringify(summary, null, 2));
  console.log(`\nsummary -> /tmp/opencode/scan-pingpong-result.json`);
}
main().catch((e) => { console.error("ERR", e.stack || e); process.exit(1); });

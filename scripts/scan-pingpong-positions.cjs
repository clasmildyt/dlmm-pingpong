require("dotenv/config");
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58");
const fs = require("fs");

// Position-centric pingpong scan:
// 1) enumerate ALL open positions of the pool via chunked getProgramAccounts,
//    decode raw PositionV2 (owner@40, lower@7912, upper@7916, shares@72..)
// 2) keep width==1 with share>0
// 3) for each candidate: signature history of the POSITION account (only LP ops touch it)
//    + sample last txs to count rebalance_liquidity vs remove/add/claim
// Usage: node scripts/scan-pingpong-positions.cjs [--pool=ADDR] [--sample=40] [--siglimit=1000]
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v === undefined ? true : v]; }));
const POOL_ADDR = args.pool || "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
const SAMPLE = parseInt(args.sample || "40", 10);
const SIGLIMIT = parseInt(args.siglimit || "1000", 10);
const READ_RPC = process.env.RPC_URL || "https://solana-rpc.publicnode.com";      // DLMM reads
const SCAN_RPC = process.env.TX_RPC_URL || READ_RPC;                               // heavy scans (never logged)
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const REBALANCE_DISC = Buffer.from([92, 4, 176, 193, 119, 185, 83, 9]);

// instruction discriminator -> name, from the SDK IDL object
const IDL_IX = new Map(DLMM.IDL.instructions.map((i) => [Buffer.from(i.discriminator).toString("hex"), i.name]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withRetry(fn, label, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      if (/not found/i.test(e.message)) return null;
      if (i === tries - 1) { console.error(`WARN ${label}: ${String(e.message).slice(0, 160)}`); return null; }
      await sleep(600 * (i + 1));
    }
  }
}
async function rpc(conn, method, params) {
  const r = await fetch(SCAN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}
function ixNames(tx) {
  if (!tx?.transaction?.message) return [];
  const msg = tx.transaction.message;
  let keys, ixs;
  if (Array.isArray(msg.accountKeys)) { keys = msg.accountKeys; ixs = msg.instructions || []; }
  else {
    keys = [...(msg.staticAccountKeys || []), ...((tx.meta.loadedAddresses || {}).writable || []), ...((tx.meta.loadedAddresses || {}).readonly || [])];
    ixs = msg.compiledInstructions || [];
  }
  const names = [];
  const scan = (list) => {
    for (const ix of list) {
      if (keys[ix.programIdIndex] !== DLMM_PROGRAM) continue;
      try {
        const d = bs58.decode(ix.data);
        names.push(IDL_IX.get(d.subarray(0, 8).toString("hex")) || ("disc:" + d.subarray(0, 8).toString("hex")));
      } catch {}
    }
  };
  scan(ixs); // direct bots: rebalance_liquidity is top-level
  for (const g of tx.meta?.innerInstructions || []) scan(g.instructions || []); // wrapper bots: DLMM via CPI
  return names;
}

async function main() {
  const conn = new Connection(READ_RPC, "confirmed");
  const poolPk = new PublicKey(POOL_ADDR);
  const dlmm = await DLMM.create(conn, poolPk, { cluster: "mainnet-beta", skipSolWrappingOperation: true });
  const active = (await dlmm.getActiveBin());
  console.log(`POOL ${POOL_ADDR} activeId=${dlmm.lbPair.activeId} price=${active.price} now=${new Date().toISOString()}\n`);

  const scanConn = new Connection(SCAN_RPC, "confirmed"); // publicnode blocks indexed getProgramAccounts; paid RPC allows it
  const accs = await DLMM.chunkedGetProgramAccounts(scanConn, dlmm.program.programId, [DLMM.positionLbPairFilter(poolPk), DLMM.positionV2Filter()]);
  console.log(`open position accounts (chunked, raw decode): ${accs.length}`);
  const candidates = [];
  const widthHist = {};
  for (const a of accs) {
    const b = a.account.data;
    if (b.length < 7920) continue;
    const owner = new PublicKey(b.subarray(40, 72)).toBase58();
    const lower = b.readInt32LE(7912), upper = b.readInt32LE(7916);
    const width = upper - lower + 1;
    widthHist[width] = (widthHist[width] || 0) + 1;
    if (width !== 1) continue;
    // liquidity share of bin 0 (offset 72, u128) -- nonzero bytes?
    const shareNonzero = b.subarray(72, 88).some((x) => x !== 0);
    candidates.push({ position: a.pubkey.toBase58(), owner, bin: lower, shareNonzero });
  }
  console.log(`width histogram (top): ${Object.entries(widthHist).sort((x,y)=>y[1]-x[1]).slice(0,8).map(([w,c])=>`${w}bin:${c}`).join(" ")}`);
  const live = candidates.filter((c) => c.shareNonzero);
  console.log(`width==1: ${candidates.length}, with share>0: ${live.length}\n`);

  const results = [];
  // include historical known position for comparison (closed account: sig history still queryable)
  const extra = [{ position: "2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK", owner: "HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv", bin: null, historical: true }];
  for (const c of [...live, ...extra]) {
    // signature history of position account (paginate, cap SIGLIMIT)
    const sigs = [];
    let before;
    while (sigs.length < SIGLIMIT) {
      const page = await withRetry(() => rpc(null, "getSignaturesForAddress", [c.position, { limit: Math.min(1000, SIGLIMIT - sigs.length), before }]), `sigs ${c.position.slice(0, 8)}`);
      if (!page || !page.length) break;
      sigs.push(...page);
      before = page[page.length - 1].signature;
      if (page.length < 1000) break;
      await sleep(150);
    }
    const ok = sigs.filter((s) => !s.err && s.blockTime);
    const nowSec = Math.floor(Date.now() / 1000);
    const cntWin = (h) => ok.filter((s) => s.blockTime >= nowSec - h * 3600).length;
    // sample newest txs -> instruction mix
    const mix = {};
    let rebalanceSampled = 0;
    for (const s of ok.slice(0, SAMPLE)) {
      const tx = await withRetry(() => rpc(null, "getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]), `tx ${s.signature.slice(0, 10)}`, 3);
      for (const n of ixNames(tx)) { mix[n] = (mix[n] || 0) + 1; if (n === "rebalance_liquidity") rebalanceSampled++; }
      await sleep(80);
    }
    // current amounts via SDK (only for live candidates, low concurrency sequential)
    let amounts = null;
    if (!c.historical) {
      const pos = await withRetry(() => dlmm.getPosition(new PublicKey(c.position)), `getPosition ${c.position.slice(0, 8)}`, 3);
      if (pos) {
        let x = 0n, y = 0n, fx = 0n, fy = 0n; const bins = [];
        for (const bb of pos.positionData.positionBinData || []) {
          x += BigInt(bb.positionXAmount || 0); y += BigInt(bb.positionYAmount || 0);
          fx += BigInt(bb.positionFeeXAmount || 0); fy += BigInt(bb.positionFeeYAmount || 0);
          if (bb.positionXAmount !== "0" || bb.positionYAmount !== "0") bins.push(bb.binId);
        }
        amounts = { xUi: Number(x) / 10 ** dlmm.tokenX.mint.decimals, ySol: Number(y) / 1e9, feeX: fx.toString(), feeY: fy.toString(), nonEmptyBins: bins.length, span: bins.length ? `${Math.min(...bins)}..${Math.max(...bins)}` : "-" };
      }
    }
    const r = {
      ...c, totalLpTxs: sigs.length, okTxs: ok.length,
      first: ok.length ? new Date(ok[ok.length - 1].blockTime * 1000).toISOString() : null,
      last: ok.length ? new Date(ok[0].blockTime * 1000).toISOString() : null,
      last1h: cntWin(1), last6h: cntWin(6), last24h: cntWin(24),
      sampled: Math.min(SAMPLE, ok.length), rebalanceSampled, mix, amounts,
    };
    results.push(r);
    console.log(`POS ${c.position} owner=${c.owner} bin=${c.bin} delta=${c.bin === null ? "?" : c.bin - dlmm.lbPair.activeId} lpTxs=${r.totalLpTxs} span=${r.first}..${r.last} [1h:${r.last1h} 6h:${r.last6h} 24h:${r.last24h}] rebalanceSampled=${rebalanceSampled}/${r.sampled} mix=${JSON.stringify(mix)} amounts=${amounts ? `x=${amounts.xUi.toFixed(2)} ySOL=${amounts.ySol.toFixed(4)} feeX=${amounts.feeX} feeY=${amounts.feeY} bins=${amounts.span}` : "(closed/n/a)"}`);
  }
  fs.writeFileSync("/tmp/opencode/scan-positions-result.json", JSON.stringify({ pool: POOL_ADDR, activeId: dlmm.lbPair.activeId, totalOpen: accs.length, widthHist, results }, null, 2));
  console.log(`\nsummary -> /tmp/opencode/scan-positions-result.json`);
}
main().catch((e) => { console.error("ERR", e.stack || e); process.exit(1); });

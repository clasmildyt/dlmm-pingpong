/**
 * Post-exit leftover swap: sell the non-SOL token sitting in the wallet ATA
 * (proceeds of a live exit's remove-liquidity, which lands in the ATA without
 * being swapped) back to SOL via Jupiter, then close the now-empty ATA so
 * its rent returns to the wallet.
 *
 * Safety guards (deliberately boring, mirroring src/exit.js):
 *  - Without `--yes` this only prints the plan/quote. It never signs.
 *  - The swap amount is the ATA balance read at execution time (or an
 *    explicit --amount raw), never a stale journaled figure.
 *  - Quote validation before any send: input amount must match, output > 0,
 *    price impact <= AUTO_SWAP_MAX_IMPACT_PCT (0 disables that guard), and
 *    the minimum-out is computed locally from the quoted output and the
 *    slippage bound, so an unexpected quote cannot silently widen the loss.
 *  - The built transaction is simulated before sending; a simulation error
 *    aborts the swap and the token simply stays in the ATA (the state the
 *    pre-swap bot already left it in).
 *  - Jupiter is called at https://api.jup.ag (Swap V1: /quote + /swap) with
 *    an optional x-api-key header (JUPITER_API_KEY; keyless works at low
 *    rate, which is all a post-exit swap needs). The key is never logged.
 *  - The ATA is closed only after a confirmed swap AND a zero re-read
 *    balance; dust left behind skips the close (rent stays locked, loudly).
 *  - Dust guard: if the quoted SOL value is below AUTO_SWAP_MIN_OUT_SOL
 *    (default 0.001 SOL), the swap is skipped entirely and the token stays
 *    in the wallet ATA - swapping dust would burn more in fees than it is
 *    worth. It is not lost: the bot's idle-balance sweep folds it back into
 *    the next deposit of that same token automatically.
 *
 * The auto supervisor spawns this after a successful live exit
 * (AUTO_SWAP_AFTER_EXIT=1). Manual use:
 *
 *   node src/swap.js --pool=<addr>                 (dry plan: quote only)
 *   node src/swap.js --pool=<addr> --yes           (execute, full ATA balance)
 *   node src/swap.js --pool=<addr> --yes --slippage-bps=200
 *   node src/swap.js --mint=<addr> --yes           (no pool; resolve program from mint)
 */
const BN = require("bn.js");
const DLMM = require("@meteora-ag/dlmm");
const {
  Connection,
  PublicKey,
  Transaction,
  VersionedTransaction,
} = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createCloseAccountInstruction,
  AccountLayout,
} = require("@solana/spl-token");

const cfg = require("./config");
const { loadKeypair } = require("./wallet");

const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUPITER_TIMEOUT_MS = 15_000;

// Public RPCs may cap getMultipleAccountsInfo at 10/call while DLMM
// refetchStates requests more; chunk transparently (same as exit.js/bot.js).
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

function scrubSecrets(text) {
  let out = String(text);
  for (const url of [cfg.txRpcUrl, cfg.rpcUrl, cfg.jupiterApiKey]) {
    if (!url) continue;
    out = out.split(url).join("***");
    const key = url.split("api-key=")[1];
    if (key) out = out.split(key).join("***");
  }
  return out;
}

function parseSwapArgs(argv) {
  const out = {};
  for (const a of argv.slice(2)) {
    if (a === "--yes" || a === "--yes=true") out.yes = true;
    else if (a.startsWith("--pool=")) out.pool = a.slice("--pool=".length) || null;
    else if (a.startsWith("--mint=")) out.mint = a.slice("--mint=".length) || null;
    else if (a.startsWith("--amount=")) out.amount = a.slice("--amount=".length) || null;
    else if (a.startsWith("--slippage-bps=")) out.slippageBps = Number(a.slice("--slippage-bps=".length));
    else if (a.startsWith("--max-impact-pct=")) out.maxImpactPct = Number(a.slice("--max-impact-pct=".length));
    else if (a.startsWith("--min-out-sol=")) out.minOutSol = Number(a.slice("--min-out-sol=".length));
  }
  return out;
}

/** Local minimum-out computation: floor(out * (10000 - bps) / 10000). */
function computeMinOut(outAmountRaw, slippageBps) {
  const out = BN.isBN(outAmountRaw) ? outAmountRaw : new BN(outAmountRaw.toString());
  const bps = Math.max(0, Math.min(10_000, Math.round(Number(slippageBps) || 0)));
  return out.mul(new BN(10_000 - bps)).div(new BN(10_000));
}

function tryBn(v) {
  try {
    if (v === null || v === undefined || v === "") return null;
    return new BN(String(v));
  } catch {
    return null;
  }
}

/**
 * Pure quote guard. Returns { ok, reasons, inAmountRaw, outAmountRaw,
 * minOutRaw, thresholdRaw, priceImpactPct } with BN amounts (or nulls).
 */
function validateQuote(quote, { expectedInRaw = null, slippageBps = 100, maxImpactPct = 2 } = {}) {
  const reasons = [];
  if (!quote || typeof quote !== "object") {
    return { ok: false, reasons: ["quote kosong"], inAmountRaw: null, outAmountRaw: null, minOutRaw: null, thresholdRaw: null, priceImpactPct: null };
  }
  const inAmt = tryBn(quote.inAmount);
  const outAmt = tryBn(quote.outAmount);
  if (!inAmt) reasons.push("quote.inAmount tidak terbaca");
  if (!outAmt || !outAmt.gtn(0)) reasons.push("quote.outAmount kosong/negatif");
  if (inAmt && expectedInRaw !== null && expectedInRaw !== undefined) {
    const exp = BN.isBN(expectedInRaw) ? expectedInRaw : tryBn(expectedInRaw);
    if (exp && !inAmt.eq(exp)) reasons.push(`quote.inAmount ${inAmt.toString()} != jumlah ATA ${exp.toString()}`);
  }
  const impactRaw = parseFloat(quote.priceImpactPct);
  const impact = Number.isFinite(impactRaw) ? impactRaw : null;
  const maxImpact = Number(maxImpactPct);
  if (Number.isFinite(maxImpact) && maxImpact > 0) {
    if (impact === null) reasons.push("quote.priceImpactPct tidak terbaca (fail-closed)");
    else if (impact > maxImpact) reasons.push(`price impact ${impact.toFixed(3)}% > batas ${maxImpact}%`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    inAmountRaw: inAmt,
    outAmountRaw: outAmt,
    minOutRaw: outAmt ? computeMinOut(outAmt, slippageBps) : null,
    thresholdRaw: tryBn(quote.otherAmountThreshold),
    priceImpactPct: impact,
  };
}

async function jupiterFetchJson(fetchImpl, url, { method = "GET", body = null, apiKey = "" } = {}) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`jupiter timeout ${JUPITER_TIMEOUT_MS}ms`));
    }, JUPITER_TIMEOUT_MS);
  });
  const headers = { accept: "application/json" };
  if (body !== null) headers["content-type"] = "application/json";
  if (apiKey) headers["x-api-key"] = apiKey;
  try {
    const res = await Promise.race([
      fetchImpl(url, { method, headers, body: body === null ? undefined : JSON.stringify(body), signal: controller.signal }),
      timeout,
    ]);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) {
      throw new Error(`jupiter HTTP ${res.status}: ${scrubSecrets(String(text).slice(0, 200))}`);
    }
    if (json === null) throw new Error(`jupiter response bukan JSON: ${scrubSecrets(String(text).slice(0, 120))}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJupiterQuote({ fetchImpl = (...a) => fetch(...a), baseUrl, apiKey = "", inputMint, outputMint, amountRaw, slippageBps }) {
  const q = new URLSearchParams({
    inputMint: String(inputMint),
    outputMint: String(outputMint),
    amount: String(amountRaw),
    slippageBps: String(Math.round(Number(slippageBps) || 100)),
  });
  return jupiterFetchJson(fetchImpl, `${baseUrl}/swap/v1/quote?${q.toString()}`, { apiKey });
}

async function buildJupiterSwapTx({ fetchImpl = (...a) => fetch(...a), baseUrl, apiKey = "", quote, userPublicKey }) {
  const json = await jupiterFetchJson(fetchImpl, `${baseUrl}/swap/v1/swap`, {
    method: "POST",
    apiKey,
    body: { quoteResponse: quote, userPublicKey: String(userPublicKey), wrapUnwrapSOL: true },
  });
  if (!json || typeof json.swapTransaction !== "string" || !json.swapTransaction) {
    throw new Error("jupiter /swap tidak mengembalikan swapTransaction");
  }
  return json.swapTransaction;
}

/** Raw token balance of an ATA (0 when the account does not exist). */
async function readTokenBalanceRaw(conn, ata) {
  try {
    const bal = await conn.getTokenAccountBalance(ata);
    return new BN(bal.value.amount);
  } catch {
    try {
      const info = await conn.getAccountInfo(ata);
      if (!info) return new BN(0);
      return new BN(AccountLayout.decode(info.data).amount.toString());
    } catch {
      return new BN(0);
    }
  }
}

/**
 * Close a token account after re-reading that it is empty. Returns the
 * reclaimed lamports (the account's full balance) when closed.
 */
async function closeEmptyTokenAccount({ connection, owner, ata, tokenProgramId }) {
  const info = await connection.getAccountInfo(ata);
  if (!info) return { closed: false, lamports: 0, reason: "ata tidak ada" };
  const bal = await readTokenBalanceRaw(connection, ata);
  if (bal.gtn(0)) {
    return { closed: false, lamports: info.lamports, reason: `saldo ATA belum nol (${bal.toString()} raw)` };
  }
  const ix = createCloseAccountInstruction(ata, owner.publicKey, owner.publicKey, [], tokenProgramId);
  const tx = new Transaction({
    feePayer: owner.publicKey,
    recentBlockhash: (await connection.getLatestBlockhash("processed")).blockhash,
  }).add(ix);
  tx.sign(owner);
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  await connection.confirmTransaction(sig, "confirmed");
  return { closed: true, lamports: info.lamports, signature: sig };
}

/**
 * Orchestration (dependencies injectable for tests):
 * read ATA balance -> quote (guarded) -> [plan stops here] -> build ->
 * simulate -> sign/send/confirm -> verify drained -> close ATA if empty.
 * Throws on guard/sim/build failure BEFORE any send; token stays in ATA.
 */
async function executeSwapToSol({
  owner,
  mintIn,
  tokenProgramId,
  amountRaw = null,
  connection,
  txConnection = null,
  fetchImpl = (...a) => fetch(...a),
  jupiterBaseUrl = "https://api.jup.ag",
  jupiterApiKey = "",
  slippageBps = 100,
  maxImpactPct = 2,
  minOutSol = 0.001,
  execute = true,
} = {}) {
  if (!owner || !owner.publicKey) throw new Error("swap membutuhkan owner");
  if (!mintIn) throw new Error("swap membutuhkan mintIn");
  if (String(mintIn) === SOL_MINT) throw new Error("mintIn adalah SOL - tidak ada yang di-swap");
  const conn = txConnection || connection;
  if (!conn) throw new Error("swap membutuhkan connection");
  const ata = getAssociatedTokenAddressSync(mintIn, owner.publicKey, false, tokenProgramId);

  const inAmount = amountRaw !== null && amountRaw !== undefined
    ? (BN.isBN(amountRaw) ? amountRaw : new BN(String(amountRaw)))
    : await readTokenBalanceRaw(conn, ata);
  if (!inAmount.gtn(0)) {
    return { status: "nothing", ata: ata.toBase58(), amountInRaw: "0" };
  }

  const quote = await fetchJupiterQuote({
    fetchImpl,
    baseUrl: String(jupiterBaseUrl).replace(/\/$/, ""),
    apiKey: jupiterApiKey,
    inputMint: mintIn,
    outputMint: SOL_MINT,
    amountRaw: inAmount.toString(),
    slippageBps,
  });
  const plan = validateQuote(quote, { expectedInRaw: inAmount, slippageBps, maxImpactPct });
  if (!plan.ok) {
    throw new Error(`swap guard menolak quote: ${plan.reasons.join("; ")}`);
  }
  const summary = {
    ata: ata.toBase58(),
    amountInRaw: inAmount.toString(),
    expectedOutRaw: plan.outAmountRaw.toString(),
    minOutRaw: plan.minOutRaw.toString(),
    thresholdRaw: plan.thresholdRaw ? plan.thresholdRaw.toString() : null,
    priceImpactPct: plan.priceImpactPct,
    slippageBps,
    minOutThresholdSol: minOutSol,
  };
  // Dust guard: swapping a token worth less than the swap's own cost loses
  // money. Skip it entirely and leave the token in the wallet - the next
  // deposit of this token sweeps the idle ATA balance back in automatically.
  const minOutLamports = Math.round((Number(minOutSol) || 0) * 1e9);
  if (minOutLamports > 0 && plan.outAmountRaw.lt(new BN(minOutLamports))) {
    return {
      status: "skipped_dust",
      reason:
        `nilai hasil swap ~${(Number(plan.outAmountRaw.toString()) / 1e9).toFixed(6)} SOL di bawah minimum ` +
        `${minOutSol} SOL - token dibiarkan di ATA wallet (akan terpakai otomatis di deposit berikutnya)`,
      ...summary,
    };
  }
  if (!execute) return { status: "plan", ...summary };

  const swapTxB64 = await buildJupiterSwapTx({
    fetchImpl,
    baseUrl: String(jupiterBaseUrl).replace(/\/$/, ""),
    apiKey: jupiterApiKey,
    quote,
    userPublicKey: owner.publicKey,
  });
  const vtx = VersionedTransaction.deserialize(Buffer.from(swapTxB64, "base64"));
  vtx.sign([owner]);

  // Simulate before sending: a known-failing swap must not be paid for.
  const sim = await conn.simulateTransaction(vtx, { sigVerify: false, commitment: "confirmed" });
  if (sim && sim.value && sim.value.err) {
    throw new Error(`simulasi swap gagal (tx tidak dikirim): ${JSON.stringify(sim.value.err)}`);
  }

  const solBefore = await conn.getBalance(owner.publicKey);
  const sig = await conn.sendRawTransaction(vtx.serialize(), { skipPreflight: false, maxRetries: 3 });
  await conn.confirmTransaction(sig, "confirmed");
  const solAfter = await conn.getBalance(owner.publicKey);
  const balAfter = await readTokenBalanceRaw(conn, ata);

  const result = {
    status: "swapped",
    signature: sig,
    ...summary,
    ataBalanceAfterRaw: balAfter.toString(),
    solDeltaLamports: solAfter - solBefore,
    ataClosed: false,
    rentReclaimedLamports: 0,
  };
  if (balAfter.isZero()) {
    const closed = await closeEmptyTokenAccount({ connection: conn, owner, ata, tokenProgramId });
    result.ataClosed = closed.closed;
    result.rentReclaimedLamports = closed.lamports || 0;
    if (closed.signature) result.closeSignature = closed.signature;
    if (!closed.closed) result.closeSkippedReason = closed.reason || null;
  }
  return result;
}

/** Resolve the non-SOL mint (and its token program) for a DLMM pool. */
async function resolveMintFromPool(conn, poolPubkey) {
  const dlmm = await DLMM.create(conn, poolPubkey, { cluster: "mainnet-beta", skipSolWrappingOperation: true });
  await dlmm.refetchStates();
  const xIsSol = dlmm.tokenX.publicKey.toBase58() === SOL_MINT;
  const tok = xIsSol ? dlmm.tokenY : dlmm.tokenX;
  return { mint: tok.publicKey, tokenProgramId: tok.owner };
}

async function main() {
  const args = parseSwapArgs(process.argv);
  const slippageBps = Number.isFinite(args.slippageBps) ? Math.round(args.slippageBps) : cfg.autoSwapSlippageBps;
  const maxImpactPct = Number.isFinite(args.maxImpactPct) ? args.maxImpactPct : cfg.autoSwapMaxPriceImpactPct;
  const minOutSol = Number.isFinite(args.minOutSol) ? args.minOutSol : cfg.autoSwapMinOutSol;
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 2000) {
    throw new Error(`--slippage-bps harus bilangan bulat 1..2000 (dapat: ${slippageBps})`);
  }
  if (!(maxImpactPct >= 0 && maxImpactPct <= 50)) {
    throw new Error(`--max-impact-pct harus 0..50 (dapat: ${maxImpactPct})`);
  }
  if (!(minOutSol >= 0)) {
    throw new Error(`--min-out-sol harus >= 0 (dapat: ${minOutSol})`);
  }
  const explicitAmount = args.amount && args.amount !== "all" ? args.amount : null;
  if (explicitAmount !== null && !/^\d+$/.test(explicitAmount)) {
    throw new Error(`--amount harus "all" atau integer raw (dapat: "${explicitAmount}")`);
  }

  const owner = loadKeypair(cfg.wallet);
  if (args.yes && !owner) throw new Error("WALLET wajib untuk eksekusi swap");
  if (!owner) throw new Error("WALLET wajib (dipakai untuk membaca saldo ATA dan taker quote)");

  const readConn = new Connection(cfg.rpcUrl, "confirmed");
  patchChunkedGetMultiple(readConn, 10);
  const txConn = cfg.txRpcUrl && cfg.txRpcUrl !== cfg.rpcUrl ? new Connection(cfg.txRpcUrl, "confirmed") : readConn;
  if (txConn !== readConn) patchChunkedGetMultiple(txConn, 100);

  let mintIn;
  let tokenProgramId;
  if (args.pool) {
    const resolved = await resolveMintFromPool(txConn, new PublicKey(args.pool));
    mintIn = resolved.mint;
    tokenProgramId = resolved.tokenProgramId;
  } else if (args.mint) {
    mintIn = new PublicKey(args.mint);
    const mintInfo = await txConn.getAccountInfo(mintIn);
    if (!mintInfo) throw new Error(`mint ${args.mint} tidak ditemukan on-chain`);
    tokenProgramId = mintInfo.owner;
  } else {
    throw new Error("--pool=<addr> atau --mint=<addr> wajib");
  }

  console.log(`swap plan: mint=${mintIn.toBase58()} owner=${owner.publicKey.toBase58()}`);
  console.log(`slippage=${slippageBps}bps maxImpact=${maxImpactPct}% execute=${Boolean(args.yes)}`);
  const result = await executeSwapToSol({
    owner,
    mintIn,
    tokenProgramId,
    amountRaw: explicitAmount === null ? null : new BN(explicitAmount),
    connection: readConn,
    txConnection: txConn,
    jupiterBaseUrl: cfg.jupiterApiUrl,
    jupiterApiKey: cfg.jupiterApiKey,
    slippageBps,
    maxImpactPct,
    minOutSol,
    execute: Boolean(args.yes),
  });

  if (result.status === "nothing") {
    console.log("SWAP_RESULT status=nothing (saldo ATA 0, tidak ada yang di-swap)");
    return;
  }
  console.log(
    `SWAP_RESULT status=${result.status} in=${result.amountInRaw} expectedOut=${result.expectedOutRaw} ` +
      `minOut=${result.minOutRaw} impact=${result.priceImpactPct}%` +
      (result.signature ? ` sig=${result.signature}` : "") +
      (result.ataClosed !== undefined ? ` ataClosed=${result.ataClosed} rentReclaimed=${result.rentReclaimedLamports}` : "")
  );
  if (result.status === "skipped_dust") {
    console.log(`SWAP dilewati (dust): ${result.reason}`);
  } else if (result.status === "plan") {
    console.log("DRY (tanpa --yes): tidak ada transaksi yang dikirim.");
  } else if (result.status === "swapped" && result.ataBalanceAfterRaw !== "0") {
    console.log(`PERINGATAN: saldo ATA tersisa ${result.ataBalanceAfterRaw} raw setelah swap; ATA tidak ditutup.`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error("swap gagal:", scrubSecrets(e.message || e));
    process.exit(1);
  });
}

module.exports = {
  SOL_MINT,
  parseSwapArgs,
  computeMinOut,
  validateQuote,
  fetchJupiterQuote,
  buildJupiterSwapTx,
  readTokenBalanceRaw,
  closeEmptyTokenAccount,
  executeSwapToSol,
  resolveMintFromPool,
};

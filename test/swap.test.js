const assert = require("assert");
const BN = require("bn.js");
const { Keypair, PublicKey, TransactionMessage, VersionedTransaction } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");

const {
  SOL_MINT,
  parseSwapArgs,
  computeMinOut,
  validateQuote,
  executeSwapToSol,
} = require("../src/swap");

// --- arg parsing -----------------------------------------------------------
assert.deepStrictEqual(parseSwapArgs(["node", "swap.js", "--pool=ABC", "--yes", "--slippage-bps=200"]), {
  pool: "ABC",
  yes: true,
  slippageBps: 200,
});
assert.deepStrictEqual(parseSwapArgs(["node", "swap.js", "--mint=XYZ", "--amount=all"]), {
  mint: "XYZ",
  amount: "all",
});
assert.deepStrictEqual(parseSwapArgs(["node", "swap.js", "--unknown=1"]), {});
console.log("ok - parseSwapArgs");

// --- min-out math ----------------------------------------------------------
assert.strictEqual(computeMinOut(new BN(1_000_000), 100).toString(), "990000");
assert.strictEqual(computeMinOut(new BN(1_000_000), 0).toString(), "1000000");
assert.strictEqual(computeMinOut(new BN(999), 50).toString(), "994"); // floor(999*9950/10000)
console.log("ok - computeMinOut floor dengan slippage bps");

// --- quote guard -----------------------------------------------------------
{
  const good = { inAmount: "1000000", outAmount: "500000", otherAmountThreshold: "495000", priceImpactPct: "0.5" };
  const v = validateQuote(good, { expectedInRaw: new BN(1_000_000), slippageBps: 100, maxImpactPct: 2 });
  assert.strictEqual(v.ok, true, JSON.stringify(v.reasons));
  assert.strictEqual(v.minOutRaw.toString(), "495000");
  assert.strictEqual(v.priceImpactPct, 0.5);

  const impactful = validateQuote({ ...good, priceImpactPct: "5.2" }, { slippageBps: 100, maxImpactPct: 2 });
  assert.strictEqual(impactful.ok, false);
  assert.ok(impactful.reasons.some((r) => r.includes("price impact")));

  const mismatched = validateQuote(good, { expectedInRaw: new BN(999), slippageBps: 100, maxImpactPct: 2 });
  assert.strictEqual(mismatched.ok, false);
  assert.ok(mismatched.reasons.some((r) => r.includes("inAmount")));

  const noImpact = validateQuote({ inAmount: "1", outAmount: "2" }, { slippageBps: 100, maxImpactPct: 2 });
  assert.strictEqual(noImpact.ok, false, "impact tidak terbaca harus fail-closed");

  const noImpactGuard = validateQuote({ inAmount: "1", outAmount: "2" }, { slippageBps: 100, maxImpactPct: 0 });
  assert.strictEqual(noImpactGuard.ok, true, "maxImpact 0 menonaktifkan guard impact");
  console.log("ok - validateQuote: impact, mismatch, dan fail-closed");
}

// --- orchestration with fakes ---------------------------------------------
const owner = Keypair.generate();
const MINT = Keypair.generate().publicKey;
const dummyMsg = new TransactionMessage({
  payerKey: owner.publicKey,
  recentBlockhash: "11111111111111111111111111111111",
  instructions: [],
}).compileToV0Message();
const dummyB64 = Buffer.from(new VersionedTransaction(dummyMsg).serialize()).toString("base64");

function fakeConn(state) {
  return {
    async getTokenAccountBalance() {
      return { value: { amount: state.swapped ? "0" : "1000000" } };
    },
    async getAccountInfo() {
      return { lamports: 754550, data: Buffer.alloc(165) };
    },
    async simulateTransaction() {
      return { value: { err: null } };
    },
    async sendRawTransaction() {
      state.sends++;
      if (!state.swapped) state.swapped = true;
      return `sig${state.sends}`;
    },
    async confirmTransaction() {
      return {};
    },
    async getBalance() {
      return state.swapped ? 10_490_000 : 10_000_000;
    },
    async getLatestBlockhash() {
      return { blockhash: "11111111111111111111111111111111" };
    },
  };
}

function fakeFetch(state, quoteOverrides = {}) {
  const quote = {
    inAmount: "1000000",
    outAmount: "5000000",
    otherAmountThreshold: "4950000",
    priceImpactPct: "0.5",
    ...quoteOverrides,
  };
  return async (url) => {
    state.fetchCalls++;
    const isQuote = String(url).includes("/quote?");
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(isQuote ? quote : { swapTransaction: dummyB64 }),
      json: async () => (isQuote ? quote : { swapTransaction: dummyB64 }),
    };
  };
}

(async () => {
  // Plan mode: quote fetched and guarded, but nothing is built or sent.
  {
    const state = { sends: 0, swapped: false, fetchCalls: 0 };
    const res = await executeSwapToSol({
      owner,
      mintIn: MINT,
      tokenProgramId: TOKEN_PROGRAM_ID,
      connection: fakeConn(state),
      fetchImpl: fakeFetch(state),
      slippageBps: 100,
      maxImpactPct: 2,
      execute: false,
    });
    assert.strictEqual(res.status, "plan");
    assert.strictEqual(res.expectedOutRaw, "5000000");
    assert.strictEqual(res.minOutRaw, "4950000");
    assert.strictEqual(state.sends, 0, "plan mode tidak boleh mengirim tx");
    console.log("ok - executeSwapToSol plan mode: quote saja, 0 tx");
  }

  // Happy path: swap drains ATA, then ATA closed and rent reclaimed.
  {
    const state = { sends: 0, swapped: false, fetchCalls: 0 };
    const res = await executeSwapToSol({
      owner,
      mintIn: MINT,
      tokenProgramId: TOKEN_PROGRAM_ID,
      connection: fakeConn(state),
      fetchImpl: fakeFetch(state),
      slippageBps: 100,
      maxImpactPct: 2,
      execute: true,
    });
    assert.strictEqual(res.status, "swapped");
    assert.strictEqual(res.amountInRaw, "1000000");
    assert.strictEqual(res.ataBalanceAfterRaw, "0");
    assert.strictEqual(res.ataClosed, true);
    assert.strictEqual(res.rentReclaimedLamports, 754550);
    assert.strictEqual(state.sends, 2, "swap tx + close ATA tx");
    console.log("ok - executeSwapToSol: swap tuntas, ATA ditutup, rent kembali");
  }

  // Guard rejection: excessive price impact aborts BEFORE any send.
  {
    const state = { sends: 0, swapped: false, fetchCalls: 0 };
    await assert.rejects(
      () =>
        executeSwapToSol({
          owner,
          mintIn: MINT,
          tokenProgramId: TOKEN_PROGRAM_ID,
          connection: fakeConn(state),
          fetchImpl: fakeFetch(state, { priceImpactPct: "9.9" }),
          slippageBps: 100,
          maxImpactPct: 2,
          execute: true,
        }),
      /guard menolak/
    );
    assert.strictEqual(state.sends, 0, "quote ditolak tidak boleh mengirim tx");
    console.log("ok - guard impact menolak sebelum pengiriman apa pun");
  }

  // Empty ATA: nothing to do, no quote fetch at all.
  {
    const state = { sends: 0, swapped: true, fetchCalls: 0 };
    const res = await executeSwapToSol({
      owner,
      mintIn: MINT,
      tokenProgramId: TOKEN_PROGRAM_ID,
      connection: fakeConn(state),
      fetchImpl: fakeFetch(state),
      execute: true,
    });
    assert.strictEqual(res.status, "nothing");
    assert.strictEqual(state.fetchCalls, 0);
    console.log("ok - ATA kosong: nothing-to-do tanpa network");
  }

  // Dust guard: quoted value below the minimum-out threshold -> swap is
  // skipped entirely (0 sends), token stays in the wallet for later reuse.
  {
    const state = { sends: 0, swapped: false, fetchCalls: 0 };
    const res = await executeSwapToSol({
      owner,
      mintIn: MINT,
      tokenProgramId: TOKEN_PROGRAM_ID,
      connection: fakeConn(state),
      fetchImpl: fakeFetch(state, { outAmount: "500000", otherAmountThreshold: "495000" }), // 0.0005 SOL < 0.001
      slippageBps: 100,
      maxImpactPct: 2,
      minOutSol: 0.001,
      execute: true,
    });
    assert.strictEqual(res.status, "skipped_dust");
    assert.ok(res.reason.includes("di bawah minimum"), res.reason);
    assert.strictEqual(res.expectedOutRaw, "500000");
    assert.strictEqual(state.sends, 0, "swap dust tidak boleh mengirim tx");
    console.log("ok - dust guard: nilai di bawah minimum dibatalkan, token tetap di wallet");
  }

  // SOL mint is never a swap input.
  await assert.rejects(
    () =>
      executeSwapToSol({
        owner,
        mintIn: new PublicKey(SOL_MINT),
        tokenProgramId: TOKEN_PROGRAM_ID,
        connection: fakeConn({ sends: 0, swapped: false, fetchCalls: 0 }),
        fetchImpl: fakeFetch({ fetchCalls: 0 }),
        execute: true,
      }),
    /tidak ada yang di-swap/
  );
  console.log("ok - mint SOL ditolak sebagai input swap");

  console.log("all swap tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

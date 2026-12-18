const assert = require("assert");

const {
  BIN_PER_ARRAY,
  BIN_ARRAY_RENT_SOL,
  binArrayIndex,
  arraysNeededForBins,
  ArrayExistenceCache,
  missingArrayIndexes,
} = require("../src/binarray");
const { restingTargetBin, decide } = require("../src/strategy");
const BN = require("bn.js");

// --- index math ---------------------------------------------------------
assert.strictEqual(BIN_PER_ARRAY, 70, "MAX_BIN_PER_ARRAY program = 70");
assert.strictEqual(BIN_ARRAY_RENT_SOL, 0.0264298, "rent bin array terukur on-chain");

assert.strictEqual(binArrayIndex(-350), -5, "bin -350 -> array -5");
assert.strictEqual(binArrayIndex(-353), -6, "bin -353 -> array -6");
assert.strictEqual(binArrayIndex(-349), -5, "batas atas array -5");
assert.strictEqual(binArrayIndex(-420), -6, "batas bawah array -6");
assert.strictEqual(binArrayIndex(0), 0);
assert.deepStrictEqual(
  arraysNeededForBins([-353, -352, -351, -350]),
  [-6, -5],
  "dua array mencakup rentang lintas batas"
);
assert.deepStrictEqual(arraysNeededForBins([]), []);
assert.deepStrictEqual(arraysNeededForBins([null, undefined, NaN]), []);
console.log("ok - index bin array konsisten dengan program (floor(bin/70))");

// --- cache ---------------------------------------------------------------
class FakeConn {
  constructor(map) {
    this.map = map; // "pool:index" -> boolean exists
    this.calls = 0;
  }
  async getAccountInfo(pubkey) {
    this.calls++;
    const key = pubkey.toBase58();
    return this.map.get(key) ? { lamports: 26429800 } : null;
  }
}

// Derive the real pubkeys so the fake connection can answer.
const DLMM = require("@meteora-ag/dlmm");
const { PublicKey } = require("@solana/web3.js");
const pool = new PublicKey("11111111111111111111111111111111");
const programId = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const keyFor = (idx) => DLMM.deriveBinArray(pool, new BN(idx), programId)[0].toBase58();

(async () => {
  // --- missing array detection ------------------------------------------
  {
    const cache = new ArrayExistenceCache({ presentTtlMs: 60_000, missingTtlMs: 60_000 });
    const conn = new FakeConn(new Map([[keyFor(-6), true]]));
    const res = await missingArrayIndexes({
      conn,
      poolPubkey: pool,
      programId,
      bins: [-353], // array -6 (exists)
      cache,
    });
    assert.strictEqual(res.needsNew, false, "array -6 ada -> tidak butuh array baru");
    assert.deepStrictEqual(res.missing, []);
    assert.strictEqual(res.estimatedSol, 0);

    const res2 = await missingArrayIndexes({
      conn,
      poolPubkey: pool,
      programId,
      bins: [-350], // array -5 (missing)
      cache,
    });
    assert.strictEqual(res2.needsNew, true, "array -5 belum ada -> butuh array baru");
    assert.deepStrictEqual(res2.missing, [-5]);
    assert.strictEqual(res2.estimatedSol, BIN_ARRAY_RENT_SOL, "perkiraan biaya rent");
    console.log("ok - deteksi array yang belum ada (dengan cache, tanpa RPC berulang)");
  }

  // --- cache benar-benar dipakai ----------------------------------------
  {
    const cache = new ArrayExistenceCache({ presentTtlMs: 60_000, missingTtlMs: 60_000 });
    const conn = new FakeConn(new Map([[keyFor(-6), true]]));
    await missingArrayIndexes({ conn, poolPubkey: pool, programId, bins: [-353], cache });
    const afterFirst = conn.calls;
    await missingArrayIndexes({ conn, poolPubkey: pool, programId, bins: [-353], cache });
    assert.strictEqual(conn.calls, afterFirst, "cek kedua harus dari cache (tanpa RPC baru)");
    console.log("ok - cache menghindari RPC berulang untuk array yang sama");
  }

  // --- fail-safe saat RPC gagal ------------------------------------------
  {
    const cache = new ArrayExistenceCache();
    const conn = {
      async getAccountInfo() {
        throw new Error("rpc down");
      },
    };
    const res = await missingArrayIndexes({
      conn,
      poolPubkey: pool,
      programId,
      bins: [-353],
      cache,
    });
    assert.strictEqual(res.needsNew, true, "gagal baca -> dianggap butuh array baru (fail-safe)");
    console.log("ok - kegagalan baca array diperlakukan fail-safe (tidak bayar rent diam-diam)");
  }

  // --- prediksi target rebalance (sumber tunggal dengan decide) ---------
  {
    assert.strictEqual(restingTargetBin({ activeId: 100, side: "X" }), 101);
    assert.strictEqual(restingTargetBin({ activeId: 100, side: "Y" }), 99);

    // decide() dan restingTargetBin harus sepakat soal bin target.
    // side Y (SOL) di bin 98 dengan active 100 -> target bin 99 (rebalance).
    const d = decide({
      activeId: 100,
      binId: 98,
      amountX: new BN(0),
      amountY: new BN(5),
    });
    assert.strictEqual(d.action, "rebalance");
    assert.strictEqual(d.targetBin, restingTargetBin({ activeId: 100, side: "Y" }));

    // Posisi sudah di bin target -> tidak ada rebalance (jadi tidak perlu cek rent).
    const none = decide({
      activeId: 100,
      binId: 99,
      amountX: new BN(0),
      amountY: new BN(5),
    });
    assert.strictEqual(none.action, "none");
    console.log("ok - prediksi target rebalance konsisten dengan decide()");
  }

  console.log("all binarray tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

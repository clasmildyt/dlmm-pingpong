const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

// Isolate supervisor state (journal/blacklist/lock) in a temp dir BEFORE
// src/auto (and src/config) are loaded, since paths are module-level consts.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-auto-test-"));
process.env.AUTO_STATE_DIR = tmpDir;
// Suite ini memakai cooldown normal (dotenv tidak meng-override env yang
// sudah diset di sini); perilaku "cooldown dimatikan" diuji di test/cooldown.test.js.
process.env.AUTO_COOLDOWN_SEC = "7200";

const { Supervisor } = require("../src/auto");

function fakeChild() {
  const c = new EventEmitter();
  c.exitCode = null;
  c.signalCode = null;
  c.killedWith = null;
  c.kill = (sig) => {
    c.killedWith = sig;
    setImmediate(() => {
      c.exitCode = 0;
      c.emit("exit", 0, null);
    });
    return true;
  };
  return c;
}

function fakeRun(sup, pool, child) {
  const run = {
    candidate: { pool: { address: pool, raw: { token_x: { address: "Xmint" } } } },
    poolAddr: pool,
    mode: "PAPER",
    child,
    childExited: false,
    startedAtMs: Date.now() - 60000,
    positionAddr: null,
    stateFile: path.join(tmpDir, `state-${pool}.json`),
    startNavSol: 1,
    peakNavSol: 1,
    baselineWalletSol: null,
    snapshots: [{ at: Date.now() - 1000, navSol: 0.99 }],
    lastPaper: null,
    invert: false,
    crashRestarts: 0,
    regimeFailures: 0,
    lastRegimeAt: 0,
  };
  sup.runs.set(pool, run);
  return run;
}

(async () => {
  const sup = new Supervisor();
  const poolA = "PoolAddr1111111111111111111111111111111111";
  const poolB = "PoolAddr2222222222222222222222222222222222";
  const childA = fakeChild();
  const childB = fakeChild();
  const runA = fakeRun(sup, poolA, childA);
  const runB = fakeRun(sup, poolB, childB);
  assert.strictEqual(sup.runs.size, 2, "dua paper run paralel harus bisa hidup bersamaan");

  await sup.stopRun(runA, "test-stop: drawdown");

  assert.strictEqual(childA.killedWith, "SIGINT", "child pool A harus menerima SIGINT");
  assert.strictEqual(childB.killedWith, null, "child pool B tidak boleh tersentuh");
  assert.strictEqual(sup.runs.size, 1, "hanya pool A yang terhapus dari runs");
  assert.ok(sup.runs.has(poolB), "pool B tetap jalan setelah A berhenti (independen)");

  const blacklist = JSON.parse(fs.readFileSync(path.join(tmpDir, "blacklist.json"), "utf8"));
  assert.ok(blacklist[poolA], "pool A harus masuk blacklist/cooldown setelah stop");
  assert.ok(!blacklist[poolB], "pool B tidak boleh masuk blacklist");
  assert.ok(blacklist[poolA].untilMs > Date.now(), "cooldown harus di masa depan");

  const lines = fs.readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.every((e) => String(e.ts).endsWith("+07:00")), "journal timestamps harus WIB (+07:00)");
  const stopEv = lines.find((e) => e.type === "stop_requested" && e.pool === poolA);
  assert.ok(stopEv, "stop harus terjurnal");
  assert.ok(Math.abs(stopEv.pnlSol - -0.01) < 1e-12, `pnlSol tercatat (${stopEv.pnlSol})`);
  assert.ok(lines.some((e) => e.type === "cooldown_set" && e.pool === poolA), "cooldown harus terjurnal");
  console.log("ok - PAPER multi-run: stop satu pool independen, blacklist+journal tercatat, pool lain tetap jalan");

  // Shutdown journaling: in-flight paper sessions get a final summary
  // (NAV net of paper array rent), live sessions are flagged left-open.
  {
    const sup2 = new Supervisor();
    const now = Date.now();
    const paperRun = {
      candidate: { pool: { address: poolA } },
      poolAddr: poolA,
      mode: "PAPER",
      child: null,
      childExited: true,
      startedAtMs: now - 3600_000,
      positionAddr: null,
      stateFile: path.join(tmpDir, "state-paper.json"),
      startNavSol: 1,
      peakNavSol: 1.05,
      baselineWalletSol: null,
      snapshots: [{ at: now - 1000, navSol: 1.02 }],
      lastPaper: { bin: -75, valueSol: 1.05, pnlPct: 5, at: now },
      paperArrayState: { seenIndexes: [-2, -1], rentSol: 0.0264298 },
      invert: false,
      crashRestarts: 0,
      regimeFailures: 0,
      slowTrendStreak: 0,
      lastRegimeAt: 0,
    };
    const liveRun = {
      ...paperRun,
      poolAddr: poolB,
      candidate: { pool: { address: poolB } },
      mode: "LIVE",
      positionAddr: "LivePos111111111111111111111111111111111",
      stateFile: path.join(tmpDir, "state-live.json"),
      snapshots: [{ at: now - 1000, navSol: 0.99 }],
      lastPaper: null,
      paperArrayState: null,
    };
    sup2.runs.set(poolA, paperRun);
    sup2.runs.set(poolB, liveRun);
    sup2.journalShutdownSessions();

    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "session_end_shutdown");
    const paperEv = evs.find((e) => e.pool === poolA);
    assert.ok(paperEv, "sesi paper harus terjurnal saat shutdown");
    assert.ok(Math.abs(paperEv.finalNavSol - (1.05 - 0.0264298)) < 1e-9, `finalNav paper ${paperEv.finalNavSol}`);
    assert.ok(Math.abs(paperEv.pnlSol - (1.05 - 0.0264298 - 1)) < 1e-9);
    assert.strictEqual(paperEv.positionLeftOpen, false);
    const liveEv = evs.find((e) => e.pool === poolB);
    assert.ok(liveEv, "sesi live harus terjurnal saat shutdown");
    assert.strictEqual(liveEv.finalNavSol, 0.99);
    assert.strictEqual(liveEv.positionLeftOpen, true);
    assert.strictEqual(liveEv.position, liveRun.positionAddr);
    console.log("ok - shutdown journals session summaries (paper final, live left-open)");
  }

  // Fast stop: the child stopped itself because the price collapsed while we
  // held the token. That must be journalled as a STOP (not a crash) and the
  // pool must go into cooldown.
  {
    const sup3 = new Supervisor();
    const poolC = "PoolAddr3333333333333333333333333333333333";
    const childC = fakeChild();
    const runC = fakeRun(sup3, poolC, childC);
    runC.fastStopReason = "harga turun 5.2% dalam 90s (batas 3% / 180s) sambil memegang token";
    runC.childExited = true;
    await sup3.handleChildExit(runC);
    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const fastStop = evs.find((e) => e.type === "stop_requested" && e.pool === poolC);
    assert.ok(fastStop, "fast-stop harus terjurnal sebagai stop_requested");
    assert.ok(fastStop.reason.startsWith("fast-stop:"), `alasan fast-stop: ${fastStop.reason}`);
    assert.ok(!evs.some((e) => e.type === "unexpected_child_exit" && e.pool === poolC), "fast-stop bukan crash");
    assert.ok(evs.some((e) => e.type === "cooldown_set" && e.pool === poolC), "pool fast-stop masuk cooldown");
    console.log("ok - fast-stop child exit dijournalkan sebagai stop, bukan crash");
  }

  // Rent refusal: the child refused a move because it would have to create a
  // new bin array (rent 0.0264298 SOL, non-refundable for a normal LP). That
  // is a STOP, not a crash: journalled as rent_refused and closed like any
  // other stop (in LIVE through the audited exit path).
  {
    const sup4 = new Supervisor();
    const poolD = "PoolAddr5555555555555555555555555555555555";
    const childD = fakeChild();
    const runD = fakeRun(sup4, poolD, childD);
    runD.rentRefuseReason =
      "rebalance ke bin -350 butuh bin array baru (~0.02643 SOL non-refundable, tidak bisa dikembalikan oleh LP)";
    runD.childExited = true;
    await sup4.handleChildExit(runD);
    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const stop = evs.find((e) => e.type === "stop_requested" && e.pool === poolD);
    assert.ok(stop, "rent refuse harus terjurnal sebagai stop_requested");
    assert.ok(stop.reason.startsWith("rent refused:"), `alasan rent refuse: ${stop.reason}`);
    assert.ok(!evs.some((e) => e.type === "unexpected_child_exit" && e.pool === poolD), "rent refuse bukan crash");
    console.log("ok - rent refuse child exit dijournalkan sebagai stop, bukan crash");
  }

  // Exit-code fallback: kalau marker line "RENT REFUSED:" hilang (balapan
  // stdout), kode child 43 tetap harus dibaca supervisor sebagai stop.
  {
    const { RENT_REFUSE_EXIT_CODE, FAST_STOP_EXIT_CODE } = require("../src/exitcodes");
    const sup5 = new Supervisor();
    const poolE = "PoolAddr6666666666666666666666666666666666";
    const childE = fakeChild();
    const runE = fakeRun(sup5, poolE, childE);
    runE.childExited = true;
    // Tidak ada marker line: supervisor hanya boleh pakai exit code.
    sup5.noteChildExitCode(runE, RENT_REFUSE_EXIT_CODE);
    assert.ok(runE.rentRefuseReason, "exit code 43 harus menandai rent refusal");
    assert.ok(!runE.fastStopReason, "exit code 43 bukan fast-stop");
    await sup5.handleChildExit(runE);
    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(
      evs.some((e) => e.type === "rent_refused" && e.pool === poolE),
      "event rent_refused harus tercatat dari exit code"
    );
    const stop = evs.find((e) => e.type === "stop_requested" && e.pool === poolE);
    assert.ok(stop && stop.reason.startsWith("rent refused:"), "exit code 43 -> stop_requested");
    assert.ok(
      !evs.some((e) => e.type === "unexpected_child_exit" && e.pool === poolE),
      "exit code 43 bukan crash"
    );

    // Kode lain (mis. 1 = crash) TIDAK boleh dianggap deliberate stop.
    const runF = fakeRun(sup5, "PoolAddr7777777777777777777777777777777777", fakeChild());
    assert.strictEqual(sup5.noteChildExitCode(runF, 1), null, "crash bukan deliberate stop");
    assert.ok(!runF.rentRefuseReason && !runF.fastStopReason);
    console.log("ok - exit code 43 dipetakan ke rent_refused (fallback tanpa marker line)");
  }

  // Marker dedup: the child prints RENT REFUSED at the refusal point AND as
  // its final line before exiting 43; the supervisor must journal each
  // deliberate-stop marker exactly once per session.
  {
    const sup6 = new Supervisor();
    const poolG = "PoolAddr8888888888888888888888888888888888";
    const runG = fakeRun(sup6, poolG, fakeChild());
    const rentLine = "RENT REFUSED: rebalance butuh bin array baru (~0.02643 SOL non-refundable)";
    assert.strictEqual(sup6.noteChildMarkerLine(runG, rentLine), true);
    assert.strictEqual(sup6.noteChildMarkerLine(runG, rentLine), false, "duplikat tidak dijurnal lagi");
    assert.strictEqual(sup6.noteChildMarkerLine(runG, "FAST STOP: harga turun 5%"), true);
    assert.strictEqual(sup6.noteChildMarkerLine(runG, "FAST STOP: harga turun 5%"), false);
    // Run yang tidak terdaftar tidak boleh menjurnal apa pun.
    const orphan = { poolAddr: "PoolAddr9999999999999999999999999999999999", mode: "PAPER" };
    assert.strictEqual(sup6.noteChildMarkerLine(orphan, rentLine), false);
    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.strictEqual(
      evs.filter((e) => e.type === "rent_refused" && e.pool === poolG).length,
      1,
      "rent_refused tepat sekali"
    );
    assert.strictEqual(
      evs.filter((e) => e.type === "fast_stop" && e.pool === poolG).length,
      1,
      "fast_stop tepat sekali"
    );
    console.log("ok - marker FAST STOP/RENT REFUSED dijurnal tepat sekali per sesi");
  }

  // Paper rent accounting: entering an array that already exists on-chain is
  // FREE (live pays nothing); only a proven-missing array is charged.
  {
    const sup7 = new Supervisor();
    const poolH = "PoolAddr0000000000000000000000000000000000";
    const runH = fakeRun(sup7, poolH, fakeChild());
    runH.paperArrayState = { seenIndexes: [-6], rentSol: 0 };

    let verifyCalls = 0;
    sup7.verifyBinArrayExists = async () => {
      verifyCalls++;
      return true;
    };
    const free = await sup7.applyPaperRentForLine(runH, -350); // array -5, exists on-chain
    assert.strictEqual(free.chargedRent, false);
    assert.strictEqual(free.enteredExistingArray, true);
    assert.strictEqual(free.rentSol, 0, "array lama tidak boleh dipotong rent");
    assert.deepStrictEqual(free.seenIndexes, [-6, -5]);
    assert.strictEqual(verifyCalls, 1);

    // Same array again: already seen, no re-verification, no charge.
    const again = await sup7.applyPaperRentForLine(runH, -349);
    assert.strictEqual(again.chargedRent, false);
    assert.strictEqual(verifyCalls, 1, "array yang sudah tercatat tidak diverifikasi ulang");
    assert.strictEqual(runH.paperArrayState.rentSol, 0);

    // Proven missing on-chain: charged once + journaled.
    runH.paperArrayState = { seenIndexes: [-6], rentSol: 0 };
    sup7.verifyBinArrayExists = async () => false;
    const charged = await sup7.applyPaperRentForLine(runH, -350);
    assert.strictEqual(charged.chargedRent, true);
    assert.ok(Math.abs(charged.rentSol - 0.0264298) < 1e-12);

    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const rents = evs.filter((e) => e.type === "paper_array_rent" && e.pool === poolH);
    assert.strictEqual(rents.length, 1, "hanya array yang terbukti hilang yang dijurnal rent");
    assert.ok(
      evs.some((e) => e.type === "rent_paid_unexpected" && e.pool === poolH),
      "alarm hanya untuk array yang terbukti hilang"
    );
    console.log("ok - rent paper: array lama gratis, hanya array terbukti hilang yang dipotong");
  }

  // Crash-resume inherits the baseline: protections keep measuring from the
  // ORIGINAL entry, not from resume time.
  {
    const sup8 = new Supervisor();
    const oldRun = {
      startNavSol: 1.2,
      peakNavSol: 1.35,
      baselineWalletSol: 7.5,
      startedAtMs: 111,
      snapshots: [{ at: 1, navSol: 1.2 }],
      slowTrendStreak: 1,
    };
    const newRun = {
      startNavSol: null,
      peakNavSol: null,
      baselineWalletSol: null,
      startedAtMs: 999,
      snapshots: [],
      slowTrendStreak: 0,
    };
    sup8.applyInheritedRunState(newRun, oldRun);
    assert.strictEqual(newRun.startNavSol, 1.2);
    assert.strictEqual(newRun.peakNavSol, 1.35);
    assert.strictEqual(newRun.baselineWalletSol, 7.5);
    assert.strictEqual(newRun.startedAtMs, 111, "jam mulai dihitung dari entry asal");
    assert.deepStrictEqual(newRun.snapshots, [{ at: 1, navSol: 1.2 }]);
    assert.notStrictEqual(newRun.snapshots, oldRun.snapshots, "snapshots disalin, bukan berbagi referensi");
    sup8.applyInheritedRunState(newRun, null);
    assert.strictEqual(newRun.startNavSol, 1.2, "inheritFrom null tidak mengubah apa pun");
    console.log("ok - resume mewarisi baseline/peak/jam mulai run asal");
  }

  // stopRun journals the FRESH paper NAV (latest child value minus charged
  // rent), not the stale snapshot from the last regime check.
  {
    const sup9 = new Supervisor();
    const poolI = "PoolAddr1111111111111111111111111111111112";
    const runI = fakeRun(sup9, poolI, fakeChild());
    runI.lastPaper = { bin: -75, valueSol: 1.05, pnlPct: 5, at: Date.now() };
    runI.paperArrayState = { seenIndexes: [-2], rentSol: 0.0264298, newArray: false, arrayIndex: -2 };
    await sup9.stopRun(runI, "test-stop: fresh nav");
    const evs = fs
      .readFileSync(path.join(tmpDir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const stopEv = evs.find((e) => e.type === "stop_requested" && e.pool === poolI);
    assert.ok(stopEv, "stop harus terjurnal");
    assert.ok(
      Math.abs(stopEv.finalNavSol - (1.05 - 0.0264298)) < 1e-9,
      `finalNav segar 1.05-rent, bukan snapshot basi 0.99: ${stopEv.finalNavSol}`
    );
    assert.ok(Math.abs(stopEv.pnlSol - (1.05 - 0.0264298 - 1)) < 1e-9);
    console.log("ok - stopRun memakai NAV segar (lastPaper - rent), bukan snapshot basi");
  }

  // Bounded signing-child runner: exit codes pass through, hangs are killed
  // instead of freezing the supervisor loop.
  {
    const supT = new Supervisor();
    assert.strictEqual(await supT.runNodeWithTimeout(["-e", "process.exit(3)"], 5_000, "test"), 3);
    const t0 = Date.now();
    assert.strictEqual(
      await supT.runNodeWithTimeout(["-e", "setTimeout(() => {}, 10000)"], 150, "test timeout"),
      1
    );
    assert.ok(Date.now() - t0 < 3000, "hang harus dihentikan timeout, bukan menunggu child");
    console.log("ok - runNodeWithTimeout: code diteruskan, hang dibunuh timeout");
  }

  console.log("all auto supervisor tests passed");
  fs.rmSync(tmpDir, { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

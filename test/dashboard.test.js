const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { DashboardStore, createServer, parseHost, readBaseline, supervisorAlive } = require("../src/dashboard");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-dashboard-test-"));
const POOL_A = "EWhJZaM3t89x8d8wUJ5WrP1TMW8CBFJuySF837EBD5Wo";
const POOL_B = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";

function writeJournal(file, events) {
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

const fileA = path.join(tmpDir, "always.jsonl");
const fileB = path.join(tmpDir, "navguard.jsonl");
writeJournal(fileA, [
  { ts: "2026-12-17T08:00:00.000+07:00", type: "bot_started", pool: POOL_A, mode: "PAPER" },
  {
    ts: "2026-12-17T08:10:00.000+07:00",
    type: "regime_check",
    pool: POOL_A,
    mode: "PAPER",
    verdict: "LANJUT",
    reasons: ["volume dan volatilitas cukup"],
    navSol: 1.05,
    startNavSol: 1,
  },
  { ts: "2026-12-17T08:12:00.000+07:00", type: "fast_stop", pool: POOL_A, mode: "PAPER", reason: "harga turun 4% sambil memegang token" },
  {
    ts: "2026-12-17T08:12:01.000+07:00",
    type: "stop_requested",
    pool: POOL_A,
    mode: "PAPER",
    reason: "fast-stop: harga turun 4% sambil memegang token",
    startNavSol: 1,
    finalNavSol: 1.18,
    pnlSol: 0.18,
    runtimeMin: 12,
  },
]);
writeJournal(fileB, [
  { ts: "2026-12-17T09:00:00.000+07:00", type: "bot_started", pool: POOL_B, mode: "PAPER" },
  {
    ts: "2026-12-17T09:05:00.000+07:00",
    type: "regime_check",
    pool: POOL_B,
    mode: "PAPER",
    verdict: "TUNGGU",
    reasons: ["tidak ada burst baru"],
    navSol: 0.99,
    startNavSol: 1,
  },
]);

(async () => {
  // Bind host: arg menang atas env, default semua interface (LAN) agar bisa
  // dibuka dari PC lain di jaringan yang sama.
  assert.strictEqual(parseHost(["node", "x"]), "0.0.0.0");
  assert.strictEqual(parseHost(["node", "x", "--host=127.0.0.1"]), "127.0.0.1");
  process.env.DASHBOARD_HOST = "192.168.1.50";
  assert.strictEqual(parseHost(["node", "x"]), "192.168.1.50");
  assert.strictEqual(parseHost(["node", "x", "--host=127.0.0.1"]), "127.0.0.1", "arg mengalahkan env");
  delete process.env.DASHBOARD_HOST;
  console.log("ok - parseHost: default LAN, arg > env");

  // Watchdog supervisorAlive: missing/dead/non-supervisor locks = false.
  const lockDead = path.join(tmpDir, "dead.lock");
  fs.writeFileSync(lockDead, JSON.stringify({ pid: 99999999 }));
  assert.strictEqual(supervisorAlive([path.join(tmpDir, "nope.lock")]), false);
  assert.strictEqual(supervisorAlive([lockDead]), false, "pid mati bukan supervisor hidup");
  const lockSelf = path.join(tmpDir, "self.lock");
  fs.writeFileSync(lockSelf, JSON.stringify({ pid: process.pid }));
  assert.strictEqual(
    supervisorAlive([lockSelf]),
    false,
    "pid hidup tapi cmdline bukan src/auto.js bukan supervisor"
  );
  console.log("ok - supervisorAlive: lock hilang/mati/asing = tidak ada supervisor");

  const store = new DashboardStore(
    [
      { name: "always", color: "#4dabf7", journalFile: fileA },
      { name: "nav_guard", color: "#b197fc", journalFile: fileB },
    ],
    // Test offline: resolver tidak boleh benar-benar fetch ke internet.
    { fetchImpl: async () => { throw new Error("test offline"); }, retryMs: 60_000 }
  );
  const snap = store.snapshot(Date.parse("2026-12-17T13:00:00+07:00"));
  assert.strictEqual(snap.todayWib, "2026-12-17");

  const [a, b] = snap.branches;
  assert.strictEqual(a.openSessions.length, 0, "sesi A sudah tutup");
  assert.strictEqual(a.statsAll.closed, 1);
  assert.strictEqual(a.statsAll.wins, 1);
  assert.ok(Math.abs(a.statsAll.totalPnlSol - 0.18) < 1e-12);
  assert.strictEqual(a.statsToday.closed, 1);
  assert.strictEqual(a.fastStopCount, 1);
  assert.strictEqual(a.rentRefusedCount, 0);
  assert.deepStrictEqual(a.curve, [{ ts: "2026-12-17T08:12:01.000+07:00", cumPnlSol: 0.18 }]);
  assert.ok(a.events.some((e) => e.type === "fast_stop" && e.pool === POOL_A), "feed berisi fast_stop");

  assert.strictEqual(b.openSessions.length, 1, "sesi B masih terbuka");
  const openB = b.openSessions[0];
  assert.strictEqual(openB.pool, POOL_B);
  assert.strictEqual(openB.lastVerdict, "TUNGGU");
  assert.ok(Math.abs(openB.pnlPct - -1) < 1e-9, `pnlPct open ${openB.pnlPct}`);
  console.log("ok - agregasi sesi terbuka/tertutup, kurva, dan hitungan");

  // Incremental poll: appended lines are picked up without a restart.
  fs.appendFileSync(
    fileB,
    JSON.stringify({
      ts: "2026-12-17T09:20:00.000+07:00",
      type: "rent_refused",
      pool: POOL_B,
      mode: "PAPER",
      reason: "rebalance butuh bin array baru",
    }) + "\n"
  );
  const snap2 = store.snapshot(Date.parse("2026-12-17T13:00:00+07:00"));
  assert.strictEqual(snap2.branches[1].rentRefusedCount, 1, "poll inkremental membaca event baru");
  console.log("ok - poll inkremental menangkap event baru");

  // Orphan lintas generasi supervisor: sesi mulai, lalu supervisor_signal
  // tanpa event tutup -> orphan (bukan posisi terbuka). Sesi tanpa signal
  // tetap terbuka biasa. Nama pair dari journal scan ikut terbaca.
  fs.appendFileSync(fileA, JSON.stringify({ ts: "2026-12-17T10:00:00.000+07:00", type: "bot_started", pool: POOL_A, mode: "PAPER" }) + "\n");
  fs.appendFileSync(fileA, JSON.stringify({ ts: "2026-12-17T10:01:00.000+07:00", type: "regime_check", pool: POOL_A, mode: "PAPER", verdict: "START", reasons: ["burst"], navSol: null, startNavSol: null }) + "\n");
  fs.appendFileSync(fileA, JSON.stringify({ ts: "2026-12-17T10:05:00.000+07:00", type: "supervisor_signal" }) + "\n");
  fs.appendFileSync(fileA, JSON.stringify({ ts: "2026-12-17T10:06:00.000+07:00", type: "scan", evaluated: [{ pool: POOL_A, name: "SKYNET-SOL", pass: true }] }) + "\n");
  fs.appendFileSync(fileB, JSON.stringify({ ts: "2026-12-17T10:07:00.000+07:00", type: "scan", evaluated: [{ pool: POOL_B, name: "TWO-SOL", pass: false }] }) + "\n");
  const snap3 = store.snapshot(Date.parse("2026-12-17T13:00:00+07:00"));
  assert.strictEqual(snap3.branches[0].openSessions.length, 0, "sesi lintas signal bukan posisi terbuka");
  assert.strictEqual(snap3.branches[0].orphanSessions.length, 1, "sesi lintas signal jadi orphan");
  assert.strictEqual(snap3.branches[0].orphanSessions[0].pool, POOL_A);
  assert.strictEqual(snap3.branches[0].poolNames[POOL_A], "SKYNET-SOL", "nama dari journal scan");
  assert.strictEqual(snap3.branches[1].openSessions.length, 1, "sesi B tanpa signal tetap terbuka");
  assert.strictEqual(snap3.branches[1].poolNames[POOL_B], "TWO-SOL");
  console.log("ok - orphan lintas supervisor_signal dipisah; nama pool dari journal scan terbaca");

  // Baseline pantau (reset 18 Des 2026 03:07 WIB): sesi-sesi fixture di atas
  // (17 Des) TIDAK terhitung di statsSinceBaseline, snapshot membawa baseline.
  assert.strictEqual(readBaseline().since, "2026-12-18T03:07:00+07:00");
  assert.strictEqual(snap3.baseline.since, "2026-12-18T03:07:00+07:00");
  assert.strictEqual(snap3.branches[0].statsSinceBaseline.closed, 0, "sesi sebelum baseline tidak terhitung");
  assert.strictEqual(snap3.branches[1].statsSinceBaseline.closed, 0);
  console.log("ok - baseline pantau terbaca; sesi sebelum baseline tidak terhitung sejak baseline");

  // Resolver nama: pool tanpa nama di journal diisi dari (mock) Data API,
  // sekali fetch lalu ter-cache untuk snapshot berikutnya.
  const POOL_C = "MockPoolC1111111111111111111111111111111";
  const fileC = path.join(tmpDir, "mock.jsonl");
  writeJournal(fileC, [{ ts: "2026-12-17T11:00:00.000+07:00", type: "bot_started", pool: POOL_C, mode: "PAPER" }]);
  let mockCalls = 0;
  const seenUrls = [];
  const mockFetch = async (url) => {
    mockCalls++;
    seenUrls.push(url);
    return { ok: true, status: 200, json: async () => ({ name: "MOCK-SOL", token_x: { symbol: "MOCK" }, token_y: { symbol: "SOL" } }) };
  };
  const store2 = new DashboardStore([{ name: "always", color: "#4dabf7", journalFile: fileC }], { fetchImpl: mockFetch });
  store2.snapshot(Date.parse("2026-12-17T13:00:00+07:00"));
  await store2.resolver.whenIdle();
  const snapMock = store2.snapshot(Date.parse("2026-12-17T13:00:00+07:00"));
  assert.strictEqual(snapMock.poolNames[POOL_C], "MOCK-SOL", "nama dari Data API (mock)");
  assert.strictEqual(mockCalls, 1, "resolver fetch sekali per pool");
  assert.ok(seenUrls[0].includes(`/pools/${POOL_C}`), "resolver memanggil endpoint pool yang benar");
  console.log("ok - resolver nama pool: fetch Data API sekali, lalu ter-cache");

  // Sesi yang MULAI setelah baseline terhitung di statsSinceBaseline.
  fs.appendFileSync(fileB, JSON.stringify({ ts: "2026-12-18T04:00:00.000+07:00", type: "bot_started", pool: POOL_B, mode: "PAPER" }) + "\n");
  fs.appendFileSync(fileB, JSON.stringify({ ts: "2026-12-18T04:10:00.000+07:00", type: "stop_requested", pool: POOL_B, mode: "PAPER", reason: "fast-stop: tes baseline", startNavSol: 1, pnlSol: 0.05, runtimeMin: 10 }) + "\n");
  const snap4 = store.snapshot(Date.parse("2026-12-18T05:00:00+07:00"));
  assert.strictEqual(snap4.branches[1].statsSinceBaseline.closed, 1, "sesi setelah baseline terhitung");
  assert.ok(Math.abs(snap4.branches[1].statsSinceBaseline.totalPnlSol - 0.05) < 1e-12);
  console.log("ok - sesi setelah baseline terhitung di statsSinceBaseline");

  // HTTP surface: page + API work, non-GET is refused (read-only by design).
  const server = createServer(store);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.strictEqual(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes("Dashboard Bot DLMM"), "halaman memuat judul dashboard");
    assert.ok(html.includes("app.meteora.ag/dlmm/"), "link pool Meteora ada di halaman");
    assert.ok(html.includes("poolLink"), "alamat pool dirender sebagai link");
    assert.ok(!html.includes("Nyangkut (orphan)"), "kotak orphan tidak ditampilkan (keputusan user)");
    assert.ok(!html.includes("orphanBox"), "style/render orphan tidak ada di halaman");
    assert.ok(html.includes("padStart(2,'0')"), "jam WIB dirakit manual dengan titik dua");
    assert.ok(!html.includes("new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit'"), "Intl id-ID (pemecah titik) tidak dipakai untuk jam koneksi");
    assert.ok(html.includes("Progress pantau sejak baseline"), "progress dashboard memakai baseline");
    assert.ok(html.includes("statsSinceBaseline"), "client membaca statsSinceBaseline");
    assert.ok(html.includes("sejak baseline 18 Des 2026 pukul 03:07 WIB"), "catatan baseline tampil di halaman");
    const api = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.strictEqual(api.status, 200);
    const data = await api.json();
    assert.strictEqual(data.branches.length, 2);
    assert.strictEqual(data.branches[0].name, "always");
    const post = await fetch(`http://127.0.0.1:${port}/api/state`, { method: "POST" });
    assert.strictEqual(post.status, 405, "POST harus ditolak: dashboard read-only");
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.strictEqual(missing.status, 404);
    console.log("ok - HTTP: halaman + /api/state jalan, POST ditolak 405");
  } finally {
    await new Promise((r) => server.close(r));
  }

  console.log("all dashboard tests passed");
  fs.rmSync(tmpDir, { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

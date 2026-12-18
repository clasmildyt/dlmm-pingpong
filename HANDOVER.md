# HANDOVER — Catatan Serah-Terima Sesi Bot DLMM Ping-Pong

> Dibuat 17 Des 2026 (±14:50 WIB) di akhir sesi panjang. **Sesi baru:
> baca file ini penuh dulu sebelum menjawab atau mengubah apa pun.**
> Perpanjangan sesi lama juga bisa: `opencode --session ses_d87bd9257ffeye3f44oMsXwx8X`
> atau `opencode --continue` (sesi terakhir). Daftar sesi: `opencode session list`.

## Cara berkomunikasi dengan user
- Bahasa Indonesia santai, penjelasan **sederhana**, hindari jargon berlebih.
- Timestamp ke user selalu **WIB (UTC+7)**.
- **Jangan asumsikan definisi** dari diskusi lama. Pelajaran penting: fitur
  "mode a/m" pernah salah diimplementasikan karena definisi diasumsikan.
  Bila definisi/keinginan tidak tertulis di file ini atau README, **tanya dulu**.
- Bila user bilang "diskusi dulu / jangan ubah dulu" → jangan sentuh kode.
- Bila user bilang "perbaiki / langsung semua" → kerjakan penuh sampai test hijau
  dan verifikasi, lalu restart proses yang relevan dan laporkan bukti.

## Mesin & lokasi
- Mesin: **STB ZTE B860H V2, Linux ARM**, 4 core, RAM ~1,8 GB. Hostname `aml`,
  IP LAN **192.168.1.20** (mDNS/avahi nonaktif → `aml.local` tidak bisa diandalkan).
- Proyek bot: **/root/dlmm-pingpong** (bukan git repo). Dashboard: **http://192.168.1.20:4310**
  (dari PC di LAN yang sama; di PC bisa ditambah `192.168.1.20 stb` di file hosts
  → cukup `http://stb:4310`). Dashboard read-only, ikut lifecycle supervisor.
- tmux: `auto` (supervisor always), `auto-navguard` (supervisor nav_guard).
  Dashboard **bukan** sesi tmux terpisah lagi — ia child dari supervisor pertama.
- Beban mesin ringan: load ~0,58/4 core; konsumen RAM terbesar opencode (~500 MB),
  supervisor 15–23 MB, dashboard ~11 MB (0,4% CPU — tidak mengganggu bot).

## Arsitektur singkat
- `src/auto.js` — supervisor: scan kandidat (Data API) → gate → spawn `src/bot.js`
  per pool. Paper: paralel maks `AUTO_MAX_PAPER_POSITIONS` (default 5). Live: hard-cap 1.
  Juga memonitor regime/NAV tiap `AUTO_REGIME_CHECK_SEC` (120 dtk), menjalankan stop,
  exit live (`src/exit.js`), lalu swap sisa (`src/swap.js`), dan menyalakan dashboard.
- `src/bot.js` — bot 1-bin ping-pong: bid di active−1 (pegang SOL) / ask di active+1
  (pegang token), rebalance = remove 100% + claim fee + deposit di bin target.
  Termasuk paper simulator, watcher 2-tingkat, fast-stop, rent guard.
- `src/start.js` — launcher `npm start`: prompt **a/m** sekali di awal, lalu menjalankan
  runner terpilih dengan stdio inherit dan meneruskan exit code.
- `src/dashboard.js` — server web read-only (GET saja, POST→405), bind LAN (default
  `0.0.0.0:4310`, `DASHBOARD_HOST`/`DASHBOARD_PORT` bisa diubah). Membaca kedua journal.
  Mode `--exit-when-idle`: dipakai saat spawn dari supervisor; berhenti sendiri setelah
  supervisor terakhir mati (±6 dtk). Manual `npm run dashboard` tidak ikut mati otomatis.
- `src/exit.js` — exit live satu-tembak: remove 100% + claim + close-if-empty.
  Tanpa `--yes` hanya mencetak rencana. Token sisa mendarat di ATA (belum di-swap).
- `src/swap.js` — jual token sisa ATA → SOL via Jupiter Swap V1 (`api.jup.ag/swap/v1`,
  keyless OK, `JUPITER_API_KEY` opsional via header), dengan guard slippage
  (`AUTO_SWAP_SLIPPAGE_BPS` default 100), batas price impact (default 2%), simulasi
  sebelum kirim, lalu tutup ATA kosong. **Dust guard**: nilai quote < `AUTO_SWAP_MIN_OUT_SOL`
  (default 0,001 SOL) → swap dibatalkan, token ditinggal di wallet; deposit berikutnya
  untuk token yang sama menyapu saldo ATA itu otomatis (sweep idle balance di `bot.js`).
- Modul lain: `scanner.js` (gate 3 tahap + sharp-drop + rent gate), `regime.js`,
  `pnl.js` (NAV, stop rules, rent accounting), `paper.js`, `strategy.js`, `position.js`,
  `faststop.js`, `binarray.js` (indeks array 70-bin + cache eksistensi), `exitcodes.js`
  (42 fast-stop, 43 rent-refused), `datapi.js` (client Data API rate-limit+retry+timeout),
  `journal.js`, `wallet.js`, `pool.js` (prompt pool & prompt mode), `config.js`, `faststop.js`.
- Scripts analisis: `npm run compare` (A/B), `npm run cooldown`, `npm run replay`.
- Test: **15 suite** (`npm test`), semua hijau per 17 Des sore. File di `test/*.test.js`.

## Mode a/m — definisi yang BENAR (hasil diskusi, sudah dikoreksi)
- **a / auto** → supervisor `src/auto.js`: bot memilih kandidat pool sendiri.
- **m / manual** → bot tunggal `src/bot.js`: **proses pemilihan kandidat dilewati**,
  operator cukup memasukkan alamat pool (prompt pool, default `.env` POOL),
  sisanya bot yang kerjakan (buat posisi bila live & kosong, rebalance otomatis).
- Prompt hanya di terminal interaktif; non-TTY/`--once` langsung manual.
  Preset permanen: `BOT_MODE=auto|manual` di `.env`.
- Sesi manual bersifat **sekali jalan**: berakhir karena fast-stop/rent-refused →
  bot menutup posisi sendiri (exit + swap bila aktif) **baru keluar**;
  posisi ditutup dari luar → bot sadar di tick berikutnya dan berhenti.
  Ctrl-C & stop pengaman (owner mismatch, multi-bin) **tidak** menutup posisi.
- Supervisor children selalu `BOT_MODE=auto` (dipaksa di env spawn) supaya tidak
  dobel-tutup dengan supervisor.

## Mode paper/live — cukup DRY_RUN
- Knob `PAPER` sudah dihapus. Satu saklar: `DRY_RUN=1` = simulasi (paper virtual
  bila POSITION/state kosong); `DRY_RUN=0` = live.
- Supervisor live butuh **tiga kunci bersamaan**: `AUTO_LIVE=1` + `AUTO_CONFIRM_LIVE=1`
  + `DRY_RUN=0`. Tanpa itu supervisor selalu PAPER walau `.env` berisi `DRY_RUN=0`
  (kondisi sekarang). Bot manual live cukup `DRY_RUN=0` + `WALLET` terisi.
- ⚠️ `.env` saat ini berisi `DRY_RUN=0` — jangan jalankan `npm start` manual
  (mode m) tanpa sadar: itu mode LIVE. Untuk uji manual aman pakai `DRY_RUN=1 npm start`.

## Kebijakan & konstanta penting (jangan diubah tanpa diskusi/data)
- **Rent bin array**: 26.429.800 lamports (0,0264298 SOL) per array, **non-refundable**
  untuk LP biasa (`close_bin_array` ditolak `InvalidAdmin 6015` — hanya admin pool).
  Guard: `AUTO_REFUSE_ARRAY_RENT=1`, `AUTO_RENT_REFUSE_ACTION=close`.
  Live dicegah via `initBinArrayInstructions` SDK (0 RPC tambahan, exit code 43);
  paper via cache on-chain (TTL ada 10 mnt / tidak ada 60 dtk, fail-safe).
- **Rent akun posisi**: **0,0212386 SOL** untuk posisi ukuran minimum (bot kita selalu
  1 bin). Tarif sysvar saat ini 2.575 lamports/byte, rent = (dataLen+128)×2575.
  Konstanta SDK `POSITION_FEE=0.05740608` **basi** (tarif lama 6960) — jangan pakai.
  Supervisor membaca lamports akun pre-exit untuk jurnal yang akurat.
- **Cooldown dimatikan**: `AUTO_COOLDOWN_SEC=0` (re-entry <2 jam historis 15W/1L,
  rent 0). Jarak re-entry dicatat (`bot_started.reentryGapSec`) untuk keputusan berbasis data.
  Crash-loop guard 5 menit tetap ada.
- **Fast-stop**: aktif 3% / 180 dtk khusus saat pegang token (exit code 42).
- **Sharp-drop gate**: `AUTO_MAX_ENTRY_DROP_PCT=8` (hanya penurunan, satu arah).
- **Stop**: drawdown 5% dari puncak, max-loss 10% dari NAV awal, slow-trend
  (efficiency ≥0,9 ×2 cek saat NAV < awal), strong-trend sesuai mode cabang.
- **Strong-trend mode (keputusan saat ini)**: `nav_guard` = pilihan utama untuk live
  nanti; `always` tetap jalan sebagai pembanding paper. Bukti: jendela 17 Des pagi
  nav_guard +0,8714 vs always +0,6123 SOL (8 sesi/cabang); mean full-history
  +6,19% vs +3,46% per sesi. Divergensi bersih utama: EWhJZaM3 17/12 —
  always keluar +8,93%, nav_guard tahan → fast-stop +30,17%.
  Replay offline: 12 sesi pemenang berstatus LANJUT di nav_guard (hasil tak tercatat,
  lantai drawdown tetap positif); 1 divergensi konkret dimenangkan always.
  Keputusan boleh dibalik cukup dengan env bila data divergensi baru berubah.
- Persistence entry: 2 bar 5 mnt. Backtest adalah hard-gate hanya di live.
  Regime check 120 dtk. Paper position 1 SOL (`INITIAL_SOL=1` di `.env`).

## Status & data terakhir (17 Des sore, angka bergerak — hitung ulang bila perlu)
- Kedua supervisor **PAPER, 0 transaksi live**, test 15/15 hijau.
- Full-history saat terakhir dicek (~14:15): always 44 sesi tutup +1,5022 SOL;
  nav_guard 25 sesi tutup +1,3224 SOL. Pakai `npm run compare` untuk angka terkini.
- Rent-refused alami: 0 kejadian (guard terbukti via mock RPC + unit test).
  Satu-satunya `rent_paid_unexpected` historis (09:00, kedua cabang) adalah alarm
  palsu akuntansi lama — sudah diperbaiki (verifikasi on-chain sebelum potong).
- PnL paper **belum** memotong fee tx/prioritas/slippage — live akan lebih rendah.
  Fee paper sekarang dihitung dari volume yang melewati bin dikali pangsa
  likuiditas (`src/paper.js`), bukan lagi bonus tarif penuh per fill.

## Baseline pantau (reset 18 Des 2026)
- Baseline pantau **DIRESET ke 18 Des 2026 pukul 03:07 WIB**, bersamaan dengan
  perbaikan model fee paper di atas (model lama memberi bonus fee penuh per
  fill — sumber sesi monster +58,38% pada 17 Des).
- Semua hitungan threshold pantau sekarang dihitung sejak baseline dari
  `monitoring-baseline.json`: target 40 sesi tutup nav_guard sejak baseline
  dan minimal 5 divergensi berpasangan sejak baseline, tanpa lampu merah.
  `npm run compare` menampilkan bagian baseline; progress di dashboard
  memakai hitungan yang sama. Angka pra-baseline hanya histori model lama.
- Saat reset dicatat (18 Des 13:10 WIB): sejak baseline 9 sesi mulai di tiap
  cabang dan 9 sudah tutup; divergensi 2 (nav_guard menang 2, always 0).
  Total sejak baseline masih negatif (always -0,4241 SOL, nav_guard
  -0,3283 SOL), termasuk satu sesi crash -27,27% di kedua cabang
  (fast-stop bekerja memotongnya).

## Langkah live berikutnya (berurutan, belum dikerjakan)
1. Bangun kepercayaan jalur exit live dengan dana kecil (**0,1–0,3 SOL**) di wallet
   bot terpisah (buffer: posisi + rent posisi 0,0212386 + fee). `src/exit.js --yes`
   belum pernah dijalankan dengan dana nyata.
2. Uji eksekusi swap Jupiter dengan dana nyata (modul sudah ada + teruji unit/mock
   dan dry-plan; eksekusi nyata pertama kali akan terjadi pada live test di atas).
3. Setelah bersih, skala ke **0,3–0,5 SOL** dengan `AUTO_STRONG_TREND_EXIT_MODE=nav_guard`.
   Jangan live <0,1 SOL: friksi biaya tetap mendominasi.

## Peringatan operasional
- Lock supervisor per state dir (`supervisor.lock`): hanya satu supervisor per dir.
  Lock basi dengan pid-recycle ditangani via cek cmdline `src/auto.js`.
- Dashboard ikut supervisor pertama yang menyala; yang kedua keluar tenang
  (port sudah dipakai). Jangan port-forward dashboard ke internet.
- Mock RPC untuk uji rent guard ada di `/tmp/opencode/mock-rpc-hide-array.cjs`
  (di luar repo; prosesnya sudah mati — jangan dicampur ke repo).
- Journal lama (<16 Des) memakai timestamp UTC format lama; journal baru WIB `+07:00`.
  Jangan bandingkan string timestamp lintas transisi secara leksikal.
- Dua supervisor berbagi kejadian pasar yang sama (berpasangan) — jangan perlakukan
  cabang A/B sebagai sampel independen.

## Perintah berguna
- `npm test` · `npm run auto` · `npm run scan` · `npm run dashboard` ·
  `npm start` (launcher a/m) · `npm run once`
- `node src/swap.js --pool=<addr>` (rencana/quote saja), tambah `--yes` untuk eksekusi
- `node src/exit.js --pool=<addr> --position=<addr>` (rencana), tambah `--yes` untuk eksekusi
- `npm run compare` / `npm run cooldown` / `npm run replay`
- tmux: `tmux ls`, `tmux capture-pane -t auto -p`
- Sesi OpenCode lama: `opencode --session ses_d87bd9257ffeye3f44oMsXwx8X` / `opencode -c`

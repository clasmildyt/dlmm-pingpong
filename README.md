# DLMM 1-Bin Ping-Pong Bot

Bot market-making **1 bin** untuk Meteora DLMM, direkonstruksi dari bot yang benar-benar
berjalan on-chain di pool `cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV` (TWO–SOL).

> **Peringatan:** ini alat riset/edukasi. Strategi 1 bin pada memecoin volatil punya
> risiko *adverse selection* dan *inventory* yang sangat besar. Tidak ada jaminan profit.
> Bot yang direkonstruksi juga bisa rugi. Mulai dari nominal kecil dan awasi terus.

---

## 1. Yang direkonstruksi dari on-chain

| Item | Nilai |
|---|---|
| Pool | `cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV` (TWO–SOL, bin step 100 = 1%) |
| Wallet bot yang diamati | `HEv8N9XeujftHU84j2ReNhAE2ptiMsMiuPJ3wwws1Lrv` |
| Position | `2vWm9A68ZEWHXgqQYnwcGi19EUGTQyGj43Bid1mNwdrK` (1 bin) |
| Rebalance terdeteksi | 137 tx dalam ~1 jam (13 Des 2026, 19:53–20:55 UTC) |
| Isi tx | 1 instruksi `rebalance_liquidity`: hapus 100% 1 bin + klaim fee + tambah 100% di bin baru |
| Pola | `X +1` (51×), `Y -1` (61×), `Y 0` (19×), `X 0` (5×) |
| Deposit | selalu token yang sedang dipegang posisi; tidak pernah swap di luar pool |
| Fee | `claim_fee = 1`, `claim_reward = 0`, lalu fee di-compound ke deposit berikutnya |
| Slippage | `max_active_bin_slippage = 0`, keempat limit deposit/withdraw = 0 (tanpa batas) |
| Biaya tx | ~6.000–9.000 lamports, tanpa priority fee |

Posisi tumbuh dari **3,0 SOL → ~6,4 SOL** selama pengamatan, karena fee 2–3% per flip
langsung ditambahkan ke posisi. Datapi Meteora melaporkan PnL posisi **+2,87 SOL**
(≈+50%) pada snapshot terakhir; angka ini berasal dari API, bukan jaminan hasil.

### Aturan keputusan yang dipakai bot

1. Posisi selalu **1 bin**.
2. Kalau bin posisi **sama dengan active bin** → tunggu (posisi belum satu sisi).
3. Target istirahat: `active - 1` saat memegang SOL (Y), `active + 1` saat memegang TWO (X).
4. Kalau active bin **berubah** sejak aksi terakhir → pindahkan posisi ke target istirahat.
   Kalau posisi sudah tepat di target itu, tidak ada transaksi.
5. Posisi **tidak pernah** didepositkan ke bin aktif (delta 0 dilarang): deposit
   di bin aktif membuat program mengonversi sebagian token ke sisi lawan pada
   harga spot tanpa fee (terverifikasi live — bin jadi sebagian terswap dengan
   fee nol). Posisi hanya berubah komposisi lewat trade nyata yang melewati bin
   resting, dan trade itulah yang membayar fee.
6. Kalau posisi sudah resting tepat di target (`active±1`) dan harga berhenti di
   situ, fee sisi-sama yang material (mis. fee token setelah SOL ter-fill jadi
   token di ask `active+1`) di-compound **di bin yang sama**: withdraw 100% +
   klaim fee + deposit kembali ke bin itu, sekali per peristiwa. Jadi fee ikut
   terjual bersama principal saat harga menyentuh bin, bukan mengendap di wallet.
7. Deposit selalu sebesar **seluruh** liquidity + fee token yang dipegang saat itu,
   **ditambah saldo idle token yang sama di wallet** (fee sisi lawan yang sudah
   diklaim withdraw sebelumnya + sisa rounding), supaya semua fee ter-compound
   ke posisi berikutnya.

---

## 2. Instalasi

Butuh Node.js 18+ (diuji di Node 22).

```bash
cd /root/dlmm-pingpong
npm install
cp .env.example .env
```

### Dry run

Paper mode (tanpa posisi on-chain, tanpa transaksi):

```bash
npm start
```

Kalau `DRY_RUN=1` dan `POSITION` kosong, bot membuat posisi virtual 1 bin
(`PAPER_SOL`, default 1 SOL), menjalankan strategi ping-pong di memori, dan
menulis log berawalan `PAPER`. Tidak ada posisi/akun yang dibaca dan tidak ada
transaksi yang dikirim.

Menganalisis posisi nyata secara read-only:

```bash
POSITION=<alamat-position> DRY_RUN=1 node src/bot.js --once
```

Contoh (posisi 1-bin yang dipakai saat validasi; bisa saja sudah ditutup):

```bash
POSITION=6xR4Skj7rSbXNAHnEXi1VZLsZUG26bBDwdEyQe4dKCNH node src/bot.js --once
```

Output akan menampilkan active bin, isi posisi, keputusan, dan hasil simulasi
(tanpa mengirim transaksi).

### Menjalankan di tmux

```bash
tmux new -s pingpong -d 'cd /root/dlmm-pingpong && npm start'
tmux attach -t pingpong
```

Restart bot **tanpa mematikan session**:

```bash
tmux send-keys -t pingpong C-c
tmux send-keys -t pingpong 'npm start' Enter
```

### Live

1. Isi `WALLET` di `.env` (secret key base58 **atau** path ke file keypair JSON).
2. Set `DRY_RUN=0`.
3. Set `INITIAL_SOL` kecil, misalnya `0.2`.
4. Jalankan:

```bash
npm start
```

Kalau `POSITION` kosong dan state belum ada, bot membuat position baru 1 bin di
`active - 1` dengan `INITIAL_SOL`, lalu mulai loop.

State disimpan di `.state.json` (alamat posisi, active bin aksi terakhir, riwayat
rate limit). Jangan jalankan dua instance pada state/position yang sama.

Mode auto/manual: `npm start` menjalankan launcher (`src/start.js`) yang
bertanya `[a]uto/[m]anual` di terminal (Enter = manual; tetapkan permanen
dengan `BOT_MODE=auto|manual` di `.env`; non-terminal/`--once` langsung
manual seperti perilaku lama).
- **Auto** = supervisor (`src/auto.js`): bot mencari dan memilih kandidat pool
  sendiri (scan → gate), lalu menjalankan bot untuk tiap kandidat.
- **Manual** = bot tunggal (`src/bot.js`): proses pemilihan kandidat dilewati
  sepenuhnya — kamu cukup memasukkan alamat pool (prompt pool bawaan dengan
  `.env` `POOL` sebagai default), sisanya diteruskan ke bot: membuat posisi
  bila live dan belum ada, lalu rebalance/stop berjalan otomatis seperti biasa.
  Sesi manual bersifat sekali jalan: bila sesi berakhir karena fast-stop atau
  rent-refused, bot menutup posisi itu sendiri (exit + swap sisa bila aktif)
  lalu ikut keluar; bila posisi ditutup dari luar, bot menyadarinya dan
  berhenti. Berhenti paksa (Ctrl-C) dan stop pengaman sengaja **tidak**
  menutup posisi — posisi ditinggal resting agar tidak terjual paksa.
Ganti mode paper/live bot manual cukup edit `DRY_RUN` di `.env`.

Swap token sisa: hasil remove-liquidity saat exit live mendarat sebagai token
non-SOL di ATA wallet (SOL ter-unwrap otomatis, token tidak). Setelah exit
berhasil supervisor otomatis menjalankan `src/swap.js` (bisa dimatikan dengan
`AUTO_SWAP_AFTER_EXIT=0`): menjual seluruh saldo ATA kembali ke SOL via
Jupiter dengan guard slippage (`AUTO_SWAP_SLIPPAGE_BPS`, default 100) dan batas
price impact (`AUTO_SWAP_MAX_IMPACT_PCT`, default 2%), mensimulasikan tx
sebelum dikirim, lalu menutup ATA yang kosong agar rent-nya kembali. Manual:
`node src/swap.js --pool=<alamat>` menampilkan rencana/quote saja, tambah
`--yes` untuk eksekusi. `JUPITER_API_KEY` opsional (tanpa key endpoint keyless
tetap jalan di rate rendah). Kalau nilai hasil quote lebih kecil dari
`AUTO_SWAP_MIN_OUT_SOL` (default 0,001 SOL), swap dibatalkan dan token
dibiarkan di wallet — deposit berikutnya untuk token yang sama otomatis
menyapu saldo ATA itu kembali ke dalam posisi, jadi tidak hilang.

---

## 3. Konfigurasi `.env`

| Variabel | Default | Arti |
|---|---|---|
| `RPC_URL` | publicnode | RPC Solana untuk baca & watcher. Pakai RPC dedicated untuk latensi & rate limit. |
| `TX_RPC_URL` | (kosong = pakai `RPC_URL`) | RPC cepat untuk jalur transaksi (simulasi, build, kirim, konfirmasi) **dan** read tick (`refetchStates`/`getPosition`) bila diisi. Watcher murah 400ms tetap di `RPC_URL`. API key di URL tidak pernah di-log (di-mask). |
| `POOL` | pool TWO–SOL | Alamat pool DLMM. Saat `npm start` di terminal, bot menanyakan pool ini sebagai default (Enter = pakai ini); pilihan hanya untuk sesi itu, `.env` tidak diubah. Lewati prompt dengan `--pool=<alamat>`, `--once`, atau `POOL_PROMPT=0`. |
| `POOL_PROMPT` | `1` | Tampilkan prompt pool interaktif saat start di terminal. |
| `WALLET` | – | Secret key base58 atau path keypair JSON. |
| `POSITION` | – | Position yang sudah ada. Kosong = paper dry-run (DRY_RUN=1) atau buat baru (live). |
| `DRY_RUN` | `1` | Satu-satunya saklar mode bot manual: `1` = simulasi/log (paper virtual bila POSITION kosong), `0` = live. Supervisor live tetap butuh `AUTO_LIVE=1` + `AUTO_CONFIRM_LIVE=1` + `DRY_RUN=0`. |
| `BOT_MODE` | (kosong) | Pilihan launcher `npm start`: kosong = prompt `[a]uto/[m]anual` di terminal (Enter = manual); `auto` = supervisor yang memilih kandidat sendiri, `manual` = bot tunggal dengan alamat pool dari operator. |
| `PAPER_SOL` | `1` | Modal posisi virtual untuk paper mode. |
| `PAPER_FEE_PCT` | `0` | Override fee per fill sebagai fraksi (0.02 = 2%); 0 = ambil dari pool. |
| `PAPER_LOG_MS` | `30000` | Heartbeat log paper mode saat tidak ada perubahan; 0 = tiap tick. |
| `POLL_MS` | `1500` | Jeda follow-up setelah rebalance (second leg). |
| `WATCH_MS` | `400` | Watcher murah: cek 1 akun pool untuk perubahan active bin. |
| `FULL_REFRESH_MS` | `10000` | Refresh penuh periodik saat active bin tidak berubah. |
| `INITIAL_SOL` | `0.5` | Modal awal saat membuat position. |
| `MIN_WALLET_SOL` | `0.05` | Stop kalau SOL wallet di bawah ini. |
| `MAX_POSITION_SOL` | `0` | Stop kalau nilai posisi melebihi ini (0 = nonaktif). |
| `MAX_REBALANCES_PER_HOUR` | `240` | Rem darurat. |
| `MAX_ACTIVE_BIN_SLIPPAGE` | `0` | Sama seperti bot asli. Naikkan ke 1–2 kalau tx sering gagal. |
| `SLIPPAGE_PCT` | `100` | 100 = limit deposit/withdraw dimatikan (seperti bot asli). |
| `PRIORITY_FEE_MICROLAMPORTS` | `0` | Priority fee opsional. |
| `CONFIRM_TIMEOUT_MS` | `30000` | Batas tunggu konfirmasi. |

---

## 4. Struktur file

```
src/config.js    konfigurasi env
src/wallet.js    load keypair + state file
src/auto.js      supervisor AUTO: scan → spawn bot → monitor → stop/exit
src/scanner.js   discovery + filter kandidat + deep-check/backtest gate
src/datapi.js    client Meteora Data API (rate-limit, cache, retry 429)
src/regime.js    evaluasi regime pool + simulasi backtest ping-pong
src/pnl.js       NAV accounting + aturan stop profitabilitas (murni)
src/journal.js   journal JSONL + blacklist/cooldown
src/exit.js      exit live satu kali: remove 100% + claim + close posisi
src/strategy.js  aturan keputusan (murni, bisa diuji)
src/paper.js     posisi virtual untuk dry-run tanpa POSITION
src/bot.js       loop utama, simulasi, build & kirim tx
scripts/timing.cjs  checker regime pool: START / LANJUT / TUNGGU / STOP
scripts/sim-runner.cjs  simulasi fixed bin vs trailing stop vs buy & hold
scripts/sim-trend.cjs   simulasi awal ping-pong vs fixed bin vs trailing stop
test/strategy.test.js
test/paper.test.js
scripts/         script inspeksi/simulasi yang dipakai saat rekonstruksi
```

Menjalankan tes logika:

```bash
npm test
```

---

## 5. Cara bot mengeksekusi

Setiap rebalance memakai satu instruksi Meteora `rebalance_liquidity`:

- `removes`: `[bin posisi, bps=10000]` → tarik 100% liquidity + klaim fee.
- `claim_fee = true`, `claim_reward = false`.
- `adds`: satu bin di target, `x0`/`y0` = seluruh amount token yang ditarik.
- `max_active_bin_slippage` dan limit amount mengikuti `.env`.
- Instruksi dibangun oleh SDK resmi `@meteora-ag/dlmm`
  (`simulateRebalancePosition` → `rebalancePosition`), lalu dikirim dan dikonfirmasi.

Bot menjaga ATA token X dan wSOL tetap ada dan memakai
`skipSolWrappingOperation: true`, sehingga tidak ada wrap/unwrap per rebalance —
sama seperti pola bot yang diamati (deposit dibayar dari hasil withdraw).

### Watcher dua tingkat

Loop tidak lagi menunggu `POLL_MS` untuk melihat bin baru:

1. Tiap `WATCH_MS` (default 400 ms) bot hanya membaca akun `LbPair` (1 akun)
   dan men-decode `activeId`. Latensi terukur ~215 ms di publicnode.
2. Kalau `activeId` berubah, baru bot menjalankan `refetchStates()` penuh
   (11 akun), membaca position, lalu mengambil keputusan.
3. Setelah rebalance, bot kembali dalam `POLL_MS` (1,5 dtk) untuk satu tick
   verifikasi. Selama order resting di `active±1`, tick berikutnya menunggu
   perubahan active bin lewat watcher.
4. Kalau tidak ada perubahan, tetap ada refresh penuh tiap `FULL_REFRESH_MS`
   (default 10 dtk) sebagai jaring aman (posisi ditutup, owner berubah, dll).

Perubahan bin terdeteksi dalam ~0,4–0,6 dtk, dan data keputusan siap
~0,9–1,1 dtk. Sebelumnya satu tick butuh ~2 dtk. Pembacaan 11 akun juga turun
karena tidak lagi dilakukan tiap tick.

---

## 6. Kapan start / stop (timing checker)

Strategi 1 bin tidak cocok dijalankan 24/7. Bot yang diamati (`Dc9P...` di pool
WEIGHTS–SOL) hanya aktif saat ada ledakan volume/volatilitas, lalu diam berjam-jam.
Karena itu ada checker regime:

```bash
# lihat kondisi pool saja
npm run timing -- <pool_address>

# sekaligus cek posisi yang sedang berjalan
POSITION=<position_address> npm run timing -- <pool_address>
```

Verdict yang keluar:

| Verdict | Arti |
|---|---|
| `START` | volume 15m ≥ ambang, range harga 15m ≥ 3 bin, tidak sedang trend satu arah. Boleh buka posisi. |
| `LANJUT` | posisi sudah jalan dan regime masih mendukung. Biarkan ping-pong. |
| `TUNGGU` | belum ada burst / harga flat / trend satu arah. Jangan entry; posisi boleh istirahat. |
| `STOP` | volume mati, posisi tertinggal jauh dari active tanpa fill, atau trend satu arah ekstrem. Matikan bot / tarik posisi. |

Ambang default (bisa di-override lewat env):

| Env | Default | Arti |
|---|---|---|
| `TIMING_START_VOL15` | `200` | USD volume 15m minimum untuk START |
| `TIMING_START_VOL_MULT` | `1.2` | minimal 1.2× baseline 15m |
| `TIMING_START_RANGE_BINS` | `3` | range harga 15m minimum (bin) |
| `TIMING_STOP_VOL15` | `60` | volume 15m di bawah ini + range < 1.5 bin = mati |
| `TIMING_STOP_TREND_PCT` | `10` | pergerakan satu arah 30m (%) |
| `TIMING_STOP_TREND_BINS` | `6` | pergerakan satu arah 30m (bin) |
| `TIMING_STOP_IDLE_MIN` | `20` | menit tanpa fill saat posisi jauh dari active |

### Pelajaran dari pool WEIGHTS–SOL

Pool `C3jkyv7vvAkMpZYUJ53KHMX4a59mH87prh8jFwyVTW7p` (WEIGHTS–SOL) dibuat
14 Des 2026 ~03:16 UTC, launch di 1,5e-6, memuncak 8,18e-6 dalam 40 menit,
lalu volume turun dari ~$32.000/jam ke ~$700/jam. Volume 5m saat launch pernah
$5.735; sekarang tinggal $0–77. Wallet 1-bin `Dc9P...`:

- masuk 03:35:48 saat chaos launch, keluar 2 menit 12 detik kemudian: **+0,138 SOL**
  (fee 0,190 SOL, churn deposit 7,3 SOL);
- diam 3 jam 23 menit;
- masuk lagi 07:01:14 saat burst volume berikutnya, lalu ditutup 08:22:20:
  **+0,072 SOL** net (fee 0,312 SOL, inventory loss ~-0,24 SOL) dari ~1 SOL modal;
- exit di harga bin 5,7747e-6. Per 08:43 UTC harga sudah 9,0363e-6 (+56,5%)
  dan total volume rally cuma ~$173 — bot 1-bin sudah keluar dan ketinggalan.
  Pasar tipis, tapi ini persis batas struktural 1 bin: ask di +1 bin menjual
  terlalu awal.

Artinya: edge 1-bin terkonsentrasi di **burst volatilitas**, bukan di pasar sepi.
LP lebar yang untung besar (`7dsg...`, `4kJW...`) ternyata mayoritas dari **fee**
(0,52 dan 0,42 SOL, sebagian belum diklaim), bukan dari kenaikan harga. Fee pool ini
memang besar; yang membedakan adalah siapa yang bisa menghindari inventory loss.
Sebagai pembanding, TWO–SOL bin step-nya sama (1%) tapi base fee cuma 2%, jadi
income fee per fill lebih kecil dan edge 1-bin di sana lebih tipis lagi.

Sebagai realita tambahan: wallet `Dc9P...` punya **176 posisi tertutup dalam 3 hari**
dengan total PnL hanya **+0,63 SOL**. Edge-nya tipis dan sangat bergantung pada timing —
bukan mesin uang.

## 7. Simulasi: 1 bin vs trend

> Catatan: bagian ini analisis untuk menjawab pertanyaan, bukan mode yang
> diimplementasikan. Bot live tetap **100% ping-pong 1 bin**; runner/trailing
> stop tidak diaktifkan.

Pertanyaan yang wajar: kalau setelah jadi token posisi tetap di `-1` bin, apakah harga
naik bisa diikuti? Secara mekanika DLMM, tidak:

- bin **di bawah** active = 100% SOL (bid);
- bin **di atas** active = 100% token (ask);
- token → SOL hanya terjadi saat harga **naik** menembus ask, bukan saat harga turun.

Jadi "tahan token sambil tetap di -1 bin" bukan posisi pasif yang valid: bin -1 harus
berisi SOL. Untuk keluar saat harga turun dari puncak, bot perlu **trailing stop**
off-chain (pantau harga, lalu remove/swap), bukan limit order. Kalau maksudnya token
dipegang di wallet dan bid -1 dipasang pakai SOL terpisah, itu bisa — tapi itu dua
pocket (runner token + bid SOL), bukan satu posisi 1 bin.

Simulasi `scripts/sim-runner.cjs` pada WEIGHTS–SOL, window 07:00–08:20 UTC, entry
yang sama di bid 5,4944e-6, modal 1 SOL, fee LP 5% per fill:

| Varian | Hasil | Harga-only | Catatan |
|---|---:|---:|---|
| Fixed bin (beli & jual di bin sama) | +10,25% | 0% | semua dari fee; jual 07:15 di 5,4944, lalu harga naik ke 5,95 |
| Trailing stop 1 bin | -1,24% | -0,99% | kena wiggle pertama |
| Trailing stop 5 bin | -3,18% | -2,94% | stop di dip 5,33, lalu harga naik |
| Trailing stop 10+ bin | +13,70% | +8,29% | tidak kena stop; masih token di akhir |
| Ping-pong observed | +4,50% | **-22,02%** | 6 fill; fee +34% menutup inventory loss |
| Buy & hold | +13,70% | +8,29% | pembanding |

Di window launch 03:15–08:20, fixed bin +10,25% sementara buy & hold +318,66%;
trailing stop 50 bin +232,51%, sedangkan trailing stop 1–5 bin justru stop-out di
dip awal. Angka launch ini kasar karena bar 5m tidak merekam urutan intrabar, tapi
arahnya jelas: **fixed bin tidak mengejar trend; trailing stop mengejar trend dengan
biaya give-back dan whipsaw.**

```bash
# window default 07:00-08:20, stop 1/5/10/20 bin
npm run sim:runner

# window launch penuh 03:15-08:20
START=1797217200 END=1797236400 STOPS=1,5,50 npm run sim:runner

# window lain: START/END dalam Unix detik, STOPS dalam bin
START=1797231600 END=1797236400 STOPS=5,10,20,50 npm run sim:runner
```

Kesimpulan:

- 1-bin ping-pong adalah mesin **fee + mean reversion**, bukan trend follower.
- "Tetap di -1 bin" = limit sell di harga entry; price PnL-nya nol, upside-nya dipotong.
- Untuk mengejar trend, tambahkan **runner** kecil (mis. 10–25% modal) yang menahan
  token dan keluar dengan trailing stop 15–25%, sementara 75–90% tetap ping-pong.
- Runner tidak menghasilkan fee saat out of range; ini trade directional, bukan MM.
- Jangan set stop terlalu rapat: di simulasi, stop 1–5 bin kalah oleh noise.

## 8. Risiko yang harus dipahami

- **Adverse selection.** Harga bisa menembus bin posisi dan berbalik; bot membeli di
  harga turun lalu menjual di harga lebih rendah saat harga terus turun.
- **Inventory 100%.** Posisi 1 bin berarti seluruh modal berpindah token setiap kali
  harga melewati bin.
- **Fee bukan profit bersih.** Fee 2–3% per flip bisa habis oleh pergerakan harga.
- **Entry terlambat.** Pool memecoin seperti WEIGHTS–SOL bisa sudah naik 4–6× sebelum
  bot masuk; sisa upside kecil, risiko dump besar. Cek `timing` dulu, jangan FOMO.
- **Trend satu arah.** Saat harga naik/turun lurus >6–10% dalam 30 menit, posisi 1 bin
  tertinggal dan hanya satu sisi yang terisi. Ini yang mengubah fee menjadi kerugian.
- **Bot asli berhenti.** Saat diperiksa, semua posisi 1-bin di pool TWO–SOL sudah ditutup;
  strategi ini sangat bergantung pada volatilitas dan volume pool.
- **Tx gagal.** `max_active_bin_slippage=1` menolak tx kalau active bin bergerak
  lebih dari 1 bin antara build dan eksekusi (error 6004,
  `ExceededBinSlippageTolerance`). Bot membangun ulang parameter deposit untuk
  active bin yang benar-benar dipakai simulasi; kalau simulasi CU menunjukkan
  6004/6003 atau saldo token kurang, tx tidak dikirim sehingga fee tidak terbuang,
  lalu dicoba lagi di tick berikutnya.
- **Posisi mixed / dust.** Fee di sisi berlawanan tidak pernah menentukan sisi
  posisi; fee tetap diklaim lewat withdraw 100%, dan kalau bukan sisi deposit ia
  tertinggal di wallet. Kalau principal benar-benar dua sisi (masing-masing
  >0,1% nilai principal), posisi tidak disentuh sampai salah satu sisi habis.
- **RPC.** Endpoint publik membatasi jumlah akun per request dan rate limit; bot sudah
  memecah request menjadi 10 akun. Dengan `TX_RPC_URL` (mis. Helius), jalur yang
  sensitif waktu — read tick, simulasi rebalance, build, kirim, konfirmasi —
  memakai RPC cepat itu, sedangkan watcher murah tiap 400ms tetap di `RPC_URL`
  agar kuota endpoint ber-API-key hemat. Pengiriman transaksi di-broadcast paralel
  ke RPC transaksi + RPC baca + RPC resmi Solana dengan signature identik
  (dedup aman) untuk ketahanan landing. Kalau RPC transaksi error/429, tick
  dilewati dan dicoba lagi di tick berikutnya.
- **Modal.** Jangan gunakan dana yang tidak siap hilang.

---

## 8b. Mode AUTO (scanner → ping-pong → berhenti otomatis)

Supervisor di `src/auto.js` membungkus bot existing tanpa mengubah core-nya:
ia men-spawn `src/bot.js` sebagai child per pool terpilih, memantau regime +
profitabilitas, lalu menghentikan dan menutup posisi (live) dan masuk
cooldown. Mode **paper bersifat paralel**: setiap kandidat yang lolos gate
mendapat bot paper sendiri (maksimum `AUTO_MAX_PAPER_POSITIONS`, default 5),
masing-masing dimonitor dan dihentikan independen — itu rig pengumpulan data
komparatif untuk belajar kebijakan live nanti. Mode **live tetap satu pool**:
tidak pernah scan/preempt selama posisi berjalan, jadi kandidat yang tampak
lebih bagus tidak akan pernah menggantikan posisi live di tengah jalan.

```bash
npm run scan    # satu kali discovery + gate, hanya mencetak (read-only)
npm run auto    # supervisor PAPER (default, tidak ada transaksi)
```

**Live hanya dengan tiga kunci sekaligus:** `AUTO_LIVE=1`, `AUTO_CONFIRM_LIVE=1`,
dan `DRY_RUN=0`. Tanpa ketiganya supervisor selalu men-spawn bot dalam mode
paper, walaupun `.env` kamu berisi `DRY_RUN=0` dan wallet.

Alur keputusan:

1. **Discovery** — Meteora Data API `GET /pools` (limit resmi 30 RPS; client
   di `src/datapi.js` membatasi diri ke ±4 RPS, cache, dedup, backoff 429).
   Filter server: blacklist, TVL, volume 30m, fee/TVL 30m.
2. **Filter tahap B** (dari respons yang sama): quote SOL, bin step
   20–125 bps, base fee ≥1%, rasio fee-per-bin ≥1,5 (setelah LP share),
   holders, freeze authority mati (**fail-closed**: tidak terkonfirmasi = tolak),
   umur pool ≥15 menit.
3. **Deep-check shortlist** (Data API volume-history + OHLCV 5m): verdict
   regime `START` (ambang sama dengan `scripts/timing.cjs`, termasuk override
   env `TIMING_*`), trend-efficiency 30m rendah (choppy, bukan searah), dan
   **backtest ping-pong 1-bin atas close 5m** (fee efektif = base + variable,
   setelah protocol share). Backtest dari close 5m bersifat konservatif:
   crossing intrabar tidak terlihat. Di mode paper backtest hanya dipakai
   untuk ranking (plus metrik shadow intrabar `backtestExpanded` yang
   dicatat untuk kalibrasi); di mode live backtest positif adalah gate keras.
   Entry juga mensyaratkan gate lolos pada `AUTO_REQUIRE_START_BARS` bar 5m
   berbeda yang berurutan (default 2) — bukan satu snapshot sesaat. Selain
   itu ada **gate non-refundable** (`AUTO_SKIP_NONREFUNDABLE=1` default):
   bin array untuk bid `active-1` dan ask `active+1` harus sudah ada
   on-chain; kalau satu saja belum ada, pool di-skip sepenuhnya (keputusan
   dicatat sebagai event `rent_gate_skip`) karena membukanya berarti
   membayar rent pembuatan bin array yang non-refundable. Selain itu ada
   **gate sharp-drop** (`AUTO_MAX_ENTRY_DROP_PCT`, default 8%): pool yang
   harganya baru crash ≥8% dalam 15 menit di-skip. Filter ini **satu sisi**
   (hanya penurunan yang ditolak) karena di data paper pool yang melonjak
   justru profit total +52,5%, sedangkan 4 sesi dengan drop ≥8% totaling
   −22,0% (korelasi |chg15| vs PnL real r=−0,46 — metrik entry terkuat
   yang pernah diukur; backtest close-only hanya r=+0,10, praktis tak
   berguna). Filter discovery mode paper lebih longgar (`AUTO_PAPER_MIN_*`)
   agar funnel pembelajaran lebih lebar; live selalu memakai ambang ketat.
4. **Monitoring & stop** — tiap `AUTO_REGIME_CHECK_SEC` supervisor mengevaluasi
   ulang regime dan NAV dalam SOL per pool yang jalan. Berhenti jika: verdict
   `STOP`; **trend satu arah kuat terdeteksi** (pelajaran dari data paper
   2026-12-15: kedua sesi 1-SOL yang rugi menunjukkan pola ini satu-dua cek
   sebelum drawdown stop); **trend lambat satu arah** (efficiency 30m ≥
   `AUTO_SLOW_TREND_EFFICIENCY` selama `AUTO_SLOW_TREND_CHECKS` cek beruntun
   sementara NAV < awal — pola bleeding sesi TWO yang tidak mencapai ambang
   strong-trend); drawdown dari puncak ≥ batas; kerugian kumulatif
   ≥ `AUTO_STOP_MAX_LOSS_PCT`; atau setelah `AUTO_STOP_MIN_RUNTIME_MIN`
   menit NAV masih ≤ awal **dan** turun dalam 30 menit terakhir.
   Batas stop bersifat **persen dari NAV awal** (bukan SOL absolut):
   `AUTO_STOP_DRAWDOWN_PCT` (default 5%) dan `AUTO_STOP_MAX_LOSS_PCT`
   (default 10%). Jadi posisi 0,005 SOL pun punya batas yang proporsional
   (0,00025 / 0,0005 SOL), bukan ambang tetap 0,02/0,1 SOL yang tidak akan
   pernah terpicu. NAV di sini = nilai ekonomi total bot dalam SOL:
   delta saldo wallet + nilai posisi (modal + fee belum di-claim) + token
   idle; di paper = nilai posisi virtual − akumulasi rent bin array.
   Tiga
   kegagalan cek regime beruntun juga berhenti. Di mode paper berhenti di
   satu pool tidak memengaruhi pool paper lain yang sedang jalan. Event
   `stop_requested` mencatat `startNavSol`, `finalNavSol`, `pnlSol`, dan
   `runtimeMin` supaya hasil komparatif antar-pool bisa dipelajari. Scan
   yang tidak berubah dalam bar yang sama tidak ditulis ulang ke journal
   (dedup), dan shutdown supervisor juga menangani SIGHUP (mis. dari
   `tmux kill-session`) secara graceful.

   **Kebijakan strong-trend exit** bisa diganti lewat
   `AUTO_STRONG_TREND_EXIT_MODE`:
   - `always` (default) — tren kuat 30m (≥10% dan ≥6 bin) langsung keluar,
     apa pun kondisi NAV. Ini perilaku yang divalidasi sesi paper awal.
   - `nav_guard` — tren kuat baru keluar kalau **NAV ≤ NAV awal** (rugi atau
     datar) **atau** giveback dari puncak ≥ `AUTO_STRONG_TREND_GIVEBACK_PCT`
     (default 5%) dari NAV awal. Winner yang masih hijau dibiarkan lanjut;
     drawdown stop (5%) tetap membatasi risiko. Kalau data NAV tidak
     tersedia, fail-safe-nya tetap keluar (perilaku `always`).
   Bandingkan kedua kebijakan offline terhadap data yang sudah tercatat:
   `npm run replay` (memutar ulang sesi-sesi di `auto-state/journal.jsonl`
   dan menunjukkan di cek ke berapa masing-masing kebijakan keluar).

   **Fast stop (di dalam bot child)** — `AUTO_FAST_STOP_MOVE_PCT` (default
   3%) dan `AUTO_FAST_STOP_WINDOW_SEC` (default 180 detik). Supervisor hanya
   mengevaluasi aturan tiap `AUTO_REGIME_CHECK_SEC` (default 120 detik), dan
   data paper menunjukkan satu celah cek sudah cukup untuk menembus semua
   ambang stop: sesi 91iHWa NAV 1,0469 → 0,9572 dalam satu cek (drawdown
   8,97% padahal batasnya 5%), sesi WAVE 1,0364 → 0,8453 (−15,47%, melewati
   batas max-loss 10%). Child sudah memantau active bin tiap `WATCH_MS`
   (400 ms live, 2 detik untuk child paper) dari satu pembacaan akun
   LbPair — tanpa RPC tambahan — sehingga bisa menghitung harga tiap
   polling. Saat posisi **memegang token**, harga turun ≥3% dalam 3 menit →
   child langsung keluar (kode keluar khusus `42`), supervisor menjurnal
   `fast_stop` dan menutup sesi sebagai **stop** (bukan crash); di live
   jalurnyaremove 100% + claim fee + close posisi. Saat posisi memegang SOL,
   nilai SOL-nya datar sehingga tidak ada fast stop (perslow/bleed ditangani
   aturan drawdown/no-profit). Jendela pengukuran mulai dari harga fill
   bila posisi baru saja terisi, sehingga crash **sebelum** fill (memang
   itulah strategi: beli saat turun) tidak memicu stop.
5. **Exit live** — child di-SIGINT, lalu `src/exit.js --yes` remove 100% +
   claim fee + close posisi. Token sisa hasil remove berada di wallet ATA
   (belum di-swap otomatis — tangani manual atau tambahkan modul swap
   terpisah). Tanpa `--yes`, `exit.js` hanya mencetak rencana. Pool yang
   berhenti masuk cooldown/blacklist `auto-state/blacklist.json`.
   **Cooldown** diatur lewat `AUTO_COOLDOWN_SEC` (default 7200 detik = 2 jam,
   berlaku untuk semua alasan stop). Nilai `0` **mematikan cooldown**: pool
   boleh di-entry lagi di scan berikutnya, dan jarak re-entry dicatat di
   journal (`bot_started.reentryGapSec`) supaya durasi cooldown terbaik bisa
   ditentukan dari data, bukan dari tebakan. Catatan: crash-loop guard
   (child paper tumbang) tetap 5 menit. Biaya churn ikut terukur: setiap
   bin array baru dipotong 0,02643 SOL dari NAV paper (`paper_array_rent`),
   dan itu pernah menyumbang 14,7% dari total PnL paper — shortening
   cooldown berarti pot PnL naik kalau re-entry sering membuat array baru.
   Setelah exit, supervisor menjurnal `exit_final_nav` (NAV pasca-exit
   termasuk rent posisi yang kembali).

   **Guard bin-array (biaya non-refundable)** — `AUTO_REFUSE_ARRAY_RENT`
   (default 1) + `AUTO_RENT_REFUSE_ACTION` (`close` | `hold`, default
   `close`). Bukti on-chain (17 Des 2026): satu bin array = **26.429.800
   lamports (0,0264298 SOL)**; `close_bin_array` **hanya boleh dilakukan admin
   pool** (simulasi → Anchor error 6015 `Invalid admin`), jadi bagi LP biasa
   rent itu **permanen hilang**. Satu-satunya cara menjaga biaya ini nol
   adalah **pencegahan**, bukan pengembalian:
   - **Live**: SDK `rebalancePosition()` sudah mengembalikan
     `initBinArrayInstructions` — kalau tidak kosong, rebalance **dibatalkan**
     (tanpa tx dikirim) dan child keluar dengan kode 43 (`rent_refused`).
     Tidak ada RPC tambahan: hook ini memakai hasil build yang memang sudah
     dilakukan.
   - **Paper**: target rebalance dihitung **setelah fill** (fill bisa membalik
     sisi yang dipegang, jadi target pun berubah dari `active-1` ke
     `active+1`), lalu array tujuan dicek on-chain lewat cache
     (`src/binarray.js`: TTL 10 menit untuk "ada", 60 detik untuk "tidak ada"
     karena siapa pun bisa membuatnya). Gerak yang ditolak tidak dijalankan →
     **tidak ada rent yang dipotong**. Akuntansi rent paper di supervisor juga
     memverifikasi on-chain saat sesi pertama kali memasuki array baru —
     rent hanya dipotong (dan alarm `rent_paid_unexpected` hanya menyala)
     bila array **terbukti belum ada**; memasuki array lama yang sudah dibuat
     LP lain gratis, sama seperti live.
   - **Entry**: sebelum posisi dibuat, array bin target dicek; kalau belum ada
     → entry dibatalkan (jalur entry SDK tidak pernah bisa membayar rent diam
     diam; tx-nya akan gagal).
   - **Supervisor** memperlakukan kode 43 seperti fast-stop: menjurnal
     `rent_refused`, lalu menjalankan jalur exit teraudit (`src/exit.js --yes`)
     di live — remove + claim + close **tanpa** membuat array baru.
   - `AUTO_RENT_REFUSE_ACTION=hold` menahan posisi tanpa rebalance (live:
     tx dibatalkan, child lanjut jalan; paper: posisi tidak bergerak, aturan
     stop normal yang akhirnya menutupnya) — knob ini disediakan untuk A/B.
   - Jaring pengaman: `applyPaperArrayRent` masih memotong rent di NAV paper;
     kalau sampai terpicu saat guard aktif, journal `rent_paid_unexpected`
     menandai ada lubang di guard.
   - Bukti pengujian (17 Des 2026): 13 suite test hijau; uji end-to-end
     dengan RPC mock yang menyembunyikan satu bin array → child menolak
     rebalance (`rebalances=0`), log `RENT REFUSED: ... ~0.02643 SOL
     non-refundable`, keluar dengan **kode 43**; replay skenario nyata
     17 Des 04:00 → NAV 1,0000 SOL tanpa potong rent (vs 0,9735702 SOL tanpa
     guard). Audit 17 Des 12:38 menemukan alarm palsu `rent_paid_unexpected`
     pukul 09:00 (supervisor memotong rent untuk array yang sudah ada
     on-chain — array tersebut terbukti ada sejak sebelum kejadian) dan
     duplikasi journal marker `rent_refused`; keduanya sudah diperbaiki
     (verifikasi on-chain saat charge, dedup marker) dengan test regresi di
     `test/pnl.test.js` & `test/auto.test.js`.
   - Hardening (audit menyeluruh 17 Des): semua jalur RPC dan spawn exit live
     punya timeout eksplisit; kegagalan satu run diisolasi (tidak membunuh
     supervisor / tidak meninggalkan child yatim); state file ditulis atomik;
     crash-resume mewarisi baseline NAV asal; `stopRun` menjurnal NAV segar;
     TVL cap fail-closed di live; error yang dilog di-scrub dari kredensial
     RPC; bot manual bisa keluar paksa dengan Ctrl-C kedua; nilai `.env` di
     luar rentang wajar ditolak saat startup.
   Soal rent: rent akun posisi ukuran minimum (**0,0212386 SOL**, terukur
   on-chain 17 Des 2026 pada tarif sysvar saat ini 2.575 lamports/byte —
   konstanta `POSITION_FEE` SDK lama 0,05740608 sudah basi karena dihitung
   pada tarif lama 6.960) **refundable** saat posisi ditutup — itu yang
   dipulihkan jalur exit ini; supervisor membacanya dari lamports akun
   sebelum exit agar akurat untuk ukuran akun berapa pun. Sebaliknya rent pembuatan
   bin array baru (~0,02643 SOL per array, terverifikasi on-chain) berstatus
   **non-refundable** — dan sekarang **tidak pernah dibayar** oleh bot
   (guard di atas). Program DLMM sebenarnya memiliki instruksi
   `close_bin_array` (rent_receiver harus ikut tanda tangan), tetapi program
   menolak signer non-admin (Anchor error 6015 `Invalid admin`), jadi
   recovery rent bin array **tidak mungkin** untuk LP biasa — satu-satunya
   jalan adalah pencegahan, bukan pengembalian.

### Dashboard log (lokal, read-only)

Dashboard terpisah yang membaca kedua journal supervisor dan menampilkannya
di browser — prosesnya tidak menyentuh bot sama sekali (hanya GET, tidak ada
tombol kontrol). Secara default terikat ke semua interface agar bisa dibuka
dari PC lain di LAN yang sama (`http://<IP-mesin>:4310`, IP-nya tercetak di
log startup); kunci ke mesin ini saja dengan `DASHBOARD_HOST=127.0.0.1`.
Jangan port-forward dashboard ini ke internet:

```bash
npm run dashboard        # http://<IP-mesin>:4310  (atau http://127.0.0.1:4310 di mesin ini)
```

Di tmux: `tmux new -s dashboard -d 'cd /root/dlmm-pingpong && npm run dashboard'`.
Isinya: status kedua cabang, PnL hari ini/total, kurva PnL kumulatif sesi
tutup, posisi terbuka (NAV & verdict terakhir), feed kejadian yang bisa
difilter/dicari, dan tabel sesi yang baru tutup. Port bisa diganti dengan
`DASHBOARD_PORT` atau `--port=<n>`. Mematikan dashboard tidak memengaruhi bot.
Dashboard juga **mengikuti lifecycle supervisor**: menyalakan supervisor
(default `AUTO_DASHBOARD=1`) otomatis menyalakannya, dan ia berhenti sendiri
setelah supervisor terakhir mati (matikan otomatisnya dengan
`AUTO_DASHBOARD=0`; menjalankan `npm run dashboard` manual tetap bisa dan
tidak ikut berhenti otomatis).

Catatan operasi:

- Pakai **wallet khusus bot** untuk auto-live: NAV dihitung dari delta saldo
  wallet + nilai posisi + idle token dari withdraw, jadi aktivitas lain di
  wallet yang sama mengotori pengukuran profit.
- Semua event (scan, gate, NAV snapshot, stop, exit, crash) ditulis ke
  `auto-state/journal.jsonl`; state bot per pool di
  `auto-state/state-<pool>.json`. SIGINT/SIGHUP ke supervisor meneruskan
  sinyal ke semua child, lalu menjurnal ringkasan sesi yang sedang jalan
  sebagai `session_end_shutdown` (paper berakhir di situ; live
  **dibiarkan terbuka** dan ditandai `positionLeftOpen`, tidak setengah exit).
- Jalur remove live pada `src/exit.js` terverifikasi statis terhadap SDK dan
  unit-test untuk guard owner/range, tetapi **belum pernah dieksekusi dengan
  dana sungguhan** — uji pertama wajib nominal kecil dengan diawasi manual.
- Konfigurasi lengkap ada di blok `AUTO_*` pada `.env.example`.

---

## 9. Disclaimer

Kode ini tidak memberi jaminan profit, tidak diaudit, dan bukan nasihat keuangan.
Gunakan dengan risiko sendiri.

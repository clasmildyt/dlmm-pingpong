#!/usr/bin/env node
/**
 * Simulasi satu trade: membandingkan cara keluar dari posisi 1-bin.
 *
 *   B. fixed bin   : beli di bin -1, jual kembali di bin yang sama (limit)
 *   C. trailing    : beli di bin -1, tahan token, jual di pasar kalau harga
 *                    turun N bin dari puncak (stop-loss trailing, off-chain)
 *   D. buy & hold  : beli di bin -1, tahan sampai akhir window
 *   A. ping-pong   : strategi observed, re-center tiap bin (pembanding)
 *
 * Fee:
 *   - entry lewat bid yang kena fill = LP EARN fee (limit fill)
 *   - exit lewat ask limit           = LP EARN fee
 *   - exit lewat market/stop         = LP BAYAR fee (swap keluar)
 *   - ping-pong                      = EARN fee tiap fill
 *
 * Ini model kasar di jalur harga 5m, bukan backtest presisi. Tujuannya
 * memisahkan PnL harga dari income fee, supaya kelihatan mana yang benar-
 * benar mengejar trend dan mana yang cuma panen fee.
 */
const POOL = process.env.POOL || 'C3jkyv7vvAkMpZYUJ53KHMX4a59mH87prh8jFwyVTW7p';
const START = Number(process.env.START || 1797231600); // 07:00 UTC
const END = Number(process.env.END || 1797236400); // 08:20 UTC
const FEE = Number(process.env.FEE ?? 0.05);
const STOPS = (process.env.STOPS || '1,5,10,20').split(',').map(Number);
const STEP = 0.01;

async function jget(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

(async () => {
  const res = await jget(
    `https://dlmm.datapi.meteora.ag/pools/${POOL}/ohlcv?timeframe=5m&start_time=${START}&end_time=${END}`
  );
  const bars = (res.data || res).filter((b) => Number(b.volume) >= 0);
  if (!bars.length) throw new Error('tidak ada bar');

  const ref = Number(bars[0].open);
  const binOf = (p) => Math.round(Math.log(p / ref) / Math.log(1 + STEP));
  const priceOf = (b) => ref * Math.pow(1 + STEP, b);

  // Jalur bin: O->L->H->C kalau naik, O->H->L->C kalau turun.
  const path = [];
  const pathTime = [];
  for (const bar of bars) {
    const o = Number(bar.open),
      h = Number(bar.high),
      l = Number(bar.low),
      c = Number(bar.close);
    const seq = c >= o ? [o, l, h, c] : [o, h, l, c];
    if (!path.length) {
      path.push(binOf(seq[0]));
      pathTime.push(bar.timestamp);
    }
    for (let i = 1; i < seq.length; i++) {
      const a = path[path.length - 1];
      const b = binOf(seq[i]);
      if (b > a)
        for (let x = a + 1; x <= b; x++) {
          path.push(x);
          pathTime.push(bar.timestamp);
        }
      else if (b < a)
        for (let x = a - 1; x >= b; x--) {
          path.push(x);
          pathTime.push(bar.timestamp);
        }
    }
  }

  const entryBin = path[0] - 1;
  let entryIdx = -1;
  for (let i = 1; i < path.length; i++) {
    if (path[i] <= entryBin) {
      entryIdx = i;
      break;
    }
  }
  const t = (i) => new Date(pathTime[i] * 1000).toISOString().slice(11, 16);
  const pct = (v) => `${((v - 1) * 100).toFixed(2)}%`;
  const entryPx = priceOf(entryBin);

  console.log(`\nPool ${POOL.slice(0, 8)}  window ${t(0)} -> ${t(path.length - 1)}`);
  console.log(`Harga awal ${priceOf(path[0]).toExponential(4)}  entry bid ${entryBin} @ ${entryPx.toExponential(4)}`);
  if (entryIdx < 0) {
    console.log('Bid tidak pernah kena fill di window ini.');
    return;
  }
  console.log(`Entry fill di ${t(entryIdx)}  (harga turun ke bin ${entryBin})\n`);

  // Nilai token setelah entry, sudah termasuk fee entry (LP earn fee).
  const tokens = (1 / entryPx) * (1 + FEE);

  // B. fixed bin: exit saat harga kembali ke entryBin.
  let bExit = null;
  for (let i = entryIdx + 1; i < path.length; i++) {
    if (path[i] >= entryBin) {
      bExit = { i, bin: entryBin, px: priceOf(entryBin) };
      break;
    }
  }
  const bVal = bExit ? tokens * bExit.px * (1 + FEE) : tokens * priceOf(path[path.length - 1]);

  // C. trailing stop N bin dari puncak; exit di pasar (bayar fee).
  function trailing(n) {
    let peak = path[entryIdx];
    for (let i = entryIdx + 1; i < path.length; i++) {
      if (path[i] > peak) peak = path[i];
      const stop = peak - n;
      if (path[i] <= stop) {
        const exitBin = Math.min(stop, path[i]);
        const px = priceOf(exitBin);
        return { i, bin: exitBin, peak, px, val: tokens * px * (1 - FEE) };
      }
    }
    const px = priceOf(path[path.length - 1]);
    return { i: path.length - 1, bin: path[path.length - 1], peak, px, val: tokens * px, open: true };
  }

  // D. buy & hold sampai akhir.
  const dPx = priceOf(path[path.length - 1]);
  const dVal = tokens * dPx;

  // A. ping-pong observed (re-center tiap bin) + pemisahan fee vs harga.
  function pingpong(fee) {
    let active = path[0];
    let side = 'Y',
      pos = active - 1,
      y = 1,
      x = 0,
      fills = 0;
    for (let i = 1; i < path.length; i++) {
      const prev = active;
      active = path[i];
      if (side === 'Y' && active < prev && pos >= active && pos < prev) {
        x = (y / priceOf(pos)) * (1 + fee);
        y = 0;
        side = 'X';
        fills++;
        pos = active + 1;
      } else if (side === 'X' && active > prev && pos > prev && pos <= active) {
        y = x * priceOf(pos) * (1 + fee);
        x = 0;
        side = 'Y';
        fills++;
        pos = active - 1;
      } else {
        pos = side === 'Y' ? active - 1 : active + 1;
      }
    }
    const val = side === 'X' ? x * priceOf(active) : y;
    return { val, fills, side };
  }
  const a0 = pingpong(0);
  const aF = pingpong(FEE);

  const rows = [];
  rows.push(['B fixed bin (limit sell)', bVal, bExit ? `${t(bExit.i)} @ ${bExit.px.toExponential(4)}` : 'belum exit (mark)']);
  for (const n of STOPS) {
    const c = trailing(n);
    rows.push([`C trailing stop ${n} bin`, c.val, `${t(c.i)} @ ${c.px.toExponential(4)}${c.open ? ' (masih token)' : ''}`]);
  }
  rows.push(['D buy & hold', dVal, `${t(path.length - 1)} @ ${dPx.toExponential(4)}`]);
  rows.push(['A ping-pong observed', aF.val, `${aF.fills} fill, side ${aF.side}`]);
  rows.push(['A price-only (fee=0)', a0.val, `${a0.fills} fill, side ${a0.side}`]);

  console.log('Hasil akhir dari 1 SOL (entry di bid yang sama):');
  for (const [name, val, note] of rows) {
    console.log(`  ${name.padEnd(26)} ${val.toFixed(4)} SOL  ${pct(val).padStart(9)}   ${note}`);
  }

  console.log('\nCara baca:');
  console.log('- B fixed bin: harga PnL = 0% (beli & jual di bin sama).');
  console.log('  Semua untungnya dari fee; trend naik dilewatkan setelah sell pertama.');
  console.log('- C trailing: ikut naik, keluar setelah pullback N bin. Exit bayar fee,');
  console.log('  jadi hasilnya = harga puncak - N bin - fee. Ini yang mengejar trend.');
  console.log('- D buy & hold: pembanding, tanpa fee LP, ikut semua naik/turun.');
  console.log('- A ping-pong: fee income vs inventory loss; lihat baris price-only.');
  console.log(`\nFee model: ${(FEE * 100).toFixed(1)}% per fill, hanya jika bin kamu yang`);
  console.log('di-swap dan kamu pemilik mayoritas liquidity di bin itu. Kalau ada LP');
  console.log('lain di bin yang sama, fee kamu lebih kecil.');
})().catch((e) => {
  console.error('sim gagal:', e.message);
  process.exit(1);
});

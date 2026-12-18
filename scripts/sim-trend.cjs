#!/usr/bin/env node
/**
 * Simulasi kasar 1-bin DLMM pada jalur harga 5m:
 *   A. ping-pong observed  : beli di active-1, jual di active+1, re-center tiap bin
 *   B. fixed di -1         : setelah jadi token, posisi tidak dipindah
 *   C. trailing stop M bin : beli di -1, tahan token, jual kalau harga turun M bin dari puncak
 *   D. buy & hold
 *
 * Model: tiap crossing bin = 1 fill, fee FEE% dari notional (default 5%,
 * dikalibrasi dari fee E1Qn: 0.266 SOL / ~5 fill pada 1 SOL).
 * Ini bukan backtest presisi; arah dan besarnya cukup untuk membandingkan logika.
 */
const POOL = process.argv[2] || 'C3jkyv7vvAkMpZYUJ53KHMX4a59mH87prh8jFwyVTW7p';
const START = Number(process.argv[3] || 1797231600); // 07:00 UTC
const END = Number(process.argv[4] || 1797236400); // 08:20 UTC
const FEE = Number(process.env.FEE ?? 0.05);
const STOP_BINS = Number(process.env.STOP_BINS ?? 5);

async function jget(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

(async () => {
  const res = await jget(
    `https://dlmm.datapi.meteora.ag/pools/${POOL}/ohlcv?timeframe=5m&start_time=${START}&end_time=${END}`
  );
  const bars = (res.data || res).filter((b) => Number(b.volume) >= 0);
  const step = 0.01;
  const ref = Number(bars[0].open);
  const binOf = (p) => Math.round(Math.log(p / ref) / Math.log(1 + step));
  const priceOf = (b) => ref * Math.pow(1 + step, b);

  // Jalur bin di dalam tiap bar 5m: O->L->H->C kalau naik, O->H->L->C kalau turun.
  const path = [];
  for (const bar of bars) {
    const o = Number(bar.open),
      h = Number(bar.high),
      l = Number(bar.low),
      c = Number(bar.close);
    const seq = c >= o ? [o, l, h, c] : [o, h, l, c];
    if (!path.length) path.push(binOf(seq[0]));
    for (let i = 1; i < seq.length; i++) {
      const a = path[path.length - 1];
      const b = binOf(seq[i]);
      if (b > a) for (let x = a + 1; x <= b; x++) path.push(x);
      else if (b < a) for (let x = a - 1; x >= b; x--) path.push(x);
    }
  }

  function simA() {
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
        const p = priceOf(pos);
        x = (y / p) * (1 + FEE);
        y = 0;
        side = 'X';
        fills++;
        pos = active + 1;
      } else if (side === 'X' && active > prev && pos > prev && pos <= active) {
        const p = priceOf(pos);
        y = x * p * (1 + FEE);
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

  function simB() {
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
        const p = priceOf(pos);
        x = (y / p) * (1 + FEE);
        y = 0;
        side = 'X';
        fills++;
      } else if (side === 'X' && active > prev && pos > prev && pos <= active) {
        const p = priceOf(pos);
        y = x * p * (1 + FEE);
        x = 0;
        side = 'Y';
        fills++;
      }
    }
    const val = side === 'X' ? x * priceOf(active) : y;
    return { val, fills, side };
  }

  function simC(stopBins = STOP_BINS) {
    let active = path[0];
    let side = 'Y',
      pos = active - 1,
      y = 1,
      x = 0,
      fills = 0,
      peak = null,
      stop = null;
    for (let i = 1; i < path.length; i++) {
      const prev = active;
      active = path[i];
      if (side === 'Y' && active < prev && pos >= active && pos < prev) {
        const p = priceOf(pos);
        x = (y / p) * (1 + FEE);
        y = 0;
        side = 'X';
        fills++;
        peak = active;
        stop = active - stopBins;
      } else if (side === 'X') {
        peak = Math.max(peak, active);
        stop = peak - stopBins;
        if (active <= stop) {
          const p = priceOf(stop);
          y = x * p * (1 + FEE);
          x = 0;
          side = 'Y';
          fills++;
          pos = active - 1;
        }
      } else {
        pos = active - 1;
      }
    }
    const val = side === 'X' ? x * priceOf(active) : y;
    return { val, fills, side };
  }

  function simD() {
    const entry = priceOf(path[0]);
    const exit = priceOf(path[path.length - 1]);
    return { val: exit / entry, fills: 0, side: 'X' };
  }

  const a = simA(),
    b = simB(),
    c = simC(),
    d = simD();
  const fmt = (r) => `final ${r.val.toFixed(4)} SOL  (${((r.val - 1) * 100).toFixed(2)}%)  fills ${r.fills}  side ${r.side}`;

  console.log(`\nSimulasi ${bars[0].timestamp_str} -> ${bars[bars.length - 1].timestamp_str}`);
  console.log(`FEE ${(FEE * 100).toFixed(1)}% per fill, stop ${STOP_BINS} bin\n`);
  console.log('A. observed ping-pong ±1 :', fmt(a));
  console.log('B. fixed di bin -1       :', fmt(b));
  console.log('C. trailing stop X       :', fmt(c));
  console.log('D. buy & hold            :', fmt(d));
  console.log('\nUntuk C, variasi stop:');
  for (const m of [3, 5, 8, 12]) console.log(`  stop ${m} bin:`, fmt(simC(m)));
  console.log('');
})().catch((e) => {
  console.error('sim gagal:', e.message);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Timing checker untuk strategi 1-bin ping-pong.
 *
 * Membaca kondisi pool dari datapi Meteora + status posisi (opsional) dan
 * mencetak verdict: START / LANJUT / TUNGGU / STOP.
 *
 * Pemakaian:
 *   node scripts/timing.cjs                     # pakai POOL dari .env
 *   node scripts/timing.cjs <pool_address>
 *   POSITION=<position_address> node scripts/timing.cjs
 *
 * Ambang batas bisa diubah lewat env (lihat README bagian "Kapan start/stop").
 */
require('dotenv').config();

const API = 'https://dlmm.datapi.meteora.ag';
const DEFAULT_POOL = 'cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV';

const POOL = process.argv[2] || process.env.POOL || DEFAULT_POOL;
const POSITION = process.env.POSITION || '';
const RPC_URL = process.env.RPC_URL || 'https://solana-rpc.publicnode.com';

const CFG = {
  // Entry: butuh burst volume + pergerakan harga.
  startVol15: num('TIMING_START_VOL15', 200), // USD dalam 3 bar 5m terakhir
  startVolMult: num('TIMING_START_VOL_MULT', 1.2), // x baseline 15m (median 5m x 3)
  startRangeBins: num('TIMING_START_RANGE_BINS', 3), // range 15m dalam bin
  // Stop: volume mati / harga flat / posisi ditinggal.
  stopVol15: num('TIMING_STOP_VOL15', 60),
  stopRangeBins: num('TIMING_STOP_RANGE_BINS', 1.5),
  stopIdleMin: num('TIMING_STOP_IDLE_MIN', 20), // menit tanpa fill
  stopTrendPct: num('TIMING_STOP_TREND_PCT', 10), // 1 arah dalam 30 menit
  stopTrendBins: num('TIMING_STOP_TREND_BINS', 6),
};

function num(k, d) {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
}

async function jget(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function fmtUsd(v) {
  return `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function fmtPct(v) {
  return `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
}

function fmtPrice(v) {
  return Number(v).toExponential(3);
}

// Perubahan harga p1 -> p2 dinyatakan dalam jumlah bin.
function binsBetween(p1, p2, binStep) {
  return Math.log(p2 / p1) / Math.log(1 + binStep / 10000);
}

function completedBars(bars, tfSec) {
  const now = Math.floor(Date.now() / 1000);
  return bars.filter((b) => b.timestamp + tfSec <= now);
}

function sumVol(bars) {
  return bars.reduce((s, b) => s + Number(b.volume || 0), 0);
}

(async () => {
  const now = Math.floor(Date.now() / 1000);
  const pool = await jget(`${API}/pools/${POOL}`);
  const binStep = Number(pool.pool_config?.bin_step ?? 100);
  const ageMin = (Date.now() - Number(pool.created_at)) / 60000;

  const start = now - 6 * 3600;
  const [volRes, ohlcvRes] = await Promise.all([
    jget(`${API}/pools/${POOL}/volume/history?timeframe=5m&start_time=${start}&end_time=${now}`),
    jget(`${API}/pools/${POOL}/ohlcv?timeframe=5m&start_time=${start}&end_time=${now}`),
  ]);

  const volBars = completedBars(volRes.data || [], 300).slice(-72);
  const priceBars = completedBars(ohlcvRes.data || ohlcvRes || [], 300).slice(-72);
  if (volBars.length < 6 || priceBars.length < 6) {
    throw new Error('data 5m belum cukup untuk menilai regime');
  }

  const last = (a) => a[a.length - 1];
  const vol5 = sumVol(volBars.slice(-1));
  const vol15 = sumVol(volBars.slice(-3));
  const vol30 = sumVol(volBars.slice(-6));
  const vol60 = sumVol(volBars.slice(-12));
  const baseline = median(volBars.slice(-13, -1).map((b) => Number(b.volume || 0)));
  const vol15Mult = baseline > 0 ? vol15 / (baseline * 3) : 0;

  const p15 = last(priceBars).close;
  const pPrev15 = priceBars[priceBars.length - 4].close;
  const pPrev30 = priceBars[priceBars.length - 7]?.close ?? pPrev15;
  const pPrev60 = priceBars[priceBars.length - 13]?.close ?? pPrev30;
  const chg15 = p15 / pPrev15 - 1;
  const chg30 = p15 / pPrev30 - 1;
  const chg60 = p15 / pPrev60 - 1;

  const last3 = priceBars.slice(-3);
  const high15 = Math.max(...last3.map((b) => Number(b.high)));
  const low15 = Math.min(...last3.map((b) => Number(b.low)));
  const range15 = binsBetween(low15, high15, binStep);

  const last12 = priceBars.slice(-12);
  const high60 = Math.max(...last12.map((b) => Number(b.high)));
  const low60 = Math.min(...last12.map((b) => Number(b.low)));
  const range60 = binsBetween(low60, high60, binStep);

  const allBars = completedBars(ohlcvRes.data || ohlcvRes || [], 300);
  const ath = Math.max(...allBars.map((b) => Number(b.high)));
  const drawdown = p15 / ath - 1;

  const fee1h = Number(pool.fees?.['1h'] ?? 0);
  const feeTvl1h = pool.tvl > 0 ? (fee1h / pool.tvl) * 100 : 0;

  // ---- status posisi (opsional) ----
  let position = null;
  let activeBin = null;
  let positionError = '';
  if (POSITION) {
    try {
      const DLMM = require('@meteora-ag/dlmm');
      const { Connection, PublicKey } = require('@solana/web3.js');
      const conn = new Connection(RPC_URL, 'confirmed');
      const dlmm = await DLMM.create(conn, new PublicKey(POOL));
      const ab = await dlmm.getActiveBin();
      activeBin = ab.binId;
      const p = await dlmm.getPosition(new PublicKey(POSITION));
      const d = p.positionData;

      let events = [];
      try {
        const h = await jget(`${API}/positions/${POSITION}/historical`);
        events = (h.events || []).slice().sort((a, b) => a.blockTime - b.blockTime);
      } catch (_) {
        /* event history tidak wajib */
      }
      const nowMs = Date.now();
      const lastEvent = events.length ? events[events.length - 1] : null;
      const ev10 = events.filter((e) => nowMs - e.blockTime <= 10 * 60000).length;
      const ev30 = events.filter((e) => nowMs - e.blockTime <= 30 * 60000).length;
      const fee30 = events
        .filter((e) => e.eventType === 'claim_fee' && nowMs - e.blockTime <= 30 * 60000)
        .reduce((s, e) => s + Number(e.totalUsd || 0), 0);

      position = {
        address: POSITION,
        lower: d.lowerBinId,
        upper: d.upperBinId,
        width: d.upperBinId - d.lowerBinId + 1,
        amountX: d.totalXAmount.toString(),
        amountY: d.totalYAmount.toString(),
        inRange: activeBin >= d.lowerBinId && activeBin <= d.upperBinId,
        distBins:
          activeBin > d.upperBinId
            ? activeBin - d.upperBinId
            : activeBin < d.lowerBinId
              ? d.lowerBinId - activeBin
              : 0,
        lastEventAgeMin: lastEvent ? (nowMs - lastEvent.blockTime) / 60000 : null,
        ev10,
        ev30,
        fee30,
      };
    } catch (e) {
      positionError = e.message.slice(0, 160);
    }
  }

  // ---- verdict ----
  const vol15Threshold = Math.max(CFG.startVol15, baseline * 3 * CFG.startVolMult);
  const burst = vol15 >= vol15Threshold;
  const moving = range15 >= CFG.startRangeBins;
  const dead = vol15 < CFG.stopVol15 && range15 < CFG.stopRangeBins;
  const strongTrend =
    Math.abs(chg30) >= CFG.stopTrendPct / 100 &&
    Math.abs(binsBetween(pPrev30, p15, binStep)) >= CFG.stopTrendBins;
  const farOut = position && !position.inRange && position.distBins > 3;
  const idle =
    position &&
    farOut &&
    position.lastEventAgeMin !== null &&
    position.lastEventAgeMin > CFG.stopIdleMin;

  let verdict;
  let reasons = [];

  if (position) {
    if (idle) {
      verdict = 'STOP';
      reasons.push(
        `posisi di luar range ${position.distBins} bin dari active dan tidak ada fill ${Math.round(position.lastEventAgeMin)} menit`
      );
    } else if (dead) {
      verdict = 'STOP';
      reasons.push(`volume 15m ${fmtUsd(vol15)} < ${fmtUsd(CFG.stopVol15)} dan range ${range15.toFixed(1)} bin < ${CFG.stopRangeBins}`);
    } else if (strongTrend && farOut) {
      verdict = 'STOP';
      reasons.push(`harga bergerak satu arah ${fmtPct(chg30)} dalam 30m dan posisi tertinggal ${position.distBins} bin - inventory berisiko`);
    } else if (strongTrend) {
      verdict = 'TUNGGU';
      reasons.push(`trend satu arah ${fmtPct(chg30)} dalam 30m; jangan chase, biarkan resting order di ${position.lower}..${position.upper}`);
    } else if (burst && moving) {
      verdict = 'LANJUT';
      reasons.push('volume dan volatilitas masih cukup; biarkan posisi ping-pong');
    } else {
      verdict = 'TUNGGU';
      reasons.push('tidak ada burst baru; posisi boleh istirahat, jangan chase');
    }
  } else {
    if (dead) {
      verdict = 'TUNGGU';
      reasons.push(`pool mati: volume 15m ${fmtUsd(vol15)}, range ${range15.toFixed(1)} bin`);
    } else if (strongTrend) {
      verdict = 'TUNGGU';
      reasons.push(`trend satu arah ${fmtPct(chg30)} dalam 30m - jangan entry 1 bin melawan trend`);
    } else if (!burst) {
      verdict = 'TUNGGU';
      reasons.push(`belum ada burst: volume 15m ${fmtUsd(vol15)} < ${fmtUsd(vol15Threshold)} (baseline 5m ${fmtUsd(baseline)})`);
    } else if (!moving) {
      verdict = 'TUNGGU';
      reasons.push(`volume ada tapi harga flat: range 15m ${range15.toFixed(1)} bin < ${CFG.startRangeBins} bin`);
    } else {
      verdict = 'START';
      reasons.push(`burst volume ${fmtUsd(vol15)}/15m (${(vol15 / Math.max(baseline * 3, 1)).toFixed(1)}x baseline) + range ${range15.toFixed(1)} bin`);
    }
  }

  // ---- output ----
  const verdictLabel = {
    START: 'START  (boleh mulai)',
    LANJUT: 'LANJUT (biarkan jalan)',
    TUNGGU: 'TUNGGU (jangan entry baru / jangan tambah)',
    STOP: 'STOP   (matikan / tarik)',
  }[verdict];

  console.log('');
  console.log(`=== TIMING CHECK: ${pool.name || POOL} ===`);
  console.log(`Pool        ${POOL}`);
  console.log(`Umur pool   ${Math.floor(ageMin / 60)}j ${Math.round(ageMin % 60)}m | binStep ${binStep} (${(binStep / 100).toFixed(2)}% per bin)`);
  console.log(`Harga       ${fmtPrice(p15)} | 15m ${fmtPct(chg15)} | 30m ${fmtPct(chg30)} | 60m ${fmtPct(chg60)} | drawdown dari ATH 6j ${fmtPct(drawdown)}`);
  console.log(`Range      15m ${range15.toFixed(1)} bin | 60m ${range60.toFixed(1)} bin`);
  console.log(`Volume     5m ${fmtUsd(vol5)} | 15m ${fmtUsd(vol15)} | 30m ${fmtUsd(vol30)} | 60m ${fmtUsd(vol60)} | baseline 5m ${fmtUsd(baseline)}`);
  console.log(`Likuiditas TVL ${fmtUsd(pool.tvl)} | fee/TVL 1h ${feeTvl1h.toFixed(1)}% | APR ${Number(pool.apr || 0).toFixed(0)}%`);
  console.log(`Active bin  ${activeBin ?? 'n/a (set POSITION untuk membaca via RPC)'}`);
  if (position) {
    console.log(
      `Posisi      ${position.address} | bin ${position.lower}..${position.upper} (${position.width} bin) | ${
        position.inRange ? 'IN RANGE' : `OUT ${position.distBins} bin`
      } | X ${position.amountX} / Y ${position.amountY}`
    );
    console.log(
      `Aktivitas   event 10m ${position.ev10} | 30m ${position.ev30} | fill terakhir ${
        position.lastEventAgeMin === null ? 'n/a' : Math.round(position.lastEventAgeMin) + 'm lalu'
      } | fee 30m ${fmtUsd(position.fee30)}`
    );
  } else if (POSITION) {
    console.log(`Posisi      gagal dibaca: ${positionError}`);
  } else {
    console.log('Posisi      - (set POSITION=<alamat> untuk cek posisi berjalan)');
  }
  console.log('');
  console.log(`VERDICT     ${verdictLabel}`);
  for (const r of reasons) console.log(`  - ${r}`);
  console.log('');
  console.log('Catatan: verdict ini regime pool, bukan jaminan profit. Cek ulang tiap 5-10 menit.');
  console.log('');
})().catch((e) => {
  console.error('timing check gagal:', e.message);
  process.exit(1);
});

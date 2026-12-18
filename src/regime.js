/**
 * Pool-regime evaluation for the 1-bin ping-pong strategy.
 *
 * Mirrors the thresholds/verdicts of scripts/timing.cjs (kept in sync by
 * test/regime.test.js expectations) and adds two metrics the timing script
 * does not compute:
 *  - trendEfficiency30: |net 30m move| / total path moved in 30m. Near 1 =
 *    one-way trend (toxic for ping-pong); low = choppy/mean-reverting.
 *  - simulatePingpongBacktest(): replays bar closes through the same paper
 *    state machine the dry-run bot uses (src/paper.js), so the gate measures
 *    an LVR-net-style outcome instead of headline fee APR. Intrabar paths are
 *    invisible to bar data, so this is an estimate, not a fill reconstruction.
 */

const { createPaperPosition, paperStep } = require("./paper");

const DEFAULT_REGIME_CFG = {
  startVol15: 200,
  startVolMult: 1.2,
  startRangeBins: 3,
  stopVol15: 60,
  stopRangeBins: 1.5,
  stopIdleMin: 20,
  stopTrendPct: 10,
  stopTrendBins: 6,
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Distance between two prices measured in bins (can be fractional). */
function binsBetween(p1, p2, binStep) {
  if (!(p1 > 0) || !(p2 > 0) || !(binStep > 0)) return 0;
  return Math.log(p2 / p1) / Math.log(1 + binStep / 10000);
}

/**
 * Normalize raw datapi bars to {timestamp, open, high, low, close, volume}
 * finite numbers, dropping unusable rows. Price orientation (Y-per-X vs
 * inverted) does not matter here except inside the backtest, handled by the
 * caller inverting prices when SOL is token X.
 */
function normalizeBars(bars) {
  if (!Array.isArray(bars)) return [];
  const out = [];
  for (const b of bars) {
    const bar = {
      timestamp: num(b.timestamp),
      open: num(b.open),
      high: num(b.high),
      low: num(b.low),
      close: num(b.close),
      volume: num(b.volume) ?? 0,
    };
    if (
      bar.timestamp !== null &&
      bar.open !== null &&
      bar.high !== null &&
      bar.low !== null &&
      bar.close !== null &&
      bar.close > 0 &&
      bar.high > 0 &&
      bar.low > 0
    ) {
      out.push(bar);
    }
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

function completedBars(bars, tfSec, nowSec) {
  return bars.filter((b) => b.timestamp + tfSec <= nowSec);
}

/**
 * Volume-history bars from the Data API carry only {timestamp, volume, fees}
 * (no OHLC). Normalize those separately so they are not dropped by the
 * OHLC normalizer above.
 */
function normalizeVolumeBars(bars) {
  if (!Array.isArray(bars)) return [];
  const out = [];
  for (const b of bars) {
    const timestamp = num(b.timestamp);
    const volume = num(b.volume);
    if (timestamp !== null && volume !== null) out.push({ timestamp, volume });
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Evaluate regime from 5m volume+price bars.
 * positionInfo (optional): { inRange, distBins, lastEventAgeMin }
 * Returns { verdict: START|LANJUT|TUNGGU|STOP, reasons, metrics, ok }
 * ok=false when there is not enough data to judge (caller should TUNGGU).
 */
function evaluateRegime({ volBars, priceBars, binStep, positionInfo = null, cfg = {}, nowSec }) {
  const C = { ...DEFAULT_REGIME_CFG, ...cfg };
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const vb = completedBars(normalizeVolumeBars(volBars), 300, now).slice(-72);
  const pb = completedBars(normalizeBars(priceBars), 300, now).slice(-72);
  if (vb.length < 6 || pb.length < 6) {
    return {
      ok: false,
      verdict: "TUNGGU",
      reasons: ["data 5m belum cukup untuk menilai regime"],
      metrics: {},
    };
  }
  const sumVol = (bars) => bars.reduce((s, b) => s + (b.volume || 0), 0);
  const vol15 = sumVol(vb.slice(-3));
  const baseline = median(vb.slice(-13, -1).map((b) => b.volume || 0));
  const vol15Mult = baseline > 0 ? vol15 / (baseline * 3) : 0;

  const last = (a) => a[a.length - 1];
  const p15 = last(pb).close;
  const pPrev15 = pb[pb.length - 4].close;
  const pPrev30 = pb[pb.length - 7]?.close ?? pPrev15;
  const chg15 = p15 / pPrev15 - 1;
  const chg30 = p15 / pPrev30 - 1;

  const last3 = pb.slice(-3);
  const high15 = Math.max(...last3.map((b) => b.high));
  const low15 = Math.min(...last3.map((b) => b.low));
  const range15 = binsBetween(low15, high15, binStep);

  // Trend efficiency over the last 30m (6 bars): net log move vs total path.
  const last6 = pb.slice(-6);
  let path30 = 0;
  for (let i = 1; i < last6.length; i++) {
    path30 += Math.abs(Math.log(last6[i].close / last6[i - 1].close));
  }
  const net30 = Math.abs(Math.log(p15 / last6[0].close));
  const trendEfficiency30 = path30 > 0 ? Math.min(1, net30 / path30) : 0;

  const vol15Threshold = Math.max(C.startVol15, baseline * 3 * C.startVolMult);
  const burst = vol15 >= vol15Threshold;
  const moving = range15 >= C.startRangeBins;
  const dead = vol15 < C.stopVol15 && range15 < C.stopRangeBins;
  const strongTrend =
    Math.abs(chg30) >= C.stopTrendPct / 100 &&
    Math.abs(binsBetween(pPrev30, p15, binStep)) >= C.stopTrendBins;
  const farOut = Boolean(positionInfo && !positionInfo.inRange && positionInfo.distBins > 3);
  const idle = Boolean(
    positionInfo &&
      farOut &&
      positionInfo.lastEventAgeMin !== null &&
      positionInfo.lastEventAgeMin !== undefined &&
      positionInfo.lastEventAgeMin > C.stopIdleMin
  );

  let verdict;
  const reasons = [];
  if (positionInfo) {
    if (idle) {
      verdict = "STOP";
      reasons.push(
        `posisi di luar range ${positionInfo.distBins} bin dari active dan tidak ada fill ${Math.round(positionInfo.lastEventAgeMin)} menit`
      );
    } else if (dead) {
      verdict = "STOP";
      reasons.push(`volume 15m $${Math.round(vol15)} < $${C.stopVol15} dan range ${range15.toFixed(1)} bin < ${C.stopRangeBins}`);
    } else if (strongTrend && farOut) {
      verdict = "STOP";
      reasons.push(`harga satu arah ${(chg30 * 100).toFixed(1)}% dalam 30m dan posisi tertinggal ${positionInfo.distBins} bin`);
    } else if (strongTrend) {
      verdict = "TUNGGU";
      reasons.push(`trend satu arah ${(chg30 * 100).toFixed(1)}% dalam 30m; jangan chase`);
    } else if (burst && moving) {
      verdict = "LANJUT";
      reasons.push("volume dan volatilitas cukup; biarkan ping-pong");
    } else {
      verdict = "TUNGGU";
      reasons.push("tidak ada burst baru; posisi boleh istirahat, jangan chase");
    }
  } else {
    if (dead) {
      verdict = "TUNGGU";
      reasons.push(`pool mati: volume 15m $${Math.round(vol15)}, range ${range15.toFixed(1)} bin`);
    } else if (strongTrend) {
      verdict = "TUNGGU";
      reasons.push(`trend satu arah ${(chg30 * 100).toFixed(1)}% dalam 30m - jangan entry 1 bin melawan trend`);
    } else if (!burst) {
      verdict = "TUNGGU";
      reasons.push(`belum ada burst: volume 15m $${Math.round(vol15)} < $${Math.round(vol15Threshold)}`);
    } else if (!moving) {
      verdict = "TUNGGU";
      reasons.push(`volume ada tapi harga flat: range 15m ${range15.toFixed(1)} bin < ${C.startRangeBins} bin`);
    } else {
      verdict = "START";
      reasons.push(`burst volume $${Math.round(vol15)}/15m + range ${range15.toFixed(1)} bin`);
    }
  }

  return {
    ok: true,
    verdict,
    reasons,
    metrics: {
      vol15,
      vol15Mult,
      baseline5: baseline,
      range15,
      chg15,
      chg30,
      trendEfficiency30,
      burst,
      moving,
      dead,
      strongTrend,
    },
  };
}

/**
 * Replay bar closes through the paper 1-bin state machine.
 *
 * @param bars normalized bars (close used as the active-bin sample)
 * @param binStep pool bin step (bps)
 * @param feePct LP fee rate fraction (already net of protocol share), e.g.
 *               0.018 for 2% gross at 90% LP share. Fees accrue only from
 *               volume traded through our bin times our share of it (see
 *               feeSeries below); there is no per-fill fee bonus anymore.
 * @param startSol starting virtual SOL (default 1)
 * @returns {{ endValueSol, pnlPct, fills, rebalances, feesSol, crossings, barsUsed }}
 */
function simulatePointPath(prices, binStep, feePct, startSol, barsUsed, feeSeries = null) {
  const stepLog = Math.log(1 + binStep / 10000);
  const basePrice = prices[0];
  const binOf = (price) => Math.floor(Math.log(price / basePrice) / stepLog);
  const priceOfBin = (binId) => basePrice * Math.pow(1 + binStep / 10000, binId);
  const active0 = binOf(prices[0]);
  const paper = createPaperPosition({ activeId: active0, sol: startSol });
  let crossings = 0;
  let lastActive = active0;
  let value = startSol;
  for (let i = 1; i < prices.length; i++) {
    const activeId = binOf(prices[i]);
    if (activeId !== lastActive) crossings++;
    const r = paperStep(paper, {
      activeId,
      prevActiveId: lastActive,
      priceOfBin,
      feePct,
      volumeThroughBinSol: feeSeries?.volumesSol?.[i] || 0,
      ourShare: feeSeries?.ourShare || 0,
    });
    value = r.value;
    lastActive = activeId;
  }
  return {
    endValueSol: value,
    pnlPct: startSol > 0 ? (value / startSol - 1) * 100 : 0,
    fills: paper.fills,
    rebalances: paper.rebalances,
    feesSol: (paper.feesSol || 0) + (paper.feesClaimedSol || 0),
    crossings,
    barsUsed,
  };
}

function simulatePingpongBacktest({ bars, binStep, feePct = 0, startSol = 1, volumesSol = null, ourShare = 0 }) {
  const pb = normalizeBars(bars).filter((b) => b.close > 0);
  if (pb.length < 2 || !(binStep > 0) || !(startSol > 0)) {
    return { endValueSol: startSol, pnlPct: 0, fills: 0, rebalances: 0, feesSol: 0, crossings: 0, barsUsed: pb.length };
  }
  const feeSeries = Array.isArray(volumesSol) ? { volumesSol, ourShare } : null;
  return simulatePointPath(pb.map((b) => b.close), binStep, feePct, startSol, pb.length, feeSeries);
}

/**
 * Shadow backtest that expands each 5m bar into an intrabar path
 * (open->high->low->close and open->low->high->close) and averages the two.
 * The true intrabar order is unknown, so this is a calibration metric
 * logged alongside the close-only backtest - NOT a gate by itself. It
 * captures fills the close-only replay misses (wick crossings).
 */
function simulatePingpongBacktestExpanded({ bars, binStep, feePct = 0, startSol = 1, volumesSol = null, ourShare = 0 }) {
  const pb = normalizeBars(bars).filter((b) => b.close > 0 && b.high > 0 && b.low > 0 && b.open > 0);
  if (pb.length < 2 || !(binStep > 0) || !(startSol > 0)) {
    return { hl: null, lh: null, avgPnlPct: 0, avgFills: 0 };
  }
  const expand = (mode) => {
    const pts = [];
    const vols = [];
    pb.forEach((b, idx) => {
      if (mode === "hl") pts.push(b.open, b.high, b.low, b.close);
      else pts.push(b.open, b.low, b.high, b.close);
      // Atribusikan volume satu bar ke titik close bar itu.
      vols.push(0, 0, 0, Array.isArray(volumesSol) ? volumesSol[idx] || 0 : 0);
    });
    const feeSeries = Array.isArray(volumesSol) ? { volumesSol: vols, ourShare } : null;
    return simulatePointPath(pts, binStep, feePct, startSol, pb.length, feeSeries);
  };
  const hl = expand("hl");
  const lh = expand("lh");
  return {
    hl,
    lh,
    avgPnlPct: (hl.pnlPct + lh.pnlPct) / 2,
    avgFills: (hl.fills + lh.fills) / 2,
  };
}

module.exports = {
  DEFAULT_REGIME_CFG,
  median,
  binsBetween,
  normalizeBars,
  normalizeVolumeBars,
  evaluateRegime,
  simulatePingpongBacktest,
  simulatePingpongBacktestExpanded,
};

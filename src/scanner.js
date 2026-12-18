/**
 * Candidate pool scanner for the auto supervisor.
 *
 * Three stages, cheapest first:
 *  A. Server-side discovery via Meteora Data API `GET /pools`
 *     (filter_by on tvl/volume/fee_tvl_ratio, sort by volume_5m).
 *  B. Client-side config filters from the same response (bin step, base fee,
 *     fee-per-bin ratio, quote = SOL, blacklist, holders, freeze authority,
 *     pool age). Zero extra requests.
 *  C. Deep check for a small shortlist only: 5m volume history + OHLCV from
 *     the same Data API, mint-authority check from the on-chain mint account,
 *     regime verdict (src/regime.js) and a 1-bin ping-pong
 *     backtest replay. Ranking uses the backtest outcome (LVR-net style),
 *     never headline fee APR alone.
 *
 * All thresholds come from cfg (see src/config.js AUTO_* defaults) so they
 * can be tuned in .env without touching code.
 */

const {
  evaluateRegime,
  simulatePingpongBacktest,
  simulatePingpongBacktestExpanded,
  normalizeBars,
  normalizeVolumeBars,
} = require("./regime");
const { BIN_ARRAY_RENT_SOL } = require("./pnl");
const { Connection, PublicKey } = require("@solana/web3.js");
const { unpackMint } = require("@solana/spl-token");
// Bin-array index math lives in src/binarray.js now (shared with the child
// bot's rebalance-time rent guard). Re-exported here for existing callers.
const { binArrayIndex } = require("./binarray");

const SOL_MINT = "So11111111111111111111111111111111111111112";
const WSOL_MINT = SOL_MINT;

function num(v, d = null) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function windowVal(obj, key) {
  if (!obj || typeof obj !== "object") return null;
  return num(obj[key] ?? obj[key.replace("m", "")]);
}

/**
 * Total trading fee in percent for a parsed pool.
 * Empirically (Data API rows), `dynamic_fee_pct` is the *variable* component
 * only: it is almost always smaller than `base_fee_pct` (e.g. TWO-SOL base 2,
 * dynamic 0.0075). So total = base + dynamic. If a row ever reports a dynamic
 * value above the base (i.e. it already is a total), use it as-is.
 */
function totalFeePct(parsed) {
  const base = parsed?.baseFeePct ?? 0;
  const dyn = parsed?.dynamicFeePct;
  if (dyn === null || dyn === undefined || !Number.isFinite(dyn)) return base;
  return dyn > base ? dyn : base + Math.max(0, dyn);
}

/** Effective LP fee fraction (after protocol share) for a pool row. */
function lpFeeShare(row) {
  const protocolPct = num(row?.pool_config?.protocol_fee_pct, 10);
  const share = 1 - protocolPct / 100;
  return share > 0 && share <= 1 ? share : 0.9;
}

/**
 * Normalize one Data API pool row into the shape the filters consume.
 * Defensive about missing fields: unknown values become null and the
 * fail-closed checks below reject nulls where a number is required.
 */
function parsePoolRow(row) {
  const cfgPool = row?.pool_config || {};
  const binStep = num(cfgPool.bin_step);
  const baseFeePct = num(cfgPool.base_fee_pct);
  const dynamicFeePct = num(row?.dynamic_fee_pct);
  const share = lpFeeShare(row);
  // fee fraction per bin-width fraction: (base% ) / (binStep bps in %)
  const feeBinRatio =
    baseFeePct !== null && binStep !== null && binStep > 0
      ? (baseFeePct / 100) * share / (binStep / 10000)
      : null;
  const tx = row?.token_x || {};
  const ty = row?.token_y || {};
  const nonSol =
    tx.address === SOL_MINT || tx.address === WSOL_MINT ? ty : tx.address === SOL_MINT || tx.address === WSOL_MINT ? tx : tx;
  const solToken = tx.address === SOL_MINT || tx.address === WSOL_MINT ? tx : ty;
  return {
    address: row?.address || null,
    name: row?.name || "",
    binStep,
    baseFeePct,
    dynamicFeePct,
    protocolFeePct: num(cfgPool.protocol_fee_pct, 10),
    lpShare: share,
    feeBinRatio,
    tvl: num(row?.tvl),
    volume30m: windowVal(row?.volume, "30m"),
    volume1h: windowVal(row?.volume, "1h"),
    volume24h: windowVal(row?.volume, "24h"),
    feeTvl30m: windowVal(row?.fee_tvl_ratio, "30m"),
    // Data API created_at is in milliseconds in production responses (some
    // fixtures use seconds) - support both by magnitude.
    createdAtMs: (() => {
      const c = num(row?.created_at);
      if (!c) return null;
      return c >= 1e11 ? c : c * 1000;
    })(),
    isBlacklisted: row?.is_blacklisted === true,
    quoteIsSol: tx.address === SOL_MINT || ty.address === SOL_MINT,
    nonSolMint: nonSol?.address || null,
    nonSolSymbol: nonSol?.symbol || "",
    holders: num(nonSol?.holders),
    freezeDisabled: nonSol?.freeze_authority_disabled === true ? true : nonSol?.freeze_authority_disabled === false ? false : null,
    // Mint authority status is NOT in the Data API row (unlike freeze).
    // Filled in during deepCheck from the on-chain mint account; null here
    // means "not checked yet" and deepCheck fails closed on it.
    mintAuthorityDisabled: null,
    marketCap: num(nonSol?.market_cap),
    solPriceUsd: num(solToken?.price),
    raw: row,
  };
}

/**
 * Stage B checks. Returns { pass, failures[] }.
 * Fail-closed: null/unknown required fields count as failures.
 */
function stageBPass(p, cfg, nowMs = Date.now()) {
  const failures = [];
  const ageMin = p.createdAtMs ? (nowMs - p.createdAtMs) / 60000 : null;
  if (!p.quoteIsSol) failures.push("quote bukan SOL");
  if (p.isBlacklisted) failures.push("pool blacklisted di Data API");
  if (p.tvl === null || p.tvl < cfg.minTvlUsd) failures.push(`TVL ${p.tvl} < ${cfg.minTvlUsd}`);
  if (p.volume30m === null || p.volume30m < cfg.minVol30Usd) failures.push(`volume30m ${p.volume30m} < ${cfg.minVol30Usd}`);
  if (p.feeTvl30m === null || p.feeTvl30m < cfg.minFeeTvl30Pct) failures.push(`fee/TVL 30m ${p.feeTvl30m} < ${cfg.minFeeTvl30Pct}%`);
  if (p.binStep === null || p.binStep < cfg.minBinStep || p.binStep > cfg.maxBinStep) {
    failures.push(`binStep ${p.binStep} di luar ${cfg.minBinStep}-${cfg.maxBinStep}`);
  }
  if (p.baseFeePct === null || p.baseFeePct < cfg.minBaseFeePct) failures.push(`baseFee ${p.baseFeePct}% < ${cfg.minBaseFeePct}%`);
  if (p.feeBinRatio === null || p.feeBinRatio < cfg.minFeeBinRatio) {
    failures.push(`fee/bin ratio ${p.feeBinRatio} < ${cfg.minFeeBinRatio}`);
  }
  if (p.holders === null || p.holders < cfg.minHolders) failures.push(`holders ${p.holders} < ${cfg.minHolders}`);
  if (p.freezeDisabled !== true) failures.push("freeze authority tidak terkonfirmasi mati (fail-closed)");
  if (ageMin === null || ageMin < cfg.minAgeMin) failures.push(`umur pool ${ageMin?.toFixed(1)}m < ${cfg.minAgeMin}m`);
  if (!p.address) failures.push("address kosong");
  return { pass: failures.length === 0, failures, ageMin };
}

async function listPoolRows(client, cfg) {
  const filterBy = [
    "is_blacklisted=false",
    `tvl>=${cfg.minTvlUsd}`,
    `volume_30m>=${cfg.minVol30Usd}`,
    `fee_tvl_ratio_30m>=${cfg.minFeeTvl30Pct}`,
  ].join(" && ");
  const attempts = [
    { sortBy: "volume_5m:desc", filterBy },
    { sortBy: "volume_30m:desc", filterBy },
    { sortBy: "volume_30m:desc", filterBy: "" },
  ];
  let lastErr = null;
  for (const a of attempts) {
    try {
      const res = await client.listPools({ page: 1, pageSize: 100, sortBy: a.sortBy, filterBy: a.filterBy });
      const rows = Array.isArray(res?.data) ? res.data : [];
      return rows;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("listPools failed");
}

/**
 * Invert bar prices when SOL is token X so the series is SOL-per-token,
 * matching the backtest/paper convention (side Y = SOL bid).
 * Regime ratios are orientation-invariant; the backtest is not.
 */
function orientBars(bars, invert) {
  const nb = normalizeBars(bars);
  if (!invert) return nb;
  return nb.map((b) => ({
    ...b,
    open: 1 / b.open,
    high: 1 / b.low,
    low: 1 / b.high,
    close: 1 / b.close,
  }));
}

/**
 * Entry-persistence tracker (pure): a candidate must pass the full gate on
 * `requireBars` *distinct* consecutive 5m bars before entry. Repeated scans
 * inside the same bar return the same streak (one piece of evidence, not
 * several). A gap (missed bar or a failing bar) resets the streak to 1 when
 * the candidate next passes.
 *
 * prev: { barTs, count } | null; lastBarTs: timestamp of last completed bar.
 */
function nextStartStreak(prev, lastBarTs, barSec = 300) {
  if (!prev || !Number.isFinite(lastBarTs)) return { barTs: lastBarTs ?? null, count: 1 };
  if (lastBarTs === prev.barTs) return prev;
  if (lastBarTs === prev.barTs + barSec) return { barTs: lastBarTs, count: prev.count + 1 };
  return { barTs: lastBarTs, count: 1 };
}

// --- Mint authority check (deep check only, fail-closed) -------------------
// The Data API does not report mint authority, so for shortlisted pools we
// read the mint account once from RPC and decode it locally. Caching:
// renounced (disabled) is permanent - a null authority can never mint again;
// still-active gets a short TTL because it may be renounced later; failures
// (RPC errors, unknown) are never cached. Cache is in-memory per process.
const mintAuthorityCache = new Map(); // mint -> { disabled, expiresAt }
const mintConnections = new Map(); // rpcUrl -> Connection
const MINT_ACTIVE_CACHE_MS_DEFAULT = 30 * 60_000;

function clearMintAuthorityCache() {
  mintAuthorityCache.clear();
}

function connectionFor(rpcUrl) {
  let conn = mintConnections.get(rpcUrl);
  if (!conn) {
    conn = new Connection(rpcUrl, "confirmed");
    mintConnections.set(rpcUrl, conn);
  }
  return conn;
}

async function fetchMintAuthorityDisabledFromChain(mintAddress, rpcUrl) {
  if (!mintAddress) return null;
  const url = rpcUrl || process.env.RPC_URL || "https://solana-rpc.publicnode.com";
  let key;
  try {
    key = new PublicKey(mintAddress);
  } catch {
    return null;
  }
  const conn = connectionFor(url);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const info = await conn.getAccountInfo(key, "confirmed");
      if (!info) return null;
      const mint = unpackMint(key, info, info.owner);
      return mint.mintAuthority === null;
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

async function resolveMintAuthorityDisabled(
  mintAddress,
  { rpcUrl, fetcher, activeCacheMs, nowMs = Date.now() } = {}
) {
  if (!mintAddress) return null;
  const hit = mintAuthorityCache.get(mintAddress);
  if (hit && nowMs < hit.expiresAt) return hit.disabled;
  let disabled = null;
  try {
    const raw = await (fetcher || fetchMintAuthorityDisabledFromChain)(mintAddress, rpcUrl);
    if (raw === true) disabled = true;
    else if (raw === false) disabled = false;
  } catch {
    disabled = null; // failures are not cached
  }
  if (disabled === true) {
    mintAuthorityCache.set(mintAddress, { disabled: true, expiresAt: Number.POSITIVE_INFINITY });
  } else if (disabled === false) {
    const ttl = Number.isFinite(activeCacheMs) && activeCacheMs > 0 ? activeCacheMs : MINT_ACTIVE_CACHE_MS_DEFAULT;
    mintAuthorityCache.set(mintAddress, { disabled: false, expiresAt: nowMs + ttl });
  }
  return disabled;
}

/**
 * Stage C deep check for one parsed pool. Fetches 6h of 5m volume+OHLCV.
 * `invertPrices` should be true when the SOL mint is token_x.
 */
async function deepCheck(client, parsed, cfg, { nowSec, rpcUrl, fetchMintAuthority } = {}) {
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const start = now - 6 * 3600;
  // Start the mint-authority lookup in parallel with the Data API fetches;
  // it is cached per mint and only ever runs for shortlisted pools.
  const mintPromise = resolveMintAuthorityDisabled(parsed.nonSolMint, {
    rpcUrl: rpcUrl || cfg.rpcUrl,
    fetcher: fetchMintAuthority,
    activeCacheMs: cfg.mintActiveCacheMs,
  });
  const [volRes, ohlcvRes] = await Promise.all([
    client.poolVolumeHistory(parsed.address, { timeframe: "5m", startTime: start, endTime: now }),
    client.poolOhlcv(parsed.address, { timeframe: "5m", startTime: start, endTime: now }),
  ]);
  const invert = parsed.raw?.token_x?.address === SOL_MINT;
  const volBars = normalizeVolumeBars(volRes?.data || []);
  const priceBars = orientBars(ohlcvRes?.data || [], invert);
  const regime = evaluateRegime({ volBars, priceBars, binStep: parsed.binStep, cfg: cfg.regime || {}, nowSec: now });
  // dynamic_fee_pct is the variable component (0 when decayed/idle) - total
  // fee is base + variable; see totalFeePct.
  const feeFrac = (totalFeePct(parsed) / 100) * parsed.lpShare;
  // Backtests are price-only for fees: per-bin traded volume and our share
  // of bin liquidity are not available here, so no fee is credited (the
  // feePct argument is retained for API compatibility / future volume input).
  // Backtests run on completed bars only: the in-progress bar's close moves
  // every scan, which would make scores/backtests jitter within a bar and
  // defeat persistence/dedup logic.
  const completed = priceBars.filter((b) => b.timestamp + 300 <= now);
  const backtest = simulatePingpongBacktest({ bars: completed, binStep: parsed.binStep, feePct: Math.max(0, feeFrac), startSol: 1 });
  const expanded = simulatePingpongBacktestExpanded({ bars: completed, binStep: parsed.binStep, feePct: Math.max(0, feeFrac), startSol: 1 });
  const barsPerHour = 12;
  const crossingsPerHour = backtest.barsUsed > 1 ? backtest.crossings / (backtest.barsUsed / barsPerHour) : 0;
  const lastBarTs = completed.length ? completed[completed.length - 1].timestamp : null;
  const failures = [];
  if (!regime.ok) failures.push(...regime.reasons);
  else if (regime.verdict !== "START") failures.push(`regime ${regime.verdict}: ${regime.reasons.join("; ")}`);
  // Backtest PnL is a hard gate only when cfg.backtestAsGate is true (live).
  // In paper-learning mode it is ranking/shadow information only: paper data
  // showed close-only backtest positives still lost money live-style, so it
  // must not be the entry evidence by itself.
  if (cfg.backtestAsGate !== false && backtest.pnlPct <= cfg.minBacktestPnlPct) {
    failures.push(`backtest PnL ${(backtest.pnlPct).toFixed(2)}% <= ${cfg.minBacktestPnlPct}%`);
  }
  if (backtest.fills < cfg.minBacktestFills) failures.push(`backtest fills ${backtest.fills} < ${cfg.minBacktestFills}`);
  if (regime.ok && regime.metrics.trendEfficiency30 > cfg.maxTrendEfficiency) {
    failures.push(`trend efficiency ${regime.metrics.trendEfficiency30.toFixed(2)} > ${cfg.maxTrendEfficiency}`);
  }
  // Sharp-drop entry gate (paper data 2026-12-16): a pool whose price just
  // collapsed in the last 15 minutes is toxic for a 1-bin position. The four
  // sessions with chg15 <= -8% lost -21.96% in total while the other 15
  // sessions made +57.82%. The filter is ONE-SIDED on purpose: a sharp RISE
  // was profitable in the sample (+52.5% total), so rising pools are kept.
  const maxDropPct = Number(cfg.maxEntryDropPct ?? 0);
  if (regime.ok && maxDropPct > 0 && Number.isFinite(regime.metrics.chg15)) {
    const dropPct = regime.metrics.chg15 * 100;
    if (dropPct <= -maxDropPct) {
      failures.push(`drop 15m ${dropPct.toFixed(1)}% <= batas -${maxDropPct}% (harga baru crash)`);
    }
  }
  // Mint authority gate: the token creator must no longer be able to print
  // new supply. Unknown status (RPC failure) fails closed, like freeze.
  const mintAuthorityDisabled = await mintPromise;
  parsed.mintAuthorityDisabled = mintAuthorityDisabled;
  if (mintAuthorityDisabled !== true) {
    failures.push(
      mintAuthorityDisabled === false
        ? "mint authority masih aktif"
        : "mint authority tidak terkonfirmasi mati (fail-closed)"
    );
  }
  // Heuristic ranking score: blend of close-only PnL and the capped expanded
  // shadow PnL, plus activity, minus one-way trendiness. Documented as a
  // heuristic, not a model.
  const eff = regime.ok ? regime.metrics.trendEfficiency30 : 1;
  const expandedComponent = Number.isFinite(expanded.avgPnlPct) ? Math.min(expanded.avgPnlPct, 20) : backtest.pnlPct;
  const blendedPnl = 0.5 * backtest.pnlPct + 0.5 * expandedComponent;
  const score = blendedPnl * 10 + Math.min(crossingsPerHour, 20) - eff * 20;
  return {
    pool: parsed,
    regime,
    backtest,
    backtestExpanded: expanded,
    lastBarTs,
    crossingsPerHour,
    mintAuthorityDisabled,
    feePctUsed: feeFrac,
    score,
    pass: failures.length === 0,
    failures,
  };
}

/**
 * Full scan: stage A+B over the discovery list, stage C over the
 * `deepCheckLimit` most promising stage-B survivors (by volume30m).
 */
async function scanCandidates(client, cfg, { deepCheckLimit } = {}) {
  const limit = deepCheckLimit ?? cfg.deepCheckLimit ?? 5;
  const rows = await listPoolRows(client, cfg);
  const parsed = rows.map(parsePoolRow).filter((p) => p && p.address);
  const stageB = [];
  const rejected = [];
  for (const p of parsed) {
    const r = stageBPass(p, cfg);
    if (r.pass) stageB.push(p);
    else rejected.push({ address: p.address, name: p.name, failures: r.failures });
  }
  stageB.sort((a, b) => (b.volume30m || 0) - (a.volume30m || 0));
  const shortlist = stageB.slice(0, limit);
  const deep = [];
  for (const p of shortlist) {
    try {
      deep.push(await deepCheck(client, p, cfg));
    } catch (e) {
      deep.push({ pool: p, pass: false, failures: [`deep-check gagal: ${String(e.message || e).slice(0, 160)}`], score: -Infinity });
    }
  }
  deep.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  return {
    totalListed: rows.length,
    stageBCount: stageB.length,
    rejected,
    candidates: deep.filter((d) => d.pass),
    evaluated: deep,
  };
}

/** Bin-array index (70 bins per array) containing a bin id. */

/**
 * Non-refundable entry gate (pure). Opening a 1-bin position rests at
 * active-1 (bid) and flips to active+1 (ask); if either bin's array does not
 * exist yet, creating it charges the non-refundable array rent. Policy
 * (user decision 2026-12-15): if any required array is missing, skip the
 * pool entirely even though it passed every other filter.
 *
 * @param activeId current active bin
 * @param existsByIndex Map/object arrayIndex -> boolean existence
 * @returns {{ ok, missingIndexes, estimatedNonRefundableSol, checkedIndexes }}
 */
function evaluateNonRefundableGate({ activeId, existsByIndex }) {
  const needed = [...new Set([binArrayIndex(activeId - 1), binArrayIndex(activeId + 1)])];
  const get = (idx) =>
    existsByIndex instanceof Map ? existsByIndex.get(idx) : existsByIndex?.[idx];
  const missingIndexes = needed.filter((idx) => get(idx) !== true);
  return {
    ok: missingIndexes.length === 0,
    missingIndexes,
    checkedIndexes: needed,
    estimatedNonRefundableSol: missingIndexes.length * BIN_ARRAY_RENT_SOL,
  };
}

module.exports = {
  SOL_MINT,
  parsePoolRow,
  stageBPass,
  lpFeeShare,
  totalFeePct,
  binArrayIndex,
  evaluateNonRefundableGate,
  listPoolRows,
  orientBars,
  deepCheck,
  resolveMintAuthorityDisabled,
  clearMintAuthorityCache,
  scanCandidates,
  nextStartStreak,
};

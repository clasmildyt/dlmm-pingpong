/**
 * Fast intra-session stop for the bot child.
 *
 * Why this exists (paper data, 2026-12-16): the supervisor only re-evaluates
 * the regime every AUTO_REGIME_CHECK_SEC (300s by default), so a violent move
 * inside one check window can blow through every stop threshold before any
 * rule gets a chance to act:
 *
 *   - session 91iHWa 23:57 WIB: NAV 1.0469 -> 0.9572 within one 5-minute
 *     check (drawdown 8.97% while the limit is 5%).
 *   - session WAVE 20:00 WIB: NAV 1.0364 -> 0.8453 within one check
 *     (-15.47% final, past the 10% max-loss limit).
 *
 * The bot child already watches the active bin every WATCH_MS (400ms live,
 * 2s for paper children), so the price is available at high frequency without
 * any extra RPC cost: the LbPair account read the watcher performs is enough.
 *
 * Rule (token-side only):
 *   While the position holds the TOKEN (side X), its SOL value falls when the
 *   price falls. If the price drops by >= movePct within windowSec, the child
 *   stops immediately instead of waiting for the next supervisor check.
 *
 *   The measurement window starts at the later of (a) the moment the position
 *   started holding the token and (b) now - windowSec. That matters: the bot
 *   BUYS the token during a downward move (that is the whole strategy), so a
 *   pre-fill crash must not trigger the stop - only a fall that continues
 *   AFTER the fill, or a fresh collapse later in the session.
 *
 *   While the position holds SOL (side Y) its SOL value is flat, so price
 *   moves cannot hurt NAV; the slow rules (drawdown/no-profit/regime) cover
 *   that state. No fast stop there.
 *
 * Exit code: the child exits with FAST_STOP_EXIT_CODE so the supervisor can
 * tell "fast stop" apart from a crash. In LIVE the supervisor then runs the
 * audited exit path (remove 100% + claim fee + close position).
 */

// The exit code lives in src/exitcodes.js (shared with the rent-refuse code).
const { FAST_STOP_EXIT_CODE } = require("./exitcodes");

/** Rolling price buffer for the fast-stop window. */
function createPriceBuffer({ maxAgeMs = 15 * 60_000, maxSamples = 4000 } = {}) {
  return { samples: [], maxAgeMs, maxSamples };
}

/**
 * Append a price sample. Samples must be pushed in chronological order.
 * Duplicate prices are collapsed (the timestamp is refreshed) so a resting
 * price does not fill the buffer with identical points.
 */
function pushPrice(buffer, tMs, price) {
  if (!buffer || !Number.isFinite(tMs) || !Number.isFinite(price) || price <= 0) return buffer;
  const last = buffer.samples[buffer.samples.length - 1];
  if (last && Math.abs(last.price - price) <= 1e-18) {
    last.t = tMs;
    return buffer;
  }
  buffer.samples.push({ t: tMs, price });
  if (buffer.samples.length > buffer.maxSamples) {
    // Drop the oldest half in one slice instead of shifting every push.
    buffer.samples = buffer.samples.slice(Math.floor(buffer.samples.length / 2));
  }
  const cutoff = tMs - buffer.maxAgeMs;
  while (buffer.samples.length > 1 && buffer.samples[0].t < cutoff) buffer.samples.shift();
  return buffer;
}

/**
 * Evaluate the fast stop. Pure function - no clocks, no I/O.
 *
 * @param samples    price samples [{t, price}] in chronological order
 * @param side       "X" (holding token) | "Y" (holding SOL) | null
 * @param nowMs      current time
 * @param windowSec  look-back window (default 180s)
 * @param movePct    adverse move threshold in percent (default 3%)
 * @param tokenEntryAtMs when the position started holding the token (null/undefined = unknown)
 * @param tokenEntryPrice price at which the token was filled (used as the
 *        reference right after a fill, instead of the nearest buffered sample)
 * @returns {{ stop: boolean, reasons: string[], movePct: number|null, reference: object|null, current: object|null }}
 */
function evaluateFastStop({
  samples,
  side,
  nowMs,
  windowSec = 180,
  movePct = 3,
  tokenEntryAtMs = null,
  tokenEntryPrice = null,
} = {}) {
  const empty = { stop: false, reasons: [], movePct: null, reference: null, current: null };
  if (side !== "X") return empty;
  if (!Array.isArray(samples) || samples.length < 2) return empty;
  if (!Number.isFinite(nowMs)) return empty;

  const current = samples[samples.length - 1];
  if (!current || !Number.isFinite(current.price) || current.price <= 0) return empty;

  const windowMs = Math.max(1000, Number(windowSec || 0) * 1000);
  const boundary = Math.max(
    Number.isFinite(tokenEntryAtMs) ? tokenEntryAtMs : 0,
    nowMs - windowMs
  );

  // Reference prices inside the window. The move that matters is the worst
  // drop from any price seen inside the window to the current price - that is
  // exactly "the price fell >= movePct within windowSec". The fill price is
  // added explicitly (right after a fill it is the only correct reference;
  // the buffer holds active-bin prices, not the fill price).
  const refs = [];
  if (
    Number.isFinite(tokenEntryPrice) &&
    tokenEntryPrice > 0 &&
    Number.isFinite(tokenEntryAtMs) &&
    tokenEntryAtMs >= boundary
  ) {
    refs.push({ t: tokenEntryAtMs, price: tokenEntryPrice, source: "fill" });
  }
  for (const s of samples) {
    if (s.t >= boundary) refs.push({ t: s.t, price: s.price, source: "sample" });
  }
  if (!refs.length) return empty;

  let worst = null;
  for (const ref of refs) {
    if (!Number.isFinite(ref.price) || ref.price <= 0) continue;
    const move = (current.price / ref.price - 1) * 100;
    if (!worst || move < worst.move) worst = { ref, move };
  }
  if (!worst) return empty;

  const reference = worst.ref;
  const move = worst.move;
  const threshold = Number(movePct);
  if (!Number.isFinite(threshold) || threshold <= 0) return { ...empty, movePct: move, reference, current };

  if (move <= -threshold) {
    const secs = Math.max(0, Math.round((current.t - reference.t) / 1000));
    return {
      stop: true,
      reasons: [
        `harga turun ${Math.abs(move).toFixed(1)}% dalam ${secs}s (batas ${threshold}% / ${windowSec}s) ` +
          `sambil memegang token - keluar sekarang, jangan tunggu cek supervisor`,
      ],
      movePct: move,
      reference,
      current,
    };
  }
  return { stop: false, reasons: [], movePct: move, reference, current };
}

module.exports = {
  FAST_STOP_EXIT_CODE,
  createPriceBuffer,
  pushPrice,
  evaluateFastStop,
};

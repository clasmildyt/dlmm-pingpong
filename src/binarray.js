/**
 * Bin-array helpers: knowing whether a move would have to CREATE a new
 * 70-bin array before we send anything.
 *
 * Why this matters (verified on-chain, 2026-12-17):
 *   - Every DLMM bin array is an account holding exactly 26_429_800 lamports
 *     (0.0264298 SOL) of rent. Creating one is a `initialize_bin_array`
 *     instruction, which the SDK adds automatically to a rebalance
 *     (`initBinArrayInstructions`) when the target bin sits in an array that
 *     does not exist yet.
 *   - That rent is NOT recoverable by a normal LP: `close_bin_array` exists
 *     in the program but the access-control check rejects a non-admin signer
 *     (Anchor error 6015 "Invalid admin", lb_access_control.rs). Only the
 *     pool admin can close a bin array, so for us the rent is permanent.
 *
 * Therefore the only way to keep the cost at zero is prevention: never let a
 * rebalance cross into an array that does not exist. This module provides the
 * read-only check for that (plus a cache, because the check happens on the
 * rebalance path and must stay cheap).
 *
 * The check is deliberately cache-first: an array that exists stays valid, an
 * array that is missing may be created by anyone at any moment, so "missing"
 * results expire much faster than "present" ones.
 */

const DLMM = require("@meteora-ag/dlmm");
const { PublicKey } = require("@solana/web3.js");
const BN = require("bn.js");

/** MAX_BIN_PER_ARRAY in the DLMM program (IDL constant, verified = 70). */
const BIN_PER_ARRAY = 70;

/** Measured on-chain: one bin array account = 26_429_800 lamports. */
const BIN_ARRAY_RENT_SOL = 0.0264298;

/**
 * Index of the 70-bin array that contains a bin id.
 * Matches the program's own binIdToBinArrayIndex (floor division).
 */
function binArrayIndex(binId) {
  return Math.floor(Number(binId) / BIN_PER_ARRAY);
}

/** PDA of the bin array account for a given array index. */
function deriveArrayPubkey(poolPubkey, index, programId) {
  const [pubkey] = DLMM.deriveBinArray(poolPubkey, new BN(index), programId);
  return pubkey;
}

/** Unique array indexes needed to hold the given bins. */
function arraysNeededForBins(bins) {
  const set = new Set();
  for (const b of bins || []) {
    if (b === null || b === undefined || !Number.isFinite(Number(b))) continue;
    set.add(binArrayIndex(Number(b)));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Cache for bin-array existence.
 *
 * TTL rules:
 *   - "exists"  : long (default 10 min). An existing array stays valid.
 *   - "missing" : short (default 60 s). Anyone can create it at any time, so
 *                 a negative answer must not be trusted for long.
 */
class ArrayExistenceCache {
  constructor({ presentTtlMs = 10 * 60_000, missingTtlMs = 60_000 } = {}) {
    this.presentTtlMs = presentTtlMs;
    this.missingTtlMs = missingTtlMs;
    this.entries = new Map(); // "pool:index" -> { exists, at }
  }

  key(poolPubkey, index) {
    return `${poolPubkey.toBaseString ? poolPubkey.toBaseString() : poolPubkey}:${index}`;
  }

  get(poolPubkey, index, nowMs = Date.now()) {
    const hit = this.entries.get(this.key(poolPubkey, index));
    if (!hit) return null;
    const ttl = hit.exists ? this.presentTtlMs : this.missingTtlMs;
    if (nowMs - hit.at > ttl) {
      this.entries.delete(this.key(poolPubkey, index));
      return null;
    }
    return hit;
  }

  set(poolPubkey, index, exists, nowMs = Date.now()) {
    this.entries.set(this.key(poolPubkey, index), { exists, at: nowMs });
    return exists;
  }

  invalidate(poolPubkey, index) {
    this.entries.delete(this.key(poolPubkey, index));
  }

  /** Read-only existence check (cached). */
  async exists(conn, poolPubkey, programId, index) {
    const cached = this.get(poolPubkey, index);
    if (cached) return cached.exists;
    let exists = false;
    try {
      const pubkey = deriveArrayPubkey(poolPubkey, index, programId);
      const info = await conn.getAccountInfo(pubkey);
      exists = Boolean(info);
    } catch {
      // Fail-safe: if the read fails we must NOT assume the array exists,
      // otherwise we could pay the rent unknowingly.
      exists = false;
    }
    return this.set(poolPubkey, index, exists);
  }
}

/**
 * Which of the given bins would need a bin array that does not exist yet?
 *
 * @returns {{ indexes: number[], missing: number[], needsNew: boolean,
 *             estimatedSol: number }}
 */
async function missingArrayIndexes({ conn, poolPubkey, programId, bins, cache }) {
  const indexes = arraysNeededForBins(bins);
  const missing = [];
  for (const index of indexes) {
    const exists = await cache.exists(conn, poolPubkey, programId, index);
    if (!exists) missing.push(index);
  }
  return {
    indexes,
    missing,
    needsNew: missing.length > 0,
    estimatedSol: missing.length * BIN_ARRAY_RENT_SOL,
  };
}

module.exports = {
  BIN_PER_ARRAY,
  BIN_ARRAY_RENT_SOL,
  binArrayIndex,
  deriveArrayPubkey,
  arraysNeededForBins,
  ArrayExistenceCache,
  missingArrayIndexes,
  PublicKey,
};

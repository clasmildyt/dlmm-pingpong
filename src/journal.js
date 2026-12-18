const fs = require("fs");
const path = require("path");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Current timestamp in Asia/Jakarta (WIB, UTC+7) as an ISO-like string with
 * explicit offset, e.g. 2026-12-16T13:20:15.123+07:00. Journal entries
 * written before this format change use UTC `Z` timestamps; do not compare
 * the two lexically across the transition.
 */
function wibTimestamp(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jakarta",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      fractionalSecondDigits: 3,
    })
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}+07:00`;
}

/** Append one JSONL event. Never throws on serialization of plain data. */
function appendEvent(file, event) {
  ensureDir(path.dirname(path.resolve(file)));
  const line = JSON.stringify({ ts: wibTimestamp(), ...event });
  fs.appendFileSync(file, line + "\n");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(path.resolve(file)));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Blacklist: { [poolAddress]: { untilMs, reason } } persisted as JSON. */
function loadBlacklist(file) {
  const v = readJson(file, {});
  return v && typeof v === "object" ? v : {};
}

function isBlacklisted(map, pool, nowMs = Date.now()) {
  const e = map[pool];
  if (!e) return false;
  // A malformed entry without a deadline must not block a pool forever.
  if (!e.untilMs) return false;
  return e.untilMs > nowMs;
}

function blacklistPool(map, file, pool, { cooldownMs, reason }) {
  map[pool] = { untilMs: Date.now() + cooldownMs, reason: String(reason || "") };
  // Prune expired entries on write to keep the file small.
  const now = Date.now();
  for (const k of Object.keys(map)) {
    if ((!map[k].untilMs || map[k].untilMs <= now) && k !== pool) delete map[k];
  }
  writeJsonAtomic(file, map);
  return map;
}

module.exports = {
  appendEvent,
  wibTimestamp,
  readJson,
  writeJsonAtomic,
  loadBlacklist,
  isBlacklisted,
  blacklistPool,
};

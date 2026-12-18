const fs = require("fs");
const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");

/**
 * Load a Solana keypair from:
 *  - a path to a JSON keypair file (solana-keygen format)
 *  - a JSON array of 64 bytes
 *  - a base58 encoded 64-byte secret key
 */
function loadKeypair(raw) {
  if (!raw) return null;

  let secret;
  if (fs.existsSync(raw)) {
    const txt = fs.readFileSync(raw, "utf8").trim();
    secret = txt.startsWith("[")
      ? Uint8Array.from(JSON.parse(txt))
      : bs58.decode(txt);
  } else if (raw.trim().startsWith("[")) {
    secret = Uint8Array.from(JSON.parse(raw.trim()));
  } else {
    secret = bs58.decode(raw.trim());
  }

  if (secret.length !== 64) {
    throw new Error(`Invalid secret key length ${secret.length}, expected 64`);
  }
  return Keypair.fromSecretKey(secret);
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function saveState(file, state) {
  // Atomic replace (tmp + rename): a crash mid-write must never leave a
  // truncated state file - loadState would silently drop the position and
  // the bot could open a duplicate or the supervisor lose its address.
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { loadKeypair, loadState, saveState };

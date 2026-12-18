/**
 * Interactive pool selection for `npm start`.
 *
 * The pool can be chosen at startup instead of editing .env every time the
 * bot moves pools: the operator is prompted with the .env pool as default
 * (Enter keeps it), or an explicit `--pool=<address>` can be passed. The
 * choice is session-only - .env is never rewritten (it also holds secrets).
 *
 * The prompt only runs on an interactive terminal for a long-running start:
 * `--once`, piped stdin, an explicit --pool argument, or POOL_PROMPT=0 all
 * skip it so automation never hangs waiting for input.
 */
const { createInterface } = require("node:readline/promises");
const { PublicKey } = require("@solana/web3.js");

function parsePoolArg(argv = process.argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--pool=")) {
      const value = arg.slice("--pool=".length).trim();
      return value || null;
    }
    if (arg === "--pool") {
      const next = argv[i + 1];
      return next && !next.startsWith("--") ? next : null;
    }
  }
  return null;
}

function resolvePoolChoice(input, currentPool) {
  let current = currentPool;
  try {
    current = new PublicKey(currentPool).toBase58();
  } catch {
    // Keep the raw value; an empty/invalid input then means "keep current".
  }
  const raw = String(input ?? "").trim();
  if (!raw) return { valid: true, pool: current, changed: false };
  try {
    const pool = new PublicKey(raw).toBase58();
    return { valid: true, pool, changed: pool !== current };
  } catch {
    return { valid: false, pool: current, changed: false };
  }
}

function shouldPrompt({ isTTY, once, poolArg, promptEnabled }) {
  return Boolean(isTTY && !once && !poolArg && promptEnabled);
}

function cancelledError(code = "POOL_PROMPT_CANCELLED") {
  const err = new Error("prompt dibatalkan");
  err.code = code;
  return err;
}

/**
 * Parse an a/m start-mode answer (empty = manual, the historic `npm start`
 * behaviour). Pure, unit-tested.
 *   auto/a   = supervisor (src/auto.js) - picks pool candidates itself
 *   manual/m = single bot (src/bot.js) - operator supplies the pool address,
 *              candidate selection is skipped, the bot handles the rest
 */
function resolveBotMode(input) {
  const raw = String(input ?? "").trim().toLowerCase();
  if (raw === "") return { valid: true, mode: "manual", source: "default" };
  if (raw === "a" || raw === "auto") return { valid: true, mode: "auto", source: "input" };
  if (raw === "m" || raw === "manual") return { valid: true, mode: "manual", source: "input" };
  return { valid: false, mode: "manual", source: "input" };
}

function shouldPromptForBotMode({ isTTY, once, envMode }) {
  return Boolean(isTTY && !once && !envMode);
}

/**
 * Interactive a/m start-mode choice for the unified launcher (src/start.js).
 * Skipped (manual - the historic single-bot behaviour) for non-TTY stdin,
 * --once, or when BOT_MODE is preset in the environment. The supervisor and
 * the single bot never call this themselves, so automation can never block
 * on the prompt.
 */
async function promptForBotMode({
  once = false,
  envMode = "",
  input = process.stdin,
  output = process.stdout,
  log = () => {},
} = {}) {
  if (envMode) {
    const fromEnv = resolveBotMode(envMode);
    if (!fromEnv.valid) throw new Error(`BOT_MODE tidak valid: "${envMode}" (pakai auto|manual)`);
    return { ...fromEnv, source: "env" };
  }
  if (!shouldPromptForBotMode({ isTTY: Boolean(input && input.isTTY), once, envMode })) {
    return { mode: "manual", source: "default" };
  }
  const rl = createInterface({ input, output });
  let cancelled = false;
  const onSigint = () => {
    cancelled = true;
    try {
      rl.close();
    } catch {
      // already closed
    }
  };
  process.once("SIGINT", onSigint);
  try {
    for (;;) {
      let answer;
      try {
        answer = await rl.question(
          "Mode start: [a]uto (supervisor pilih kandidat pool otomatis) / [m]anual (masukkan alamat pool sendiri, sisanya bot yang kerjakan) [m]: "
        );
      } catch {
        throw cancelledError("BOT_MODE_CANCELLED");
      }
      if (cancelled) throw cancelledError("BOT_MODE_CANCELLED");
      const resolved = resolveBotMode(answer);
      if (resolved.valid) return resolved;
      output.write("Pilihan tidak dikenal, ketik a atau m (Enter = manual).\n");
      log("mode prompt: input tidak valid, meminta ulang");
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    try {
      rl.close();
    } catch {
      // already closed
    }
  }
}

async function promptForSessionPool({
  currentPool,
  poolArg = null,
  once = false,
  promptEnabled = true,
  input = process.stdin,
  output = process.stdout,
  log = () => {},
} = {}) {
  if (poolArg) {
    const resolved = resolvePoolChoice(poolArg, currentPool);
    if (!resolved.valid) {
      throw new Error(`--pool tidak valid: ${String(poolArg).trim().slice(0, 80)}`);
    }
    return { ...resolved, source: "--pool" };
  }

  if (!shouldPrompt({ isTTY: Boolean(input && input.isTTY), once, poolArg, promptEnabled })) {
    return { ...resolvePoolChoice("", currentPool), source: "env" };
  }

  const rl = createInterface({ input, output });
  let cancelled = false;
  const onSigint = () => {
    cancelled = true;
    try {
      rl.close();
    } catch {
      // already closed
    }
  };
  process.once("SIGINT", onSigint);
  try {
    for (;;) {
      let answer;
      try {
        answer = await rl.question(
          `Pool [${currentPool}] (Enter = pakai ini, ketik alamat pool lain, Ctrl-C = batal): `
        );
      } catch {
        // Readline closed (Ctrl-C handler above, or EOF such as Ctrl-D).
        throw cancelledError();
      }
      if (cancelled) throw cancelledError();
      const resolved = resolvePoolChoice(answer, currentPool);
      if (resolved.valid) {
        return { ...resolved, source: resolved.changed ? "prompt" : "env" };
      }
      output.write("Alamat pool tidak valid, coba lagi (Ctrl-C = batal).\n");
      log("pool prompt: alamat tidak valid, meminta ulang");
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    try {
      rl.close();
    } catch {
      // already closed
    }
  }
}

module.exports = {
  parsePoolArg,
  resolvePoolChoice,
  shouldPrompt,
  promptForSessionPool,
  resolveBotMode,
  shouldPromptForBotMode,
  promptForBotMode,
};

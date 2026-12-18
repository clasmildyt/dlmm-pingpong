/**
 * Unified start launcher (`npm start`): asks [a]uto/[m]anual once, then runs
 * the chosen program with inherited stdio and mirrors its exit code.
 *
 *   auto   = supervisor (src/auto.js) - the bot picks pool candidates itself
 *            (scan -> gates -> one bot child per passing pool).
 *   manual = single bot (src/bot.js) - candidate selection is skipped
 *            entirely: the operator supplies the pool address (the bot's
 *            pool prompt, with POOL from .env as the default) and the bot
 *            handles the rest (create/monitor position, rebalance, stops).
 *
 * Preset without a prompt via BOT_MODE=auto|manual in .env. Non-terminal
 * stdin and --once default to manual (the historic `npm start` behaviour),
 * so automation and the supervisor-spawned children are never affected:
 * neither runner invokes this launcher itself.
 *
 * Extra CLI args are forwarded to the chosen runner (--pool=..., --once).
 */
const { spawn } = require("child_process");
const path = require("path");

const cfg = require("./config");
const { promptForBotMode } = require("./pool");

const ROOT = path.resolve(__dirname, "..");

function scriptForMode(mode) {
  return mode === "auto" ? "src/auto.js" : "src/bot.js";
}

async function main() {
  const resolved = await promptForBotMode({
    once: process.argv.includes("--once"),
    envMode: cfg.botMode,
  });
  const script = scriptForMode(resolved.mode);
  console.log(
    `start mode: ${resolved.mode} -> ${script}` +
      (resolved.source === "env" ? " (dari BOT_MODE)" : resolved.source === "input" ? " (dari prompt)" : "")
  );
  const child = spawn(process.execPath, [script, ...process.argv.slice(2)], {
    cwd: ROOT,
    stdio: "inherit",
    // The single bot learns from BOT_MODE that this is a manual one-shot
    // session (close-then-exit semantics); the supervisor path ignores it.
    env: { ...process.env, BOT_MODE: resolved.mode },
  });
  // Terminal Ctrl-C is delivered to the whole foreground process group, so
  // the child receives SIGINT directly and handles its own graceful stop.
  // The launcher only forwards a targeted SIGTERM, then mirrors the exit.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {
    try {
      child.kill("SIGTERM");
    } catch {}
  });
  child.on("error", (e) => {
    console.error(`start: gagal menjalankan ${script}: ${e.message || e}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (code !== null && code !== undefined) process.exit(code);
    process.exit(signal === "SIGINT" ? 130 : 1);
  });
}

if (require.main === module) {
  main().catch((e) => {
    if (e && e.code === "BOT_MODE_CANCELLED") {
      console.log("prompt mode dibatalkan, keluar");
      process.exit(130);
    }
    console.error(e.message || e);
    process.exit(1);
  });
}

module.exports = { scriptForMode };

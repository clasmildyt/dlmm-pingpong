const assert = require("assert");
const {
  parsePoolArg,
  resolvePoolChoice,
  shouldPrompt,
  resolveBotMode,
  shouldPromptForBotMode,
  promptForBotMode,
} = require("../src/pool");

const CUR = "FQVTmjvKs4DX6MKSUvtFdAc5dqhaycFEp71NFJjchSFu";
const OTHER = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";

// Empty input keeps the current pool.
assert.deepStrictEqual(resolvePoolChoice("", CUR), { valid: true, pool: CUR, changed: false });
assert.deepStrictEqual(resolvePoolChoice("   ", CUR), { valid: true, pool: CUR, changed: false });
assert.deepStrictEqual(resolvePoolChoice(null, CUR), { valid: true, pool: CUR, changed: false });
console.log("ok - empty input keeps current pool");

// A different valid address switches pools (trimmed).
assert.deepStrictEqual(resolvePoolChoice(`  ${OTHER}  `, CUR), {
  valid: true,
  pool: OTHER,
  changed: true,
});
console.log("ok - valid new address changes pool");

// Re-entering the current address is not a change.
assert.deepStrictEqual(resolvePoolChoice(CUR, CUR), { valid: true, pool: CUR, changed: false });
console.log("ok - same address is not a change");

// Invalid input is rejected and keeps the current pool.
assert.strictEqual(resolvePoolChoice("abc", CUR).valid, false);
assert.strictEqual(resolvePoolChoice("abc", CUR).pool, CUR);
assert.strictEqual(resolvePoolChoice("not-a-key!!", CUR).valid, false);
console.log("ok - invalid input rejected");

// --pool argument parsing (both forms, missing value guarded).
assert.strictEqual(parsePoolArg(["node", "bot.js", `--pool=${OTHER}`]), OTHER);
assert.strictEqual(parsePoolArg(["node", "bot.js", "--pool", OTHER]), OTHER);
assert.strictEqual(parsePoolArg(["node", "bot.js", "--once"]), null);
assert.strictEqual(parsePoolArg(["node", "bot.js", "--pool="]), null);
assert.strictEqual(parsePoolArg(["node", "bot.js", "--pool", "--once"]), null);
console.log("ok - --pool parsing");

// Prompt gating: TTY + interactive start + no --pool + enabled only.
assert.strictEqual(shouldPrompt({ isTTY: true, once: false, poolArg: null, promptEnabled: true }), true);
assert.strictEqual(shouldPrompt({ isTTY: true, once: true, poolArg: null, promptEnabled: true }), false);
assert.strictEqual(shouldPrompt({ isTTY: false, once: false, poolArg: null, promptEnabled: true }), false);
assert.strictEqual(shouldPrompt({ isTTY: true, once: false, poolArg: OTHER, promptEnabled: true }), false);
assert.strictEqual(shouldPrompt({ isTTY: true, once: false, poolArg: null, promptEnabled: false }), false);
console.log("ok - prompt gating matrix");

// Mode a/m parsing: empty = manual (historic start), a/auto = supervisor,
// m/manual = single bot with operator-supplied pool.
assert.deepStrictEqual(resolveBotMode(""), { valid: true, mode: "manual", source: "default" });
assert.deepStrictEqual(resolveBotMode("   "), { valid: true, mode: "manual", source: "default" });
assert.strictEqual(resolveBotMode("a").mode, "auto");
assert.strictEqual(resolveBotMode("AUTO").mode, "auto");
assert.strictEqual(resolveBotMode(" m ").mode, "manual");
assert.strictEqual(resolveBotMode("Manual").mode, "manual");
assert.strictEqual(resolveBotMode("x").valid, false);
assert.strictEqual(resolveBotMode("x").mode, "manual", "invalid fallback = manual");
console.log("ok - resolveBotMode a/m parsing");

// Prompt gating: TTY + not --once + no preset env only.
assert.strictEqual(shouldPromptForBotMode({ isTTY: true, once: false, envMode: "" }), true);
assert.strictEqual(shouldPromptForBotMode({ isTTY: true, once: false, envMode: "manual" }), false);
assert.strictEqual(shouldPromptForBotMode({ isTTY: false, once: false, envMode: "" }), false);
assert.strictEqual(shouldPromptForBotMode({ isTTY: true, once: true, envMode: "" }), false);
console.log("ok - prompt mode gating");

(async () => {
  // Preset env wins without touching a terminal; non-TTY defaults to auto
  // (supervisor children can never block on this prompt).
  assert.deepStrictEqual(await promptForBotMode({ envMode: "m" }), {
    valid: true,
    mode: "manual",
    source: "env",
  });
  assert.deepStrictEqual(await promptForBotMode({ envMode: "auto" }), {
    valid: true,
    mode: "auto",
    source: "env",
  });
  assert.deepStrictEqual(await promptForBotMode({ input: { isTTY: false } }), {
    mode: "manual",
    source: "default",
  });
  await assert.rejects(() => promptForBotMode({ envMode: "xyz" }), /BOT_MODE tidak valid/);
  console.log("ok - promptForBotMode env/default paths");

  // Launcher routing: auto -> supervisor, manual (and anything else) -> bot.
  const { scriptForMode } = require("../src/start");
  assert.strictEqual(scriptForMode("auto"), "src/auto.js");
  assert.strictEqual(scriptForMode("manual"), "src/bot.js");
  assert.strictEqual(scriptForMode(""), "src/bot.js");
  console.log("ok - launcher: auto=supervisor, manual=bot tunggal");
  console.log("all pool tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

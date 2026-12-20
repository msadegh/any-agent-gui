import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { createDriver, transcriptCwd, transcriptFirstPrompt } from "../server/lib/drivers/claude.mjs";
import { promptText, transcriptHead } from "../server/lib/drivers/claude-transcript.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

/** A config dir with one transcript whose first line (a pasted picture) is far over the SDK's 64 KB head chunk. */
function setup(t, { lines } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "any-agent-gui-transcript-"));
  t.after(() => rmSync(configDir, RM_OPTS));
  const cwd = join(configDir, "work", "my-project");
  const folder = join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const id = randomUUID();
  const at = new Date().toISOString();
  const picture = Buffer.alloc(120 * 1024, 7).toString("base64");
  const rows = lines?.({ id, cwd, at }) ?? [
    {
      parentUuid: null, isSidechain: false, type: "user", uuid: randomUUID(), timestamp: at,
      message: { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: picture } },
        { type: "text", text: "What is wrong in this screenshot?" },
      ] },
      cwd, sessionId: id, version: "2.1.311",
    },
    { parentUuid: null, isSidechain: false, type: "assistant", uuid: randomUUID(), timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "A typo." }] }, cwd, sessionId: id },
    { type: "last-prompt", lastPrompt: "What is wrong in this screenshot?", sessionId: id },
  ];
  const path = join(folder, `${id}.jsonl`);
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { configDir, cwd, id, path, cfiles: { configDir: () => configDir } };
}

test("the Claude listing fills in cwd and first prompt that sit past the SDK's head chunk", async (t) => {
  const { configDir, cwd, id, path, cfiles } = setup(t);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });

  const head = await transcriptHead(path);
  assert.equal(head.cwd, cwd);
  assert.equal(head.firstPrompt, "What is wrong in this screenshot?", "the picture is skipped, the text kept");

  // The real SDK listing, completed by the driver.
  const listed = await createDriver({}, { cfiles }).listSessions();
  const entry = listed.find((info) => info.sessionId === id);
  assert.ok(entry, "the session is listed");
  assert.equal(entry.cwd, cwd);
  assert.equal(entry.firstPrompt, "What is wrong in this screenshot?");

  // The same with an SDK that knows nothing beyond the head chunk.
  const fakeSdk = { listSessions: async () => [{ sessionId: id, summary: "x", lastModified: 1 }, { sessionId: "not-on-disk", summary: "y", lastModified: 2 }] };
  const completed = await createDriver({}, { cfiles, sdk: fakeSdk }).listSessions();
  assert.deepEqual(completed.map((info) => [info.sessionId, info.cwd, info.firstPrompt]), [
    [id, cwd, "What is wrong in this screenshot?"],
    ["not-on-disk", undefined, undefined],
  ]);

  assert.equal(await transcriptCwd(id, cfiles), cwd);
  assert.equal(await transcriptFirstPrompt(id, cfiles), "What is wrong in this screenshot?");
  assert.equal(await transcriptCwd(randomUUID(), cfiles), undefined);
});

test("transcript heads are read once: a complete answer stays cached, a partial one is read again when the file changes", async (t) => {
  const { path } = setup(t);
  const first = await transcriptHead(path);
  appendFileSync(path, `${JSON.stringify({ type: "user", message: { role: "user", content: "later" }, cwd: "/elsewhere" })}\n`);
  assert.equal(await transcriptHead(path), first, "complete: not read again");

  const noCwd = setup(t, { lines: ({ id }) => [{ type: "last-prompt", lastPrompt: "hi", sessionId: id }, { type: "cost-state", sessionId: id, totalCostUSD: 0 }] });
  const empty = await transcriptHead(noCwd.path);
  assert.deepEqual(empty, { cwd: undefined, firstPrompt: undefined }, "a transcript without cwd or prompt is no error");
  assert.equal(await transcriptHead(noCwd.path), empty, "unchanged: not read again");
  appendFileSync(noCwd.path, `${JSON.stringify({ type: "user", message: { role: "user", content: "now" }, cwd: "/now" })}\n`);
  assert.deepEqual(await transcriptHead(noCwd.path), { cwd: "/now", firstPrompt: "now" });
});

test("promptText follows the SDK's rules for a first prompt", () => {
  const user = (content, extra = {}) => ({ type: "user", message: { role: "user", content }, ...extra });
  assert.equal(promptText(user("  hello\nthere ")), "hello there");
  assert.equal(promptText(user("hi", { isMeta: true })), undefined);
  assert.equal(promptText(user([{ type: "tool_result", content: "x" }, { type: "text", text: "no" }])), undefined);
  assert.equal(promptText(user([{ type: "image", source: {} }, { type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "real" }])), "real");
  assert.equal(promptText(user("<bash-input>ls -la</bash-input>")), "! ls -la");
  const state = {};
  assert.equal(promptText(user("<command-name>/model</command-name>"), state), undefined);
  assert.equal(state.command, "/model");
  assert.equal(promptText(user("x".repeat(300))).length, 201);
  assert.equal(promptText({ type: "assistant", message: { content: "no" } }), undefined);
});

test("deleting a session removes the transcript again after its process wrote metadata back while exiting", async (t) => {
  const { configDir, id, path, cfiles } = setup(t);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  const driver = createDriver({}, { cfiles, sdk });
  let exit;
  const exited = new Promise((resolve) => { exit = resolve; });
  await driver.remove(id, { exited });
  assert.equal(existsSync(path), false, "deleted at once");

  // What Claude Code does on its way out: re-append the session metadata, which creates the file again.
  writeFileSync(path, `${JSON.stringify({ type: "last-prompt", lastPrompt: "hi", sessionId: id })}\n${JSON.stringify({ type: "cost-state", sessionId: id })}\n`);
  exit();
  for (let i = 0; i < 50 && existsSync(path); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(existsSync(path), false, "the ghost written during shutdown is gone too");
});

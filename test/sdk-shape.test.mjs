import test from "node:test";
import assert from "node:assert/strict";
import { applyMessage, createConversation, loadHistory } from "../web/js/chat/reducer.js";
import * as sdk from "../server/lib/drivers/sdk-shape.mjs";

test("init and streamed reply fold into a clean non-streaming assistant item without duplication", () => {
  const conv = createConversation("s1");
  applyMessage(conv, sdk.init({ model: "gemini-2.5-pro", permissionMode: "default", tools: ["Bash", "Read"] }));
  assert.equal(conv.state, "idle");
  assert.equal(conv.init.model, "gemini-2.5-pro");

  applyMessage(conv, sdk.stateChanged("running"));
  assert.equal(conv.state, "running");

  const reply = sdk.createReply({ id: "reply-1", model: "gemini-2.5-pro", emit: (msg) => applyMessage(conv, msg) });
  reply.thinking("First check ");
  reply.thinking("the directory.");
  assert.equal(conv.items.length, 1);
  assert.equal(conv.items[0].streaming, true);
  assert.equal(conv.items[0].blocks[0].type, "thinking");
  assert.equal(conv.items[0].blocks[0].text, "First check the directory.");

  reply.text("سلام ");
  reply.text("دنیا!");
  assert.equal(conv.items[0].blocks.length, 2);
  assert.equal(conv.items[0].blocks[0].streaming, false, "thinking closed when text began");
  assert.equal(conv.items[0].blocks[1].type, "text");
  assert.equal(conv.items[0].blocks[1].text, "سلام دنیا!");
  assert.equal(conv.items[0].blocks[1].streaming, true);

  reply.finish();
  assert.equal(conv.items.length, 1);
  assert.deepEqual(conv.items[0].blocks.map((b) => ({ type: b.type, text: b.text, streaming: b.streaming })), [
    { type: "thinking", text: "First check the directory.", streaming: false },
    { type: "text", text: "سلام دنیا!", streaming: false },
  ]);
  assert.equal(conv.items[0].streaming, false);
});

test("tool call with its result produces a done Bash card with output and final result closes the turn", () => {
  const conv = createConversation("s2");
  const emit = (msg) => applyMessage(conv, msg);
  applyMessage(conv, { type: "wh_user_message", uuid: "u1", text: "Run tests", at: Date.now() });

  const reply = sdk.createReply({ id: "reply-2", model: "codex-mini", emit });
  reply.text("Running the test suite.");
  reply.toolUse("call_bash_1", "Bash", { command: "npm test", description: "Unit tests" });

  const bash = conv.tools.get("call_bash_1");
  assert.equal(bash.name, "Bash");
  assert.equal(bash.input.command, "npm test");
  assert.equal(bash.status, "running");

  reply.toolResult("call_bash_1", "all 42 tests passed", false);
  assert.equal(bash.status, "done");
  assert.equal(bash.result.text, "all 42 tests passed");
  assert.equal(bash.result.isError, false);

  reply.text("All tests passed.");
  reply.finish();

  emit(sdk.result({
    durationMs: 850,
    numTurns: 1,
    usage: { input_tokens: 120, output_tokens: 45 },
  }));

  assert.equal(conv.state, "idle");
  assert.equal(conv.items.filter((i) => i.kind === "user").length, 1, "tool result did not create a user bubble");
  const assistant = conv.items.find((i) => i.kind === "assistant");
  assert.deepEqual(assistant.blocks.map((b) => b.type), ["text", "tool", "text"]);
  const resItem = conv.items.at(-1);
  assert.equal(resItem.kind, "result");
  assert.equal(resItem.isError, false);
  assert.equal(resItem.durationMs, 850);
  assert.equal(resItem.usage.input_tokens, 120);
  assert.equal(resItem.cost, null);
});

test("denied tool and failed tool are classified accurately by the reducer", () => {
  const conv = createConversation("s3");
  const emit = (msg) => applyMessage(conv, msg);
  const reply = sdk.createReply({ id: "reply-3", model: "zcode-v4", emit });

  reply.toolUse("tool_rm", "Bash", { command: "rm -rf /tmp/x" });
  reply.toolDenied("tool_rm", "Do not delete files");
  assert.equal(conv.tools.get("tool_rm").status, "denied");
  assert.match(conv.tools.get("tool_rm").result.text, /Permission denied: Do not delete files/);

  reply.toolUse("tool_fail", "Bash", { command: "exit 2" });
  reply.toolResult("tool_fail", "Command exited with code 2", true);
  assert.equal(conv.tools.get("tool_fail").status, "error");
  reply.finish();
});

test("sub-agent messages with parentToolUseId nest under their Task card", () => {
  const conv = createConversation("s4");
  const emit = (msg) => applyMessage(conv, msg);

  const main = sdk.createReply({ id: "main-msg", model: "agy", emit });
  main.toolUse("task_1", "Task", { subagent_type: "research", description: "Inspect drivers", prompt: "Read docs/DRIVERS.md" });

  // Sub-agent work tagged with parentToolUseId = "task_1"
  const sub = sdk.createReply({ id: "sub-msg", model: "agy", parentToolUseId: "task_1", emit });
  sub.toolUse("sub_read_1", "Read", { file_path: "docs/DRIVERS.md" });
  sub.toolResult("sub_read_1", "# Agent drivers...", false);
  sub.text("Found 4 drivers in the table.");
  sub.finish();

  main.toolResult("task_1", "4 drivers documented", false);
  main.text("Here is the summary.");
  main.finish();

  const taskTool = conv.tools.get("task_1");
  assert.deepEqual(taskTool.children, ["sub_read_1"]);
  assert.equal(conv.tools.get("sub_read_1").status, "done");
  assert.deepEqual(taskTool.notes, ["Found 4 drivers in the table."]);
  assert.equal(conv.items.filter((i) => i.kind === "assistant").length, 1, "sub-agent work stayed nested under Task");
});

test("history mode (stream: false) and error builder fold cleanly via loadHistory", () => {
  const history = [];
  history.push(sdk.userMessage("What files exist?", { uuid: "u-hist-1" }));
  const past = sdk.createReply({ id: "a-hist-1", model: "codex", stream: false, emit: (m) => history.push(m) });
  past.thinking("Checking workspace");
  past.toolUse("t-glob", "Glob", { pattern: "*.md" });
  past.toolResult("t-glob", "README.md\nAGENTS.md", false);
  past.text("README.md and AGENTS.md.");
  past.finish();

  assert.equal(history.some((m) => m.type === "stream_event"), false, "no stream_events in history");

  const conv = createConversation("s5");
  loadHistory(conv, history);
  assert.deepEqual(conv.items.map((i) => i.kind), ["user", "assistant"]);
  assert.equal(conv.tools.get("t-glob").status, "done");

  applyMessage(conv, sdk.error("process", "codex exited unexpectedly", ["fatal: broken pipe"]));
  const errNotice = conv.items.at(-1);
  assert.equal(errNotice.kind, "notice");
  assert.equal(errNotice.level, "error");
  assert.equal(errNotice.text, "codex exited unexpectedly");
  assert.equal(errNotice.detail, "fatal: broken pipe");
});

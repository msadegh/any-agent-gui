// Scripted fake `codex app-server` child process for test/codex-driver.test.mjs.
// Speaks NDJSON JSON-RPC without `"jsonrpc"`, modeled on verified codex-cli 0.166.0 wire frames
// with purely neutral test values. Exits 0 immediately when invoked without `--codex-server`
// because `node --test` executes every `test/**/*.mjs` file.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

if (process.argv.includes("--codex-server")) {
  if (process.argv.includes("--print-startup-config")) {
    process.stdout.write(`${JSON.stringify({ appServerVersion: "0.166.0-fake", configRequirements: {} })}\n`);
    process.exit(0);
  }
  runFakeCodexServer();
}

function runFakeCodexServer() {
  const argv = process.argv.slice(2);
  const brokenSandbox = argv.includes("--broken-sandbox") || process.env.FAKE_CODEX_BROKEN_SANDBOX === "1";
  const stateFile = (() => {
    const flag = argv.find((a) => a.startsWith("--state-file="));
    return flag ? flag.slice("--state-file=".length) : process.env.FAKE_CODEX_STATE_FILE || "";
  })();

  // Parse `-c key=value` flags passed at spawn so tests can assert profile/options.config flattening.
  const configFlags = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "-c" && i + 1 < argv.length) {
      configFlags.push(argv[i + 1]);
      i += 1;
    }
  }

  const persisted = stateFile && existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : {
        spawns: 0,
        nextThreadSeq: 1,
        nextTurnSeq: 1,
        threads: {}, // threadId -> { thread, turns: [], items: [] }
        calls: [],
      };

  persisted.spawns += 1;
  persisted.lastConfigFlags = configFlags;
  let saveSeq = 0;
  const saveState = () => {
    if (!stateFile) return;
    const tmp = `${stateFile}.${process.pid}.${++saveSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify(persisted));
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, stateFile);
        return;
      } catch (error) {
        if (attempt >= 6 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) {
          try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      }
    }
  };
  saveState();

  let initialized = false;
  let nextServerReqId = 0;
  const pendingServerReqs = new Map(); // id -> { resolve, threadId }
  const activeTurns = new Map(); // turnId -> { threadId, interrupted, steerWaiter, pendingSteer }
  const sessionApprovedCommands = new Set();

  function send(frame) {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  function notify(method, params) {
    send({ method, params, emittedAtMs: Date.now() });
  }

  function askClient(threadId, method, params) {
    const id = nextServerReqId++;
    return new Promise((resolve) => {
      pendingServerReqs.set(id, { resolve, threadId });
      send({ method, id, params });
    });
  }

  let chunks = [];
  process.stdin.on("data", (buf) => {
    let start = 0;
    let nl;
    while ((nl = buf.indexOf(0x0a, start)) !== -1) {
      const slice = buf.subarray(start, nl);
      const full = chunks.length ? Buffer.concat([...chunks, slice]) : slice;
      chunks = [];
      const line = full.toString("utf8").trim();
      if (line) onLine(line);
      start = nl + 1;
    }
    if (start < buf.length) chunks.push(buf.subarray(start));
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });

  function recordCall(method, params) {
    persisted.calls.push({ method, params });
    saveState();
  }

  function makeThreadObject(id, {
    cwd = "/tmp/project",
    model = "gpt-5.6-codex",
    reasoningEffort = "medium",
    name = null,
    preview = "",
    forkedFromId = null,
    source = "vscode",
    createdAt = 1797257000,
    updatedAt = 1797257000,
  } = {}) {
    return {
      id,
      sessionId: id,
      forkedFromId,
      parentThreadId: null,
      preview,
      ephemeral: false,
      historyMode: "paginated",
      modelProvider: "example-provider",
      model,
      reasoningEffort,
      createdAt,
      updatedAt,
      recencyAt: updatedAt,
      status: { type: "idle" },
      path: `/tmp/codex-home/sessions/${id}.jsonl`,
      cwd,
      cliVersion: "0.166.0-fake",
      originator: "any_agent_gui",
      source,
      canAcceptDirectInput: true,
      daybreakEnabled: null,
      extraUnknownField: { nested: true },
      gitInfo: { sha: "0000000000000000000000000000000000000001", branch: "main", originUrl: null },
      name,
      turns: [],
    };
  }

  function appendHistoryItem(threadId, turnId, item) {
    const entry = persisted.threads[threadId];
    if (!entry) return;
    const now = Date.now();
    entry.items.push({
      turnId,
      item: { ...item, startedAtMs: item.startedAtMs ?? now, completedAtMs: item.completedAtMs ?? now },
      startedAtMs: item.startedAtMs ?? now,
      completedAtMs: item.completedAtMs ?? now,
    });
    saveState();
  }

  function emitAndRecordItem(threadId, turnId, startedItem, completedItem, onBetween) {
    return (async () => {
      notify("item/started", { threadId, turnId, item: startedItem, startedAtMs: Date.now() });
      if (onBetween) await onBetween();
      notify("item/completed", { threadId, turnId, item: completedItem, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, completedItem);
    })();
  }

  async function runScenarioTurn(threadId, turnId, params) {
    const rec = persisted.threads[threadId];
    const input = Array.isArray(params.input) ? params.input : [];
    const textPart = input.find((p) => p.type === "text");
    const prompt = String(textPart?.text || "");
    if (rec && !rec.thread.preview && prompt) {
      rec.thread.preview = prompt;
    }
    if (rec) {
      rec.thread.updatedAt = Math.floor(Date.now() / 1000);
      if (params.model) rec.thread.model = params.model;
      if (params.effort) rec.thread.reasoningEffort = params.effort;
      saveState();
    }

    const turnCtx = { threadId, interrupted: false, steerWaiter: null, pendingSteer: null };
    activeTurns.set(turnId, turnCtx);

    notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
    notify("turn/started", {
      threadId,
      turn: {
        id: turnId,
        rootTurnId: turnId,
        items: [],
        itemsView: "notLoaded",
        status: "inProgress",
        error: null,
        startedAt: Math.floor(Date.now() / 1000),
        completedAt: null,
        durationMs: null,
      },
    });

    // Check attached localImage files exist on disk right when the turn runs!
    const imageChecks = [];
    for (const part of input) {
      if (part.type === "localImage" && part.path) {
        const exists = existsSync(part.path);
        const bytes = exists ? readFileSync(part.path).length : 0;
        imageChecks.push({ path: part.path, exists, bytes });
      }
    }
    if (imageChecks.length) {
      persisted.lastImageChecks = imageChecks;
      saveState();
    }

    const userItem = {
      type: "userMessage",
      id: `um_${turnId}`,
      clientId: params.clientUserMessageId || null,
      content: input,
    };
    await emitAndRecordItem(threadId, turnId, userItem, userItem);

    // Scenario: unexpected crash mid-turn.
    if (prompt.includes("[crash]")) {
      process.stderr.write("fatal: simulated codex panic\n");
      setTimeout(() => process.exit(2), 10);
      return;
    }

    // Scenario: slow / interruptible turn.
    if (prompt.includes("[hang]")) {
      notify("item/started", {
        threadId,
        turnId,
        item: {
          type: "commandExecution",
          id: `exec_hang_${turnId}`,
          pluginId: null,
          scriptPath: null,
          command: "/bin/zsh -lc 'sleep 60'",
          cwd: rec?.thread.cwd || "/tmp/project",
          processId: "999",
          source: "agent",
          status: "inProgress",
          commandActions: [{ type: "unknown", command: "sleep 60" }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      });
      await new Promise((resolve) => {
        turnCtx.onInterrupt = resolve;
      });
      const abortedCmd = {
        type: "commandExecution",
        id: `exec_hang_${turnId}`,
        pluginId: null,
        scriptPath: null,
        command: "/bin/zsh -lc 'sleep 60'",
        cwd: rec?.thread.cwd || "/tmp/project",
        processId: "999",
        source: "agent",
        status: "failed",
        commandActions: [{ type: "unknown", command: "sleep 60" }],
        aggregatedOutput: "command aborted by user",
        exitCode: -1,
        durationMs: 15,
      };
      notify("item/completed", { threadId, turnId, item: abortedCmd, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, abortedCmd);
      finishTurnRecord(threadId, turnId, "interrupted", null, 30);
      return;
    }

    // Scenario: steer while turn is running.
    if (prompt.includes("[wait-steer]")) {
      const steeredInput = await new Promise((resolve) => {
        if (turnCtx.pendingSteer) resolve(turnCtx.pendingSteer);
        else turnCtx.steerWaiter = resolve;
      });
      const steerItem = {
        type: "userMessage",
        id: `um_steer_${turnId}`,
        clientId: null,
        content: steeredInput,
      };
      await emitAndRecordItem(threadId, turnId, steerItem, steerItem);
      const steerText = steeredInput.find((p) => p.type === "text")?.text || "";
      await streamAgentMessage(threadId, turnId, `msg_${turnId}`, `Steered with: ${steerText}`);
      emitUsage(threadId, turnId, 1200, 30);
      finishTurnRecord(threadId, turnId, "completed", null, 95);
      return;
    }

    // Scenario: API retries followed by either recovery or failure.
    if (prompt.includes("[retry-fail]") || prompt.includes("[retry-ok]")) {
      notify("error", {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/3",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          additionalDetails: "Service temporarily unavailable",
          misalignment: null,
        },
      });
      notify("error", {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 2/3",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          additionalDetails: "Service temporarily unavailable",
          misalignment: null,
        },
      });
      if (prompt.includes("[retry-fail]")) {
        const finalErr = {
          message: "unexpected status 503 Service Unavailable from example-provider",
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
          additionalDetails: null,
          misalignment: null,
        };
        notify("thread/status/changed", { threadId, status: { type: "systemError" } });
        notify("error", { threadId, turnId, willRetry: false, error: finalErr });
        finishTurnRecord(threadId, turnId, "failed", finalErr, 420);
        return;
      }
      await streamAgentMessage(threadId, turnId, `msg_${turnId}`, "Recovered after retry.");
      emitUsage(threadId, turnId, 800, 20);
      finishTurnRecord(threadId, turnId, "completed", null, 210);
      return;
    }

    // Scenario: command approval (accept / acceptForSession / decline / external resolve).
    if (prompt.includes("[approve-cmd]")) {
      const cmdId = `exec_${turnId}`;
      const cmdStr = "echo approved > out.txt";
      const startedCmd = {
        type: "commandExecution",
        id: cmdId,
        pluginId: null,
        scriptPath: null,
        command: `/bin/zsh -lc '${cmdStr}'`,
        cwd: rec?.thread.cwd || "/tmp/project",
        processId: null,
        source: "agent",
        status: "inProgress",
        commandActions: [{ type: "unknown", command: cmdStr }],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
      };
      notify("item/started", { threadId, turnId, item: startedCmd, startedAtMs: Date.now() });

      let decision = "accept";
      if (!sessionApprovedCommands.has(cmdStr)) {
        notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
        if (prompt.includes("[external-resolve]")) {
          const reqId = nextServerReqId++;
          send({
            method: "item/commandExecution/requestApproval",
            id: reqId,
            params: {
              kind: "command",
              threadId,
              turnId,
              itemId: cmdId,
              command: startedCmd.command,
              cwd: startedCmd.cwd,
              commandActions: startedCmd.commandActions,
            },
          });
          await new Promise((r) => setTimeout(r, 40));
          pendingServerReqs.delete(reqId);
          notify("serverRequest/resolved", { threadId, requestId: reqId });
          decision = "accept";
        } else {
          const reply = await askClient(threadId, "item/commandExecution/requestApproval", {
            kind: "command",
            threadId,
            turnId,
            itemId: cmdId,
            command: startedCmd.command,
            cwd: rec?.thread.cwd || "/tmp/project",
            commandActions: startedCmd.commandActions,
            reason: "Needs write access",
          });
          decision = reply?.result?.decision || "decline";
        }
        notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
      }

      if (decision === "acceptForSession") sessionApprovedCommands.add(cmdStr);
      if (decision === "cancel") {
        const cancelledCmd = { ...startedCmd, status: "declined" };
        notify("item/completed", { threadId, turnId, item: cancelledCmd, completedAtMs: Date.now() });
        appendHistoryItem(threadId, turnId, cancelledCmd);
        finishTurnRecord(threadId, turnId, "interrupted", null, 20);
        return;
      }

      const declined = decision === "decline";
      const completedCmd = {
        ...startedCmd,
        source: declined ? "agent" : "unifiedExecStartup",
        status: declined ? "declined" : "completed",
        aggregatedOutput: declined ? null : "approved\n",
        exitCode: declined ? null : 0,
        durationMs: declined ? null : 5,
      };
      notify("item/completed", { threadId, turnId, item: completedCmd, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, completedCmd);

      // Give a deny-with-reason `turn/steer` a moment to arrive if the client sends one.
      if (declined && prompt.includes("[expect-reason]")) {
        const steered = await new Promise((resolve) => {
          if (turnCtx.pendingSteer) resolve(turnCtx.pendingSteer);
          else {
            turnCtx.steerWaiter = resolve;
            setTimeout(() => resolve(null), 300).unref?.();
          }
        });
        if (steered) {
          const steerItem = { type: "userMessage", id: `um_reason_${turnId}`, clientId: null, content: steered };
          await emitAndRecordItem(threadId, turnId, steerItem, steerItem);
          const reasonText = steered.find((p) => p.type === "text")?.text || "";
          await streamAgentMessage(threadId, turnId, `msg_${turnId}`, `Understood reason: ${reasonText}`);
          emitUsage(threadId, turnId, 900, 25);
          finishTurnRecord(threadId, turnId, "completed", null, 45);
          return;
        }
      }

      await streamAgentMessage(threadId, turnId, `msg_${turnId}`, declined ? "Skipped command." : "Command completed.");
      emitUsage(threadId, turnId, 900, 22);
      finishTurnRecord(threadId, turnId, "completed", null, 40);
      return;
    }

    // Scenario: fileChange approval + MCP tool approval + plan-mode question + plan + todos.
    if (prompt.includes("[interactive-suite]")) {
      // 1. Todo list via turn/plan/updated
      notify("turn/plan/updated", {
        threadId,
        turnId,
        explanation: "Tracking implementation steps",
        plan: [
          { step: "Inspect config", status: "completed" },
          { step: "Update files", status: "inProgress" },
          { step: "Run checks", status: "pending" },
        ],
      });

      // 2. Plan-mode user question (item/tool/requestUserInput)
      const qReply = await askClient(threadId, "item/tool/requestUserInput", {
        threadId,
        turnId,
        itemId: `ask_${turnId}`,
        questions: [
          {
            id: "format",
            header: "Format",
            question: "Which config format should we use?",
            isOther: true,
            isSecret: false,
            options: [
              { label: "TOML (Recommended)", description: "Standard Codex config" },
              { label: "JSON", description: "Alternative" },
            ],
          },
        ],
        isBlocking: true,
        autoResolutionMs: null,
      });
      const pickedFormat = qReply?.result?.answers?.format?.answers?.[0] || "none";

      // 3. FileChange requiring approval (single add -> Write)
      const fcAddId = `fc_add_${turnId}`;
      const fcAdd = {
        type: "fileChange",
        id: fcAddId,
        changes: [{ path: "/tmp/project/hello.txt", kind: { type: "add" }, diff: `format=${pickedFormat}\n` }],
        status: "inProgress",
      };
      notify("item/started", { threadId, turnId, item: fcAdd, startedAtMs: Date.now() });
      const fcDecision = await askClient(threadId, "item/fileChange/requestApproval", {
        threadId,
        turnId,
        itemId: fcAddId,
        reason: null,
        grantRoot: null,
      });
      const fcDone = {
        ...fcAdd,
        status: fcDecision?.result?.decision === "accept" ? "completed" : "declined",
      };
      notify("item/completed", { threadId, turnId, item: fcDone, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, fcDone);

      // 4. MCP tool call with destructive elicitation approval
      const mcpId = `mcp_${turnId}`;
      const mcpStarted = {
        type: "mcpToolCall",
        id: mcpId,
        server: "docs_srv",
        tool: "save_note",
        status: "inProgress",
        arguments: { note: "saved" },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: false,
        result: null,
        error: null,
        durationMs: null,
      };
      notify("item/started", { threadId, turnId, item: mcpStarted, startedAtMs: Date.now() });
      const elicitReply = await askClient(threadId, "mcpServer/elicitation/request", {
        threadId,
        turnId,
        serverName: "docs_srv",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call" },
        message: 'Allow docs_srv to run tool "save_note"?',
        requestedSchema: { type: "object", properties: {} },
      });
      const mcpAccepted = elicitReply?.result?.action === "accept";
      const mcpDone = {
        ...mcpStarted,
        status: mcpAccepted ? "completed" : "declined",
        result: mcpAccepted ? { content: [{ type: "text", text: "note stored" }], structuredContent: null, _meta: null } : null,
        durationMs: 4,
      };
      notify("item/completed", { threadId, turnId, item: mcpDone, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, mcpDone);

      // 5. Plan item (`plan` -> ExitPlanMode)
      const planId = `${turnId}-plan`;
      notify("item/started", { threadId, turnId, item: { type: "plan", id: planId, text: "" }, startedAtMs: Date.now() });
      notify("item/plan/delta", { threadId, turnId, itemId: planId, delta: "# Proposed Plan\n" });
      notify("item/plan/delta", { threadId, turnId, itemId: planId, delta: "1. Ship driver\n" });
      const planDone = { type: "plan", id: planId, text: "# Proposed Plan\n1. Ship driver\n" };
      notify("item/completed", { threadId, turnId, item: planDone, completedAtMs: Date.now() });
      appendHistoryItem(threadId, turnId, planDone);

      await streamAgentMessage(threadId, turnId, `msg_${turnId}`, `Interactive suite done (${pickedFormat}).`);
      emitUsage(threadId, turnId, 2400, 60);
      finishTurnRecord(threadId, turnId, "completed", null, 120);
      return;
    }

    // Scenario: rich turn exercising reasoning, streaming command (with missing first delta!), Write, ApplyPatch,
    // WebSearch + WebFetch, sub-agent Task nesting, and streamed agentMessage — used for BOTH live assertions AND history parity!
    if (prompt.includes("[rich-turn]")) {
      // 1. Reasoning summary deltas
      const rsId = `rs_${turnId}`;
      notify("item/started", { threadId, turnId, item: { type: "reasoning", id: rsId, summary: [], content: [] } });
      notify("item/reasoning/summaryPartAdded", { threadId, turnId, itemId: rsId, summaryIndex: 0 });
      notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: rsId, delta: "Checking files " });
      notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: rsId, delta: "and running script." });
      const rsDone = { type: "reasoning", id: rsId, summary: ["Checking files and running script."], content: [] };
      notify("item/completed", { threadId, turnId, item: rsDone });
      appendHistoryItem(threadId, turnId, rsDone);

      // 2. Command execution where outputDelta misses `line1\n` and aggregatedOutput restores all 3 lines
      const cmdId = `cmd_${turnId}`;
      const cmdInner = "printf 'line1\\nline2\\nline3\\n'";
      const cmdStarted = {
        type: "commandExecution",
        id: cmdId,
        pluginId: null,
        scriptPath: null,
        command: `/usr/bin/zsh -lc "${cmdInner}"`,
        cwd: rec?.thread.cwd || "/tmp/project",
        processId: "4200",
        source: "unifiedExecStartup",
        status: "inProgress",
        commandActions: [{ type: "unknown", command: cmdInner }],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
      };
      notify("item/started", { threadId, turnId, item: cmdStarted });
      notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: cmdId, delta: "line2\n" });
      notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: cmdId, delta: "line3\n" });
      const cmdDone = {
        ...cmdStarted,
        status: "completed",
        aggregatedOutput: "line1\nline2\nline3\n",
        exitCode: 0,
        durationMs: 18,
      };
      notify("item/completed", { threadId, turnId, item: cmdDone });
      appendHistoryItem(threadId, turnId, cmdDone);

      // 3. Single added file -> Write
      const writeId = `fc_w_${turnId}`;
      const writeItem = {
        type: "fileChange",
        id: writeId,
        changes: [{ path: "/tmp/project/created.txt", kind: { type: "add" }, diff: "hello world\n" }],
        status: "completed",
      };
      await emitAndRecordItem(threadId, turnId, { ...writeItem, status: "inProgress" }, writeItem);

      // 4. Multi-file update + move -> ApplyPatch
      const patchId = `fc_p_${turnId}`;
      const patchItem = {
        type: "fileChange",
        id: patchId,
        changes: [
          { path: "/tmp/project/a.js", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
          { path: "/tmp/project/old.js", kind: { type: "update", move_path: "/tmp/project/new.js" }, diff: "@@ -1 +1 @@\n-x\n+y\n" },
        ],
        status: "completed",
      };
      await emitAndRecordItem(threadId, turnId, { ...patchItem, status: "inProgress" }, patchItem);

      // 5. WebSearch (search) + WebFetch (openPage)
      const ws1 = `ws_search_${turnId}`;
      await emitAndRecordItem(
        threadId,
        turnId,
        { type: "webSearch", id: ws1, query: "", action: { type: "other" }, results: null },
        { type: "webSearch", id: ws1, query: "codex protocol", action: { type: "search", query: "codex protocol", queries: null }, results: null },
      );
      const ws2 = `ws_open_${turnId}`;
      await emitAndRecordItem(
        threadId,
        turnId,
        { type: "webSearch", id: ws2, query: "", action: { type: "other" }, results: null },
        { type: "webSearch", id: ws2, query: "https://example.com/docs", action: { type: "openPage", url: "https://example.com/docs" }, results: null },
      );

      // 6. Sub-agent spawn + child thread tool & message + sub-agent completed
      const childThreadId = `sub_thr_${turnId}`;
      persisted.threads[childThreadId] = {
        thread: makeThreadObject(childThreadId, { cwd: rec?.thread.cwd || "/tmp/project" }),
        turns: [],
        items: [],
      };
      const spawnItem = {
        type: "subAgentActivity",
        id: `spawn_${turnId}`,
        kind: "started",
        agentThreadId: childThreadId,
        agentPath: "/root/helper_agent",
        model: "gpt-5.6-mini",
        reasoningEffort: "low",
      };
      await emitAndRecordItem(threadId, turnId, spawnItem, spawnItem);

      const childTurnId = `sub_turn_${turnId}`;
      notify("turn/started", {
        threadId: childThreadId,
        turn: { id: childTurnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null },
      });
      const childCmd = {
        type: "commandExecution",
        id: `sub_cmd_${turnId}`,
        pluginId: null,
        scriptPath: null,
        command: "/bin/sh -c 'ls src'",
        cwd: rec?.thread.cwd || "/tmp/project",
        processId: "4201",
        source: "unifiedExecStartup",
        status: "completed",
        commandActions: [{ type: "listFiles", command: "ls src", path: "src" }],
        aggregatedOutput: "index.mjs\n",
        exitCode: 0,
        durationMs: 3,
      };
      await emitAndRecordItem(childThreadId, childTurnId, { ...childCmd, status: "inProgress", aggregatedOutput: null }, childCmd);
      await streamAgentMessage(childThreadId, childTurnId, `sub_msg_${turnId}`, "Checked src folder.");
      notify("turn/completed", {
        threadId: childThreadId,
        turn: { id: childTurnId, rootTurnId: turnId, items: [], itemsView: "summary", status: "completed", error: null, durationMs: 12 },
      });

      const subDoneItem = {
        type: "subAgentActivity",
        id: `spawn_done_${turnId}`,
        kind: "completed",
        agentThreadId: childThreadId,
        agentPath: "/root/helper_agent",
        model: null,
        reasoningEffort: null,
      };
      await emitAndRecordItem(threadId, turnId, subDoneItem, subDoneItem);

      // 7. Final streamed assistant reply
      await streamAgentMessage(threadId, turnId, `msg_${turnId}`, "All tasks finished.");
      emitUsage(threadId, turnId, 5400, 120, { cachedInput: 1400, contextWindow: 258400 });
      finishTurnRecord(threadId, turnId, "completed", null, 150);
      return;
    }

    // Default simple echo turn.
    await streamAgentMessage(threadId, turnId, `msg_${turnId}`, `Reply: ${prompt}`);
    emitUsage(threadId, turnId, 600, 18, { cachedInput: 100, contextWindow: 200000 });
    finishTurnRecord(threadId, turnId, "completed", null, 35);
  }

  async function streamAgentMessage(threadId, turnId, itemId, fullText) {
    notify("item/started", {
      threadId,
      turnId,
      item: { type: "agentMessage", id: itemId, text: "", phase: null, memoryCitation: null, delivery: null, questions: null },
    });
    const mid = Math.max(1, Math.floor(fullText.length / 2));
    for (const chunk of [fullText.slice(0, mid), fullText.slice(mid)].filter(Boolean)) {
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: chunk });
    }
    const completed = {
      type: "agentMessage",
      id: itemId,
      text: fullText,
      phase: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    notify("item/completed", { threadId, turnId, item: completed });
    appendHistoryItem(threadId, turnId, completed);
  }

  function emitUsage(threadId, turnId, inputTokens, outputTokens, { cachedInput = 0, contextWindow = 258400 } = {}) {
    const rec = persisted.threads[threadId];
    const prev = rec?.totalTokens || { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalTokens: 0 };
    const total = {
      inputTokens: prev.inputTokens + inputTokens,
      outputTokens: prev.outputTokens + outputTokens,
      cachedInputTokens: prev.cachedInputTokens + cachedInput,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: prev.totalTokens + inputTokens + outputTokens,
    };
    if (rec) {
      rec.totalTokens = total;
      saveState();
    }
    const last = {
      inputTokens,
      outputTokens,
      cachedInputTokens: cachedInput,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    };
    notify("thread/tokenUsage/updated", {
      threadId,
      turnId,
      tokenUsage: { total, last, modelContextWindow: contextWindow },
    });
  }

  function finishTurnRecord(threadId, turnId, status, error, durationMs) {
    activeTurns.delete(turnId);
    const turnObj = {
      id: turnId,
      rootTurnId: turnId,
      items: [],
      itemsView: "summary",
      status,
      error: error || null,
      startedAt: Math.floor(Date.now() / 1000),
      completedAt: Math.floor(Date.now() / 1000),
      durationMs,
    };
    const rec = persisted.threads[threadId];
    if (rec) {
      rec.turns.push(turnObj);
      saveState();
    }
    if (status !== "failed") {
      notify("thread/status/changed", { threadId, status: { type: "idle" } });
    }
    notify("turn/completed", { threadId, turn: turnObj });
  }

  function onLine(line) {
    const msg = JSON.parse(line);
    if (Object.hasOwn(msg, "jsonrpc")) {
      if (msg.id !== undefined) {
        send({ id: msg.id, error: { code: -32600, message: "unexpected jsonrpc field" } });
      }
      return;
    }

    // Client response to a server→client request.
    if (msg.method === undefined && msg.id !== undefined) {
      const entry = pendingServerReqs.get(msg.id);
      if (entry) {
        pendingServerReqs.delete(msg.id);
        notify("serverRequest/resolved", { threadId: entry.threadId, requestId: msg.id });
        entry.resolve(msg);
      }
      return;
    }

    // Client notification.
    if (msg.id === undefined || msg.id === null) {
      recordCall(msg.method, msg.params || null);
      return;
    }

    const { id, method, params = {} } = msg;
    recordCall(method, params);

    if (method === "initialize") {
      if (initialized) {
        send({ id, error: { code: -32600, message: "Already initialized" } });
        return;
      }
      initialized = true;
      send({
        id,
        result: {
          userAgent: `${params?.clientInfo?.name || "client"}/0.166.0-fake`,
          codexHome: process.env.CODEX_HOME || "/tmp/codex-home",
          platformFamily: process.platform === "win32" ? "windows" : "unix",
          platformOs: process.platform,
          extraUnknownInitField: "ignored",
        },
      });
      if (brokenSandbox) {
        notify("configWarning", {
          summary: "Codex's Linux sandbox uses bubblewrap and needs access to create user namespaces.",
          details: null,
        });
      }
      return;
    }

    if (!initialized) {
      send({ id, error: { code: -32600, message: "Not initialized" } });
      return;
    }

    switch (method) {
      case "model/list": {
        send({
          id,
          result: {
            data: [
              {
                id: "gpt-5.6-codex",
                model: "gpt-5.6-codex",
                displayName: "GPT-5.6 Codex",
                description: "Primary coding model.",
                hidden: false,
                isDefault: true,
                defaultReasoningEffort: "medium",
                inputModalities: ["text", "image"],
                supportedReasoningEfforts: [
                  { reasoningEffort: "low", description: "Fast responses" },
                  { reasoningEffort: "medium", description: "Balanced" },
                  { reasoningEffort: "high", description: "Deep reasoning" },
                  { reasoningEffort: "xhigh", description: "Extra high" },
                ],
              },
              {
                id: "gpt-5.6-mini",
                model: "gpt-5.6-mini",
                displayName: "GPT-5.6 Mini",
                description: "Fast lightweight model.",
                hidden: false,
                isDefault: false,
                defaultReasoningEffort: "low",
                inputModalities: ["text", "image"],
                supportedReasoningEfforts: [
                  { reasoningEffort: "low", description: "Fast responses" },
                  { reasoningEffort: "medium", description: "Balanced" },
                ],
              },
              {
                id: "internal-hidden",
                model: "internal-hidden",
                displayName: "Hidden Model",
                description: "Hidden",
                hidden: true,
                isDefault: false,
                defaultReasoningEffort: "low",
                inputModalities: ["text"],
                supportedReasoningEfforts: [],
              },
            ],
            nextCursor: null,
          },
        });
        break;
      }

      case "skills/list": {
        const cwd = params?.cwds?.[0] || "/tmp/project";
        send({
          id,
          result: {
            data: [
              {
                cwd,
                skills: [
                  {
                    name: "repo-check",
                    description: "Run repository lint and unit checks.",
                    interface: { displayName: "Repo Check", shortDescription: "Run lint and unit checks" },
                    path: `${cwd}/.agents/skills/repo-check/SKILL.md`,
                    scope: "repo",
                    enabled: true,
                    pluginId: null,
                  },
                ],
                errors: [],
              },
            ],
          },
        });
        break;
      }

      case "mcpServerStatus/list": {
        send({
          id,
          result: {
            data: [
              {
                name: "docs_srv",
                runtimeStatus: "connected",
                pluginId: null,
                httpOrigin: null,
                serverInfo: { name: "docs_srv", version: "1.0.0" },
                tools: {
                  search_docs: { name: "search_docs", description: "Search documentation" },
                  save_note: { name: "save_note", description: "Save a note" },
                },
                toolsError: null,
                resources: [],
                resourceTemplates: [],
                authStatus: "unsupported",
              },
            ],
            nextCursor: null,
          },
        });
        break;
      }

      case "account/read": {
        send({ id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
        break;
      }

      case "thread/start": {
        const threadId = `thr_${String(persisted.nextThreadSeq++).padStart(4, "0")}`;
        const model = params.model || "gpt-5.6-codex";
        const effort = params.config?.model_reasoning_effort || "medium";
        const thread = makeThreadObject(threadId, {
          cwd: params.cwd || "/tmp/project",
          model,
          reasoningEffort: effort,
          createdAt: Math.floor(Date.now() / 1000),
          updatedAt: Math.floor(Date.now() / 1000),
        });
        persisted.threads[threadId] = { thread, turns: [], items: [] };
        saveState();
        send({
          id,
          result: {
            thread,
            model,
            modelProvider: "example-provider",
            cwd: thread.cwd,
            approvalPolicy: params.approvalPolicy || "untrusted",
            sandbox: { type: params.sandbox === "danger-full-access" ? "dangerFullAccess" : "workspaceWrite" },
            reasoningEffort: effort,
          },
        });
        notify("thread/started", { thread });
        break;
      }

      case "thread/resume": {
        const rec = persisted.threads[params.threadId];
        if (!rec) {
          send({ id, error: { code: -32600, message: `Thread not found: ${params.threadId}` } });
          return;
        }
        if (params.model) rec.thread.model = params.model;
        if (params.config?.model_reasoning_effort) rec.thread.reasoningEffort = params.config.model_reasoning_effort;
        saveState();
        if (rec.totalTokens) {
          notify("thread/tokenUsage/updated", {
            threadId: params.threadId,
            turnId: rec.turns.at(-1)?.id || null,
            tokenUsage: {
              total: rec.totalTokens,
              last: rec.totalTokens,
              modelContextWindow: 258400,
            },
          });
        }
        send({
          id,
          result: {
            thread: rec.thread,
            model: rec.thread.model,
            modelProvider: rec.thread.modelProvider,
            cwd: rec.thread.cwd,
            approvalPolicy: params.approvalPolicy || "untrusted",
            sandbox: { type: params.sandbox === "danger-full-access" ? "dangerFullAccess" : "workspaceWrite" },
            reasoningEffort: rec.thread.reasoningEffort,
          },
        });
        break;
      }

      case "thread/read": {
        const rec = persisted.threads[params.threadId];
        if (!rec) {
          send({ id, error: { code: -32600, message: `Thread not found: ${params.threadId}` } });
          return;
        }
        send({ id, result: { thread: rec.thread } });
        break;
      }

      case "thread/list": {
        // Only list root threads that have at least one turn (matching real Codex `has_user_event` behavior).
        let all = Object.values(persisted.threads)
          .filter((entry) => !String(entry.thread.id).startsWith("sub_thr_") && (entry.turns.length > 0 || entry.thread.seeded))
          .map((entry) => entry.thread);
        if (params.cwd) {
          all = all.filter((t) => t.cwd === params.cwd);
        }
        if (Array.isArray(params.sourceKinds) && params.sourceKinds.length) {
          all = all.filter((t) => params.sourceKinds.includes(t.source));
        }
        all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const offset = params.cursor ? Number(params.cursor) : 0;
        // Force multi-page paging when page size > 2 so tests verify cursor pagination!
        const pageCap = Math.min(Number(params.limit) || 50, 2);
        const slice = all.slice(offset, offset + pageCap);
        const nextCursor = offset + slice.length < all.length ? String(offset + slice.length) : null;
        send({ id, result: { data: slice, nextCursor, backwardsCursor: null } });
        break;
      }

      case "thread/turns/list": {
        const rec = persisted.threads[params.threadId];
        if (!rec || !rec.turns.length) {
          send({ id, error: { code: -32601, message: "list_turns is not supported yet" } });
          return;
        }
        const turns = params.sortDirection === "asc" ? [...rec.turns] : [...rec.turns].reverse();
        const offset = params.cursor ? Number(params.cursor) : 0;
        const limit = Math.min(Number(params.limit) || 50, 2);
        const data = turns.slice(offset, offset + limit);
        const nextCursor = offset + data.length < turns.length ? String(offset + data.length) : null;
        send({ id, result: { data, nextCursor, backwardsCursor: null } });
        break;
      }

      case "thread/items/list": {
        const rec = persisted.threads[params.threadId];
        if (!rec || !rec.items.length) {
          send({ id, error: { code: -32601, message: "thread/items/list is not supported yet" } });
          return;
        }
        const items = params.sortDirection === "desc" ? [...rec.items].reverse() : [...rec.items];
        const offset = params.cursor ? Number(params.cursor) : 0;
        const limit = Math.min(Number(params.limit) || 50, 3);
        const data = items.slice(offset, offset + limit);
        const nextCursor = offset + data.length < items.length ? String(offset + data.length) : null;
        send({ id, result: { data, nextCursor, backwardsCursor: null } });
        break;
      }

      case "thread/name/set": {
        const rec = persisted.threads[params.threadId];
        if (!rec) {
          send({ id, error: { code: -32600, message: "Thread not found" } });
          return;
        }
        rec.thread.name = params.name;
        saveState();
        send({ id, result: {} });
        notify("thread/name/updated", { threadId: params.threadId, threadName: params.name });
        break;
      }

      case "thread/delete": {
        delete persisted.threads[params.threadId];
        saveState();
        send({ id, result: {} });
        notify("thread/deleted", { threadId: params.threadId });
        break;
      }

      case "thread/fork": {
        const orig = persisted.threads[params.threadId];
        if (!orig) {
          send({ id, error: { code: -32600, message: "Thread not found" } });
          return;
        }
        const forkedId = `thr_${String(persisted.nextThreadSeq++).padStart(4, "0")}`;
        const forkedThread = makeThreadObject(forkedId, {
          cwd: params.cwd || orig.thread.cwd,
          model: orig.thread.model,
          reasoningEffort: orig.thread.reasoningEffort,
          preview: orig.thread.preview,
          forkedFromId: params.threadId,
          createdAt: Math.floor(Date.now() / 1000),
          updatedAt: Math.floor(Date.now() / 1000),
        });
        let turns = [...orig.turns];
        let items = [...orig.items];
        if (params.lastTurnId) {
          const idx = turns.findIndex((t) => t.id === params.lastTurnId);
          if (idx >= 0) {
            turns = turns.slice(0, idx + 1);
            const keepIds = new Set(turns.map((t) => t.id));
            items = items.filter((entry) => keepIds.has(entry.turnId));
          }
        }
        persisted.threads[forkedId] = { thread: forkedThread, turns, items };
        saveState();
        send({
          id,
          result: {
            thread: forkedThread,
            model: forkedThread.model,
            modelProvider: forkedThread.modelProvider,
            cwd: forkedThread.cwd,
            approvalPolicy: "untrusted",
            sandbox: { type: "workspaceWrite" },
            reasoningEffort: forkedThread.reasoningEffort,
          },
        });
        notify("thread/started", { thread: forkedThread });
        break;
      }

      case "thread/unsubscribe": {
        send({ id, result: { status: "unsubscribed" } });
        break;
      }

      case "turn/start": {
        const turnId = `turn_${String(persisted.nextTurnSeq++).padStart(4, "0")}`;
        send({
          id,
          result: {
            turn: {
              id: turnId,
              rootTurnId: turnId,
              items: [],
              itemsView: "notLoaded",
              status: "inProgress",
              error: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
          },
        });
        setImmediate(() => {
          runScenarioTurn(params.threadId, turnId, params).catch((err) => {
            process.stderr.write(`fake-codex turn error: ${err.stack || err.message}\n`);
          });
        });
        break;
      }

      case "turn/steer": {
        const ctx = activeTurns.get(params.expectedTurnId);
        if (!ctx) {
          send({ id, error: { code: -32600, message: "No active turn matching expectedTurnId" } });
          return;
        }
        send({ id, result: { turnId: params.expectedTurnId } });
        if (ctx.steerWaiter) {
          const fn = ctx.steerWaiter;
          ctx.steerWaiter = null;
          fn(params.input || []);
        } else {
          ctx.pendingSteer = params.input || [];
        }
        break;
      }

      case "turn/interrupt": {
        const ctx = activeTurns.get(params.turnId);
        send({ id, result: {} });
        if (ctx) {
          ctx.interrupted = true;
          ctx.onInterrupt?.();
        }
        break;
      }

      default:
        send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
        break;
    }
  }
}

// Scripted fake ACP (Agent Client Protocol) child process for test/acp-driver.test.mjs.
// Exits 0 immediately when invoked without `--acp-agent`, because `node --test` runs every `.mjs` under `test/`.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

if (process.argv.includes("--acp-agent")) {
  runFakeAcpAgent();
}

function runFakeAcpAgent() {
  const legacyOnly = process.argv.includes("--legacy-only");
  const noImages = process.argv.includes("--no-images");
  const noFiles = process.argv.includes("--no-files");
  const stateArg = process.argv.find((a) => a.startsWith("--state-file="));
  const stateFile = stateArg ? stateArg.slice("--state-file=".length) : process.env.FAKE_ACP_STATE_FILE || "";

  const DEFAULT_MODEL = "gemini-4-neon";
  const DEFAULT_EFFORT = "high";
  const DEFAULT_MODE = "default";

  const COMMANDS = [
    { name: "goal", description: "Run until the specified goal is completely finished." },
    { name: "compact", description: "Compact the conversation history." },
    { name: "plan", description: "Plan carefully before executing a task." },
  ];

  function loadState() {
    if (!stateFile || !existsSync(stateFile)) {
      return {
        spawnCount: 0,
        pids: [],
        calls: [],
        authViolation: false,
        permissionOutcomes: [],
        sessions: {},
        nextSessionNum: 1,
      };
    }
    try {
      return JSON.parse(readFileSync(stateFile, "utf8"));
    } catch {
      return {
        spawnCount: 0,
        pids: [],
        calls: [],
        authViolation: false,
        permissionOutcomes: [],
        sessions: {},
        nextSessionNum: 1,
      };
    }
  }

  let saveSeq = 0;
  function saveState(state) {
    if (!stateFile) return;
    const tmp = `${stateFile}.${process.pid}.${++saveSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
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
  }

  const persisted = loadState();
  persisted.spawnCount += 1;
  persisted.pids.push(process.pid);
  saveState(persisted);

  // Per-process live session runtime state: intentionally resets model/effort/mode on load/resume like Antigravity.
  const openSessions = new Map(); // sessionId -> { model, effort, mode, activeTurn }
  const pendingClientRequests = new Map(); // reqId -> { resolve }
  let nextReqNum = 0;

  function recordCall(method, params) {
    persisted.calls.push({ pid: process.pid, method, params });
    saveState(persisted);
  }

  function send(frame) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  }

  function sendUpdate(sessionId, update) {
    send({ method: "session/update", params: { sessionId, update } });
  }

  function askClient(method, params) {
    const reqId = String(++nextReqNum); // string IDs ("1", "2", ...) as Antigravity sends
    return new Promise((resolveReq) => {
      pendingClientRequests.set(reqId, { resolve: resolveReq });
      send({ id: reqId, method, params });
    });
  }

  function buildModels(model, effort) {
    return {
      currentModelId: model.startsWith("orchestrator-") ? model : `${model}-${effort}`,
      availableModels: [
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
        { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
        { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
        { modelId: "orchestrator-pro", name: "Orchestrator Pro" },
      ],
    };
  }

  function buildModes(mode) {
    return {
      currentModeId: mode,
      availableModes: [
        { id: "default", name: "Default", description: "Ask before edits and commands." },
        { id: "accept-edits", name: "Accept edits", description: "Approve workspace file edits automatically." },
        { id: "plan", name: "Plan", description: "Plan before making changes." },
      ],
    };
  }

  function buildConfigOptions(rt) {
    if (legacyOnly) return undefined;
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: rt.model,
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          { value: "orchestrator-pro", name: "Orchestrator Pro" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: rt.effort,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: rt.mode,
        options: [
          { value: "default", name: "Default", description: "Ask before edits and commands." },
          { value: "accept-edits", name: "Accept edits", description: "Approve workspace file edits automatically." },
          { value: "plan", name: "Plan", description: "Plan before making changes." },
        ],
      },
    ];
  }

  function sessionSetupPayload(sessionId, rt) {
    return {
      sessionId,
      models: buildModels(rt.model, rt.effort),
      modes: buildModes(rt.mode),
      ...(legacyOnly ? {} : { configOptions: buildConfigOptions(rt) }),
    };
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

  function onLine(line) {
    const msg = JSON.parse(line);

    // Client response to an agent→client request (`session/request_permission`, `elicitation/create`).
    if (msg.method === undefined && msg.id !== undefined) {
      const waiter = pendingClientRequests.get(String(msg.id));
      if (waiter) {
        pendingClientRequests.delete(String(msg.id));
        waiter.resolve(msg.result);
      }
      return;
    }

    // Client→agent notification (`session/cancel`).
    if (msg.id === undefined || msg.id === null) {
      recordCall(msg.method, msg.params);
      if (msg.method === "session/cancel") {
        const rt = openSessions.get(msg.params?.sessionId);
        if (rt?.activeTurn) rt.activeTurn.cancel();
      }
      return;
    }

    handleRequest(msg.id, msg.method, msg.params || {});
  }

  async function handleRequest(id, method, params) {
    recordCall(method, params);

    if (method === "authenticate" || method === "logout") {
      persisted.authViolation = true;
      saveState(persisted);
      send({ id, error: { code: -32600, message: `${method} must never be called` } });
      return;
    }

    if (method === "initialize") {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            load_session: true,
            promptCapabilities: {
              image: !noImages,
              audio: true,
              embeddedContext: !noFiles,
            },
            sessionCapabilities: {
              resume: {},
              close: {},
              load: {},
              list: {},
              additionalDirectories: {},
              fork: {},
            },
            session_capabilities: {
              resume: {},
              close: {},
              load: {},
              list: {},
              additionalDirectories: {},
              fork: {},
            },
            mcpCapabilities: { http: true },
            auth: { logout: {} },
          },
          agentInfo: { name: "Example ACP Server", version: "1.5.30" },
          authMethods: [{ id: "oauth-example", name: "Example Login", description: "Sign in" }],
        },
      });
      return;
    }

    if (method === "session/new") {
      const sessionId = `sess-acp-${persisted.nextSessionNum++}`;
      const rt = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, mode: DEFAULT_MODE, activeTurn: null };
      openSessions.set(sessionId, rt);
      persisted.sessions[sessionId] = {
        sessionId,
        cwd: params.cwd,
        title: "",
        updatedAt: new Date().toISOString(),
        prompted: false,
        turns: [],
      };
      saveState(persisted);

      send({ id, result: sessionSetupPayload(sessionId, rt) });
      setImmediate(() => {
        sendUpdate(sessionId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
        sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
      });
      return;
    }

    if (method === "session/list") {
      // Deliberately ignore `params.cwd` and return unsorted entries (excluding unprompted sessions),
      // reproducing Antigravity's exact `session/list` behaviour.
      const all = Object.values(persisted.sessions)
        .filter((s) => s.prompted)
        .map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: s.title || "Untitled",
          updatedAt: s.updatedAt,
        }))
        .reverse();
      send({ id, result: { sessions: all } });
      return;
    }

    if (method === "session/load") {
      const rec = persisted.sessions[params.sessionId];
      if (!rec) {
        send({ id, error: { code: -32603, message: `Failed to load session ${params.sessionId}` } });
        return;
      }
      // Reset runtime config to defaults on load, as Antigravity does.
      const rt = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, mode: DEFAULT_MODE, activeTurn: null };
      openSessions.set(rec.sessionId, rt);

      // Replay history BEFORE answering `session/load`.
      for (const turn of rec.turns) {
        for (const block of turn.promptBlocks || []) {
          sendUpdate(rec.sessionId, { sessionUpdate: "user_message_chunk", content: block });
        }
        for (const up of turn.replayUpdates || []) {
          sendUpdate(rec.sessionId, up);
        }
      }

      send({ id, result: sessionSetupPayload(rec.sessionId, rt) });
      setImmediate(() => {
        sendUpdate(rec.sessionId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
        sendUpdate(rec.sessionId, { sessionUpdate: "usage_update", used: 4096, size: 1_048_576 });
        if (rec.title) {
          sendUpdate(rec.sessionId, { sessionUpdate: "session_info_update", title: rec.title });
        }
      });
      return;
    }

    if (method === "session/resume") {
      const rec = persisted.sessions[params.sessionId];
      if (!rec) {
        send({ id, error: { code: -32002, message: `Session not found: ${params.sessionId}` } });
        return;
      }
      // Reset runtime config to defaults on resume, without replaying history.
      const rt = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, mode: DEFAULT_MODE, activeTurn: null };
      openSessions.set(rec.sessionId, rt);
      send({ id, result: sessionSetupPayload(rec.sessionId, rt) });
      setImmediate(() => {
        sendUpdate(rec.sessionId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
        if (rec.title) {
          sendUpdate(rec.sessionId, { sessionUpdate: "session_info_update", title: rec.title });
        }
      });
      return;
    }

    if (method === "session/close") {
      openSessions.delete(params.sessionId);
      send({ id, result: {} });
      return;
    }

    if (method === "session/set_config_option") {
      const rt = openSessions.get(params.sessionId);
      if (!rt) {
        send({ id, error: { code: -32002, message: `Session not open: ${params.sessionId}` } });
        return;
      }
      const prevMode = rt.mode;
      if (params.configId === "model") rt.model = String(params.value);
      else if (params.configId === "thought_level") rt.effort = String(params.value);
      else if (params.configId === "mode") rt.mode = String(params.value);
      else {
        send({ id, error: { code: -32602, message: `Unknown config option: ${params.configId}` } });
        return;
      }
      const configOptions = buildConfigOptions(rt);
      send({ id, result: { configOptions } });
      setImmediate(() => {
        sendUpdate(params.sessionId, { sessionUpdate: "config_option_update", configOptions });
        sendUpdate(params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
        if (rt.mode !== prevMode) {
          sendUpdate(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: rt.mode });
        }
      });
      return;
    }

    if (method === "session/set_model") {
      const rt = openSessions.get(params.sessionId);
      if (!rt) {
        send({ id, error: { code: -32002, message: `Session not open: ${params.sessionId}` } });
        return;
      }
      rt.model = String(params.modelId);
      send({ id, result: {} });
      return;
    }

    if (method === "session/set_mode") {
      const rt = openSessions.get(params.sessionId);
      if (!rt) {
        send({ id, error: { code: -32002, message: `Session not open: ${params.sessionId}` } });
        return;
      }
      const prevMode = rt.mode;
      rt.mode = String(params.modeId);
      send({ id, result: {} });
      if (rt.mode !== prevMode) {
        setImmediate(() => {
          sendUpdate(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: rt.mode });
        });
      }
      return;
    }

    if (method === "session/prompt") {
      await runPromptTurn(id, params);
      return;
    }

    // Unsupported methods (`session/set_title`, `session/delete`, etc.)
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  async function runPromptTurn(rpcId, params) {
    const sessionId = params.sessionId;
    const rt = openSessions.get(sessionId);
    const rec = persisted.sessions[sessionId];
    if (!rt || !rec) {
      send({ id: rpcId, error: { code: -32002, message: `Session not found: ${sessionId}` } });
      return;
    }

    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");

    if (text.includes("crash-now")) {
      process.stderr.write("fatal: simulated agent crash\n");
      process.exit(2);
    }

    rec.prompted = true;
    rec.updatedAt = new Date().toISOString();
    const replayUpdates = [];

    let cancelled = false;
    const cancelListeners = [];
    rt.activeTurn = {
      cancel() {
        cancelled = true;
        for (const fn of cancelListeners.splice(0)) fn();
      },
    };

    try {
      // Scenario 1: Cancel while awaiting permission or hanging mid-turn.
      if (text.includes("approval-for-cancel") || text.includes("hang-for-cancel")) {
        const callId = "call_cancel_1";
        sendUpdate(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing long command..." },
          messageId: "step-cancel-1",
        });
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          name: "run_command",
          kind: "execute",
          status: "in_progress",
          title: "sleep 30",
          rawInput: { CommandLine: "sleep 30", toolSummary: "Long wait" },
        });

        if (text.includes("approval-for-cancel")) {
          sendUpdate(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            name: "run_command",
            kind: "execute",
            status: "pending",
            title: "sleep 30",
            rawInput: { CommandLine: "sleep 30", toolSummary: "Long wait" },
          });
          const permRes = await askClient("session/request_permission", {
            sessionId,
            toolCall: {
              sessionUpdate: "tool_call",
              toolCallId: callId,
              name: "run_command",
              kind: "execute",
              status: "pending",
              title: "sleep 30",
              rawInput: { CommandLine: "sleep 30", toolSummary: "Long wait" },
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          persisted.permissionOutcomes.push(permRes?.outcome);
          saveState(persisted);
        }

        if (!cancelled) {
          await new Promise((resolveCancel) => cancelListeners.push(resolveCancel));
        }
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          name: "run_command",
          kind: "execute",
          status: "failed",
          title: "sleep 30",
          rawInput: { CommandLine: "sleep 30", toolSummary: "Long wait" },
        });
        send({ id: rpcId, result: { stopReason: "cancelled" } });
        return;
      }

      // Scenario 2: File write + shell command requiring approval (modeled on run3-prompt / run4-reload).
      if (text.includes("run-workflow-turn")) {
        if (!rec.title) {
          rec.title = "Example File And Shell Turn";
          sendUpdate(sessionId, { sessionUpdate: "session_info_update", title: rec.title });
        }
        const targetPath = `${rec.cwd}/hello.txt`;
        const writeCallId = `call_write_${rec.turns.length + 1}`;
        const cmdCallId = `call_cmd_${rec.turns.length + 1}`;

        sendUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: writeCallId,
          name: "write_file",
          args: { Content: "hello\n", Overwrite: true, Path: targetPath },
          status: "in_progress",
          kind: "edit",
          title: "File hello.txt",
          locations: [{ path: targetPath }],
          rawInput: { Content: "hello\n", Overwrite: true, Path: targetPath },
        });
        const finalWrite = {
          sessionUpdate: "tool_call",
          toolCallId: writeCallId,
          name: "write_file",
          args: { Content: "hello\n", Overwrite: true, Path: targetPath },
          status: "completed",
          kind: "edit",
          title: "File hello.txt",
          locations: [{ path: targetPath }],
          rawInput: { Content: "hello\n", Overwrite: true, Path: targetPath },
          rawOutput: {},
          content: [{ type: "diff", path: targetPath, newText: "hello\n" }],
        };
        sendUpdate(sessionId, { ...finalWrite, sessionUpdate: "tool_call_update" });
        replayUpdates.push(finalWrite);

        sendUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: cmdCallId,
          name: "run_command",
          args: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
          status: "in_progress",
          kind: "execute",
          title: "cat hello.txt",
          rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
        });
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: cmdCallId,
          name: "run_command",
          args: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
          status: "pending",
          kind: "execute",
          title: "cat hello.txt",
          rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
        });

        const permRes = await askClient("session/request_permission", {
          sessionId,
          toolCall: {
            sessionUpdate: "tool_call",
            toolCallId: cmdCallId,
            name: "run_command",
            args: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
            status: "pending",
            kind: "execute",
            title: "cat hello.txt",
            rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        persisted.permissionOutcomes.push(permRes?.outcome);

        const allowed = permRes?.outcome?.outcome === "selected" && permRes?.outcome?.optionId === "allow";
        let replyText;
        if (allowed) {
          sendUpdate(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: cmdCallId,
            name: "run_command",
            status: "in_progress",
            kind: "execute",
            title: "cat hello.txt",
            rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
          });
          const ptyOut = "Command exited with code 0.\n\nCommand output:\nhello\r\n";
          const finalCmd = {
            sessionUpdate: "tool_call",
            toolCallId: cmdCallId,
            name: "run_command",
            status: "completed",
            kind: "execute",
            title: "cat hello.txt",
            rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
            rawOutput: { output: ptyOut, exit_code: 0 },
            content: [{ type: "content", content: { type: "text", text: ptyOut } }],
          };
          sendUpdate(sessionId, { ...finalCmd, sessionUpdate: "tool_call_update" });
          replayUpdates.push(finalCmd);
          replyText = "done";
        } else {
          const finalCmd = {
            sessionUpdate: "tool_call",
            toolCallId: cmdCallId,
            name: "run_command",
            status: "failed",
            kind: "execute",
            title: "cat hello.txt",
            rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt" },
            content: [{ type: "content", content: { type: "text", text: "Command rejected" } }],
          };
          sendUpdate(sessionId, { ...finalCmd, sessionUpdate: "tool_call_update" });
          replayUpdates.push(finalCmd);
          replyText = "skipped";
        }

        const msgChunk = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText },
          messageId: `step-done-${rec.turns.length + 1}`,
        };
        sendUpdate(sessionId, msgChunk);
        replayUpdates.push(msgChunk);

        sendUpdate(sessionId, {
          sessionUpdate: "usage_update",
          used: 10_239,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 1200,
                outputTokens: 140,
                cachedReadTokens: 800,
                cachedWriteTokens: 0,
                thoughtTokens: 45,
                totalTokens: 2140,
              },
            },
          },
        });

        rec.turns.push({ promptBlocks: blocks, replayUpdates });
        saveState(persisted);
        send({
          id: rpcId,
          result: {
            stopReason: "end_turn",
            usage: {
              inputTokens: 1200,
              outputTokens: 140,
              cachedReadTokens: 800,
              cachedWriteTokens: 0,
              thoughtTokens: 45,
              totalTokens: 2140,
            },
          },
        });
        return;
      }

      // Scenario 3: Full tool-mapping showcase (`read_file`, `edit_file` single & JSON-string MultiEdit,
      // `search_web`, `update_steps`, `manage_task`, and generic ACP kinds).
      if (text.includes("all-tools-turn")) {
        const bigBefore = `${"const header = 1;\n".repeat(400)}const value = "old";\n`;
        const bigAfter = `${"const header = 1;\n".repeat(400)}const value = "new";\n`;
        const fileA = `${rec.cwd}/src/app.js`;

        const toolCalls = [
          {
            toolCallId: "call_steps_1",
            name: "update_steps",
            kind: "other",
            status: "completed",
            title: "Run update_steps",
            rawInput: {
              steps: JSON.stringify([
                { title: "Inspect module", status: "done" },
                { title: "Apply targeted edit", status: "in_progress" },
                { title: "Verify output", status: "pending" },
              ]),
            },
          },
          {
            toolCallId: "call_read_1",
            name: "read_file",
            kind: "read",
            status: "completed",
            title: "File src/app.js",
            locations: [{ path: fileA }],
            rawInput: { Path: fileA, StartLine: 10, EndLine: 19 },
            content: [{ type: "content", content: { type: "text", text: "Showing lines 10-19 of 401\nconst header = 1;" } }],
          },
          {
            toolCallId: "call_edit_single",
            name: "edit_file",
            kind: "edit",
            status: "completed",
            title: "File src/app.js",
            locations: [{ path: fileA }],
            rawInput: {
              Path: fileA,
              Target: 'const value = "old";',
              Replacement: 'const value = "new";',
            },
            content: [{ type: "diff", path: fileA, oldText: bigBefore, newText: bigAfter }],
          },
          {
            toolCallId: "call_edit_multi",
            name: "edit_file",
            kind: "edit",
            status: "completed",
            title: "File src/app.js",
            locations: [{ path: fileA }],
            rawInput: {
              Path: fileA,
              Edits: JSON.stringify([
                { Target: "a = 1", Replacement: "a = 2" },
                { Target: "b = 3", Replacement: "b = 4" },
              ]),
            },
            content: [{ type: "diff", path: fileA, oldText: bigBefore, newText: bigAfter }],
          },
          {
            toolCallId: "call_web_1",
            name: "search_web",
            kind: "search",
            status: "completed",
            title: "ACP specification",
            rawInput: { query: "Agent Client Protocol v1" },
          },
          {
            toolCallId: "call_task_1",
            name: "manage_task",
            kind: "other",
            status: "completed",
            title: "Run manage_task",
            rawInput: { Action: "list" },
          },
          {
            toolCallId: "call_generic_search",
            name: "custom_finder",
            kind: "search",
            status: "completed",
            title: "TODO",
            locations: [{ path: rec.cwd }],
            rawInput: { pattern: "TODO", glob: "*.js" },
            content: [{ type: "content", content: { type: "text", text: "src/app.js:12: // TODO" } }],
          },
          {
            toolCallId: "call_generic_fetch",
            name: "custom_http",
            kind: "fetch",
            status: "completed",
            title: "https://example.com/docs",
            rawInput: { url: "https://example.com/docs" },
            content: [{ type: "content", content: { type: "text", text: "# Example Docs" } }],
          },
          {
            toolCallId: "call_failed_cmd",
            name: "run_command",
            kind: "execute",
            status: "completed",
            title: "false",
            rawInput: { CommandLine: "false", toolSummary: "Failing command" },
            rawOutput: { output: "Command exited with code 2.\r\n\r\nCommand output:\r\nboom\r\n", exit_code: 2 },
            content: [{ type: "content", content: { type: "text", text: "Command exited with code 2.\r\n\r\nCommand output:\r\nboom\r\n" } }],
          },
          {
            toolCallId: "call_generic_write",
            name: "custom_create",
            kind: "edit",
            status: "completed",
            title: "new.txt",
            content: [{ type: "diff", path: `${rec.cwd}/new.txt`, newText: "created\n" }],
          },
          {
            toolCallId: "call_generic_edit",
            name: "custom_patch",
            kind: "edit",
            status: "completed",
            title: "edit.txt",
            content: [{ type: "diff", path: `${rec.cwd}/edit.txt`, oldText: "before\n", newText: "after\n" }],
          },
        ];

        for (const tc of toolCalls) {
          const item = { sessionUpdate: "tool_call", ...tc };
          sendUpdate(sessionId, item);
          replayUpdates.push(item);
        }

        const msg = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Tools verified." },
          messageId: "step-tools-final",
        };
        sendUpdate(sessionId, msg);
        replayUpdates.push(msg);

        rec.turns.push({ promptBlocks: blocks, replayUpdates });
        saveState(persisted);
        send({ id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 20 } } });
        return;
      }

      // Scenario 4: Elicitation form (`elicitation/create`).
      if (text.includes("ask-elicitation")) {
        const formRes = await askClient("elicitation/create", {
          sessionId,
          mode: "form",
          message: "Choose target environment",
          requestedSchema: {
            type: "object",
            required: ["env"],
            properties: {
              env: { type: "string", title: "Environment", enum: ["staging", "production"] },
            },
          },
        });
        const summary = formRes?.action === "accept" ? `Selected: ${formRes.content?.env}` : `Action: ${formRes?.action}`;
        const chunk = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: summary },
          messageId: "step-elicit-1",
        };
        sendUpdate(sessionId, chunk);
        replayUpdates.push(chunk);
        rec.turns.push({ promptBlocks: blocks, replayUpdates });
        saveState(persisted);
        send({ id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 10 } } });
        return;
      }

      // Scenario 5: Prompt block inspection (`image`, `resource`, `text`).
      if (text.includes("check-blocks")) {
        const summary = JSON.stringify(
          blocks.map((b) => ({
            type: b.type,
            mimeType: b.mimeType || b.resource?.mimeType || null,
            hasData: Boolean(b.data || b.resource?.blob),
            resourceText: b.resource?.text || null,
            uri: b.resource?.uri || null,
            text: b.text || null,
          })),
        );
        const chunk = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: summary },
          messageId: "step-blocks-1",
        };
        sendUpdate(sessionId, chunk);
        replayUpdates.push(chunk);
        rec.turns.push({ promptBlocks: blocks, replayUpdates });
        saveState(persisted);
        send({ id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 15 } } });
        return;
      }

      // Scenario 6: Background wakeup arriving BETWEEN prompts (after `session/prompt` returns).
      if (text.includes("schedule-background-wakeup")) {
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background watcher started." },
          messageId: "step-bg-init",
        });
        send({ id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });

        setTimeout(async () => {
          sendUpdate(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_1",
            name: "run_command",
            kind: "execute",
            status: "pending",
            title: "echo wakeup",
            rawInput: { CommandLine: "echo wakeup", toolSummary: "Background check" },
          });
          const perm = await askClient("session/request_permission", {
            sessionId,
            toolCall: {
              sessionUpdate: "tool_call",
              toolCallId: "call_bg_1",
              name: "run_command",
              kind: "execute",
              status: "pending",
              title: "echo wakeup",
              rawInput: { CommandLine: "echo wakeup", toolSummary: "Background check" },
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          if (perm?.outcome?.optionId === "allow") {
            sendUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_1",
              name: "run_command",
              kind: "execute",
              status: "completed",
              title: "echo wakeup",
              rawInput: { CommandLine: "echo wakeup", toolSummary: "Background check" },
              rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nwakeup\r\n", exit_code: 0 },
              content: [{ type: "content", content: { type: "text", text: "Command exited with code 0.\n\nCommand output:\nwakeup\r\n" } }],
            });
            sendUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Background check finished." },
              messageId: "step-bg-done",
            });
          }
        }, 25).unref?.();
        return;
      }

      // Default scenario: multi-chunk streamed thinking + reply + optional config echo.
      if (!rec.title) {
        rec.title = "Example Streamed Conversation";
        sendUpdate(sessionId, { sessionUpdate: "session_info_update", title: rec.title });
      }
      const stepId = `step-${rec.turns.length + 1}`;
      const thoughts = ["Analyzing request... ", "Formulating answer."];
      for (const piece of thoughts) {
        sendUpdate(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: piece },
          messageId: stepId,
        });
      }
      replayUpdates.push({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: thoughts.join("") },
        messageId: stepId,
      });

      const replyChunks = text.includes("echo-config")
        ? [`config=${rt.model}/${rt.effort}/${rt.mode}`]
        : ["سلام! ", "Here is the ", "streamed reply."];
      if (text.includes("dynamic-catalog-update") && !legacyOnly) {
        const updatedConfig = buildConfigOptions(rt);
        updatedConfig[0].options.push({ value: "gemini-4-carbon", name: "Gemini 4 Carbon" });
        sendUpdate(sessionId, { sessionUpdate: "config_option_update", configOptions: updatedConfig });
        sendUpdate(sessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: [...COMMANDS, { name: "review", description: "Review pending changes." }],
        });
      }
      for (const piece of replyChunks) {
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: piece },
          messageId: stepId,
        });
      }
      replayUpdates.push({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: replyChunks.join("") },
        messageId: stepId,
      });

      sendUpdate(sessionId, {
        sessionUpdate: "usage_update",
        used: 2048,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 420,
              outputTokens: 55,
              cachedReadTokens: 100,
              cachedWriteTokens: 0,
              thoughtTokens: 20,
              totalTokens: 575,
            },
          },
        },
      });

      rec.turns.push({ promptBlocks: blocks, replayUpdates });
      saveState(persisted);
      send({
        id: rpcId,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 420,
            outputTokens: 55,
            cachedReadTokens: 100,
            cachedWriteTokens: 0,
            thoughtTokens: 20,
            totalTokens: 575,
          },
        },
      });
    } finally {
      rt.activeTurn = null;
    }
  }
}

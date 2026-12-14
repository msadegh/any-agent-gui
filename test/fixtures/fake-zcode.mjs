// Scripted ZCode (`zcode app-server --stdio`) protocol child process for unit tests.
// Exits 0 immediately unless `--zcode-fake` (or `--version`) is passed, because `node --test`
// discovers and executes every `.mjs` file under `test/`.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import zlib from "node:zlib";

if (process.argv.includes("--version")) {
  process.stdout.write("zcode-fake 0.4.0-test\n");
  process.exit(0);
}

if (process.argv.includes("--zcode-fake")) {
  runFakeZcode();
}

function computeCrc32Hex(buf) {
  if (typeof zlib.crc32 === "function") {
    return (zlib.crc32(buf) >>> 0).toString(16).padStart(8, "0");
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

function runFakeZcode() {
  const stateFile = process.env.FAKE_ZCODE_STATE_FILE || "";
  const WINDOW_SIZE = 60;

  const AVAILABLE_MODELS = [
    {
      id: "model-alpha",
      label: "Model Alpha",
      providerLabel: "Example Provider",
      ref: { providerId: "example-provider", modelId: "model-alpha" },
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      reasoning: {
        defaultLevel: "medium",
        levels: [
          { value: "disabled", label: "Off" },
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
      },
      properties: {
        inputFormat: { supportsImage: true, supportsPdf: true },
      },
    },
    {
      id: "model-beta",
      label: "Model Beta",
      providerLabel: "Alt Provider",
      ref: { providerId: "alt-provider", modelId: "model-beta" },
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      reasoning: {
        defaultLevel: "high",
        levels: ["low", "high", "max"],
      },
      properties: {
        inputFormat: { supportsImage: true, supportsPdf: false },
      },
    },
  ];

  const EXPECTED_PREFS_KEYS = [
    "nativeSearchEnhancementsEnabled",
    "toolSearchMode",
    "totalTokensReminderEnabled",
    "agentAlwaysBackgroundEnabled",
    "memoryEnabled",
    "askUserQuestionAutoResolutionEnabled",
    "modelContextBudgetStrategy",
  ];

  function loadState() {
    if (stateFile && existsSync(stateFile)) {
      try {
        return JSON.parse(readFileSync(stateFile, "utf8"));
      } catch {
        // fall through
      }
    }
    return {
      spawns: [],
      protocolErrors: [],
      reverseChecks: {
        prefsReplies: [],
        languageReplies: [],
        unknownMethodErrors: [],
        prematureInteractionResponses: [],
      },
      recordedCommands: [],
      recordedReads: [],
      resyncCalls: [],
      rowsRangeCalls: [],
      openDraftIds: [],
      simulateStaleCasCount: Number(process.env.FAKE_ZCODE_STALE_CAS || 0),
      sessions: {},
    };
  }

  let saveSeq = 0;
  function saveState() {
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

  const state = loadState();
  state.spawns.push({
    pid: process.pid,
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    startedAt: Date.now(),
  });
  saveState();

  // In-memory runtime state for this child process.
  const memoryDrafts = new Map(); // sessionId -> transient session object (not persisted!)
  const liveSessions = new Map(); // sessionId -> runtime wrapper around persisted or draft session
  const subscriptionsByConnTopic = new Map(); // `${connectionId}\0${topic}` -> sub
  const subscriptionsById = new Map(); // subscriptionId -> sub
  const stagedUploads = new Map(); // uploadId -> { fileName, mime, totalBytes, totalChunks, checksum, chunks }
  const committedAttachments = new Map(); // ref -> { ref, fileName, mime, bytes, dataBase64 }
  const pendingClientCalls = new Map(); // serverReqId -> { resolve, timer, kind, active }
  const activeTurns = new Map(); // sessionId -> controller for ongoing turn

  let subSeqCounter = 0;
  let serverReqCounter = 0;
  let frameIdCounter = 0;

  function send(frame) {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  function sendError(id, code, message) {
    send({ id, error: { code, message } });
  }

  function sendResult(id, result) {
    send({ id, result });
  }

  function askClient(method, params, { expectUnanswered = false, timeoutMs = 4_000 } = {}) {
    const reqId = `server-${++serverReqCounter}`;
    if (expectUnanswered) {
      const record = { kind: method, active: true, requestId: params?.requestId };
      pendingClientCalls.set(reqId, {
        ...record,
        onReply: (reply) => {
          if (record.active) {
            state.reverseChecks.prematureInteractionResponses.push({ method, reply });
            saveState();
          }
        },
      });
      send({ id: reqId, method, params });
      return () => {
        record.active = false;
        pendingClientCalls.delete(reqId);
      };
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingClientCalls.delete(reqId);
        reject(new Error(`Reverse request ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      pendingClientCalls.set(reqId, {
        kind: method,
        active: true,
        onReply: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      });
      send({ id: reqId, method, params });
    });
  }

  function defaultSessionConfig(overrides = {}) {
    const provider = overrides.provider || "example-provider";
    const model = overrides.model || "model-alpha";
    const modelDef =
      AVAILABLE_MODELS.find((m) => m.ref.providerId === provider && m.ref.modelId === model) ||
      AVAILABLE_MODELS[0];
    const thoughtLevels = (modelDef.reasoning?.levels || []).map((l) =>
      typeof l === "string" ? l : l.value,
    );
    const thought =
      overrides.thought !== undefined && overrides.thought !== ""
        ? overrides.thought
        : modelDef.reasoning?.defaultLevel || "medium";
    const mode = overrides.mode || "build";
    return {
      provider,
      model,
      thought,
      thoughtLevels,
      mode,
    };
  }

  function createSessionRecord(sessionId, workspacePath, configOverrides = {}, persistence = "deferred") {
    const now = Date.now();
    return {
      sessionId,
      workspacePath,
      persistence,
      sessionKind: "normal",
      title: "New conversation",
      titleSource: "default",
      createdAt: now,
      updatedAt: now,
      revision: 1,
      logEpoch: `epoch_${randomUUID().slice(0, 8)}`,
      nextRowId: 1,
      rows: [],
      config: defaultSessionConfig(configOverrides),
      durableUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      cumulativeUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      contextWindow: {
        usedTokens: 0,
        maxTokens: 200_000,
        autoCompactThresholdTokens: 160_000,
        breakdown: [],
        cache: {
          totalInputTokens: 0,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
        },
      },
      latestFileChanges: null,
      control: {
        phase: "idle",
        activeWorks: [],
        lastError: null,
      },
      pendingInteractions: [],
      backgroundWorks: [],
      subagents: { running: [] },
      sessionAllowedTools: [],
    };
  }

  function ensureRuntimeWrapper(record) {
    let wrapper = liveSessions.get(record.sessionId);
    if (!wrapper) {
      wrapper = {
        record,
        seq: 0,
        deltaLog: [], // { fromSeq, toSeq, deltas }
        prefsChecked: false,
      };
      liveSessions.set(record.sessionId, wrapper);
    } else {
      wrapper.record = record;
    }
    return wrapper;
  }

  function getSessionWrapper(sessionId) {
    if (liveSessions.has(sessionId)) return liveSessions.get(sessionId);
    if (memoryDrafts.has(sessionId)) return ensureRuntimeWrapper(memoryDrafts.get(sessionId));
    const persisted = state.sessions[sessionId];
    if (!persisted) return null;
    // Cold load from persisted state: cumulative in-process usage starts at 0, just like real ZCode!
    const hydrated = structuredClone(persisted);
    hydrated.cumulativeUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    hydrated.control = hydrated.control || { phase: "idle", activeWorks: [], lastError: null };
    hydrated.pendingInteractions = [];
    hydrated.backgroundWorks = [];
    hydrated.subagents = { running: [] };
    return ensureRuntimeWrapper(hydrated);
  }

  function persistRecord(record) {
    if (record.persistence !== "immediate") return;
    memoryDrafts.delete(record.sessionId);
    state.openDraftIds = [...memoryDrafts.keys()];
    const toStore = structuredClone(record);
    delete toStore.cumulativeUsage;
    delete toStore.pendingInteractions;
    delete toStore.backgroundWorks;
    delete toStore.subagents;
    state.sessions[record.sessionId] = toStore;
    saveState();
  }

  function buildSnapshot(wrapper) {
    const rec = wrapper.record;
    const allRows = rec.rows;
    const windowRows = allRows.slice(-WINDOW_SIZE);
    return {
      sessionId: rec.sessionId,
      logEpoch: rec.logEpoch,
      revision: rec.revision,
      meta: {
        title: rec.title,
        titleSource: rec.titleSource,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      },
      config: structuredClone(rec.config),
      control: structuredClone(rec.control),
      rows: {
        firstRowId: allRows.length ? allRows[0].rowId : null,
        lastRowId: allRows.length ? allRows[allRows.length - 1].rowId : null,
        totalKnownRows: allRows.length,
        window: structuredClone(windowRows),
      },
      pendingInteractions: structuredClone(rec.pendingInteractions || []),
      backgroundWorks: structuredClone(rec.backgroundWorks || []),
      subagents: structuredClone(rec.subagents || { running: [] }),
      usage: {
        cumulative: structuredClone(rec.cumulativeUsage),
        contextWindow: structuredClone(rec.contextWindow),
      },
      latestFileChanges: structuredClone(rec.latestFileChanges),
    };
  }

  function sendLogicalFrame(sub, logicalFrame, { fragmented = false } = {}) {
    if (!fragmented) {
      send({
        method: "v4/conversation/frame",
        params: {
          kind: "complete",
          topic: sub.topic,
          subscriptionId: sub.subscriptionId,
          frame: logicalFrame,
        },
      });
      return;
    }

    const rawBytes = Buffer.from(JSON.stringify(logicalFrame), "utf8");
    const checksum = computeCrc32Hex(rawBytes);
    const logicalFrameId = `lf_${++frameIdCounter}`;
    const partSize = Math.max(1, Math.ceil(rawBytes.length / 3));
    const parts = [];
    for (let offset = 0; offset < rawBytes.length; offset += partSize) {
      parts.push(rawBytes.subarray(offset, Math.min(rawBytes.length, offset + partSize)));
    }
    // Emit out of order (1, 0, 2) when 3 parts exist to exercise index-based reassembly.
    const order = parts.length === 3 ? [1, 0, 2] : parts.map((_, i) => i);
    for (const idx of order) {
      send({
        method: "v4/conversation/frame",
        params: {
          kind: "fragment",
          topic: sub.topic,
          subscriptionId: sub.subscriptionId,
          logicalFrameId,
          fragmentIndex: idx,
          fragmentCount: parts.length,
          logicalBytes: rawBytes.length,
          checksum: { algorithm: "crc32", value: checksum },
          dataBase64: parts[idx].toString("base64"),
        },
      });
    }
  }

  function emitDeltas(wrapper, deltas, { fragmented = false, dropWire = false } = {}) {
    const fromSeq = wrapper.seq;
    const toSeq = wrapper.seq + 1;
    wrapper.seq = toSeq;
    wrapper.record.updatedAt = Date.now();
    wrapper.deltaLog.push({ fromSeq, toSeq, deltas: structuredClone(deltas) });
    persistRecord(wrapper.record);

    if (dropWire) return; // Simulates a missed delta frame so the next frame triggers gap resync!

    const topic = `conversation/${wrapper.record.sessionId}`;
    for (const sub of subscriptionsById.values()) {
      if (sub.topic !== topic) continue;
      const frame = {
        topic,
        subscriptionId: sub.subscriptionId,
        logEpoch: wrapper.record.logEpoch,
        fromSeq,
        toSeq,
        payload: {
          kind: "deltas",
          deltas: structuredClone(deltas),
        },
      };
      sendLogicalFrame(sub, frame, { fragmented });
    }
  }

  async function runReverseProbesOnce(wrapper) {
    if (wrapper.prefsChecked) return;
    wrapper.prefsChecked = true;
    const workspace = {
      workspacePath: wrapper.record.workspacePath,
      workspaceKey: wrapper.record.workspacePath,
    };

    const prefsReply = await askClient("session/requestRuntimePreferences", {
      sessionId: wrapper.record.sessionId,
      workspace,
    });
    const prefs = prefsReply?.result;
    const keysOk =
      prefs &&
      typeof prefs === "object" &&
      Object.keys(prefs).length === EXPECTED_PREFS_KEYS.length &&
      EXPECTED_PREFS_KEYS.every((k) => Object.hasOwn(prefs, k));
    state.reverseChecks.prefsReplies.push({
      ok: Boolean(
        keysOk &&
          prefs.askUserQuestionAutoResolutionEnabled === false &&
          prefs.agentAlwaysBackgroundEnabled === false,
      ),
      prefs,
    });

    const langReply = await askClient("session/readReplyLanguage", { workspace });
    state.reverseChecks.languageReplies.push(langReply?.result ?? null);

    const unknownReply = await askClient("desktop/unhandledProbe", { probe: true });
    state.reverseChecks.unknownMethodErrors.push(unknownReply?.error ?? null);
    saveState();

    if (!keysOk || prefs.askUserQuestionAutoResolutionEnabled !== false || prefs.agentAlwaysBackgroundEnabled !== false) {
      throw new Error("Invalid session/requestRuntimePreferences response");
    }
  }

  function appendRow(wrapper, rowProps, opts) {
    const row = {
      rowId: wrapper.record.nextRowId++,
      createdAt: Date.now(),
      ...rowProps,
    };
    wrapper.record.rows.push(row);
    emitDeltas(wrapper, [{ op: "row.appended", row }], opts);
    return row;
  }

  function upsertRow(wrapper, row, opts) {
    const idx = wrapper.record.rows.findIndex((r) => r.rowId === row.rowId);
    if (idx >= 0) wrapper.record.rows[idx] = structuredClone(row);
    else wrapper.record.rows.push(structuredClone(row));
    emitDeltas(wrapper, [{ op: "row.upserted", row }], opts);
  }

  function deltaRowText(wrapper, row, path, append, opts) {
    if (path === "output.text") {
      row.output = { ...(row.output || {}), text: String(row.output?.text || "") + append };
    } else {
      row[path] = String(row[path] || "") + append;
    }
    const idx = wrapper.record.rows.findIndex((r) => r.rowId === row.rowId);
    if (idx >= 0) wrapper.record.rows[idx] = structuredClone(row);
    emitDeltas(wrapper, [{ op: "row.delta", rowId: row.rowId, path, append }], opts);
  }

  function updateSessionState(wrapper, patch) {
    Object.assign(wrapper.record, structuredClone(patch));
    const snapPatch = {};
    if (patch.control) snapPatch.control = wrapper.record.control;
    if (patch.pendingInteractions) snapPatch.pendingInteractions = wrapper.record.pendingInteractions;
    if (patch.backgroundWorks) snapPatch.backgroundWorks = wrapper.record.backgroundWorks;
    if (patch.subagents) snapPatch.subagents = wrapper.record.subagents;
    if (patch.config) snapPatch.config = wrapper.record.config;
    if (patch.revision !== undefined) snapPatch.revision = wrapper.record.revision;
    if (patch.latestFileChanges !== undefined) snapPatch.latestFileChanges = wrapper.record.latestFileChanges;
    if (patch.title !== undefined || patch.titleSource !== undefined) {
      snapPatch.meta = {
        title: wrapper.record.title,
        titleSource: wrapper.record.titleSource,
        createdAt: wrapper.record.createdAt,
        updatedAt: wrapper.record.updatedAt,
      };
    }
    if (patch.cumulativeUsage || patch.contextWindow) {
      snapPatch.usage = {
        cumulative: wrapper.record.cumulativeUsage,
        contextWindow: wrapper.record.contextWindow,
      };
    }
    emitDeltas(wrapper, [{ op: "state.updated", patch: snapPatch }]);
  }

  function hydrateInputAttachments(refs = []) {
    return refs.map((item) => {
      const committed = committedAttachments.get(item.ref);
      const isImage = typeof item.mime === "string" && item.mime.startsWith("image/");
      return {
        ref: item.ref,
        fileName: item.fileName,
        mime: item.mime,
        bytes: item.bytes,
        ...(isImage && committed?.dataBase64 ? { data: committed.dataBase64 } : {}),
      };
    });
  }

  function bumpUsage(wrapper, { inTok = 120, outTok = 24, cacheRead = 40, cacheWrite = 10 } = {}) {
    const rec = wrapper.record;
    rec.durableUsage.inputTokens += inTok;
    rec.durableUsage.outputTokens += outTok;
    rec.durableUsage.cacheReadTokens += cacheRead;
    rec.durableUsage.cacheCreationTokens += cacheWrite;

    rec.cumulativeUsage.inputTokens += inTok;
    rec.cumulativeUsage.outputTokens += outTok;
    rec.cumulativeUsage.cacheReadTokens += cacheRead;
    rec.cumulativeUsage.cacheWriteTokens += cacheWrite;

    const used = rec.durableUsage.inputTokens + rec.durableUsage.outputTokens;
    rec.contextWindow = {
      usedTokens: used,
      maxTokens: 200_000,
      autoCompactThresholdTokens: 160_000,
      breakdown: [
        { source: "system_prompt", chars: 1200 },
        { source: "system_tool_schemas", chars: 1800 },
        { source: "messages", chars: 1000 },
      ],
      cache: {
        totalInputTokens: rec.durableUsage.inputTokens,
        totalCacheReadTokens: rec.durableUsage.cacheReadTokens,
        totalCacheWriteTokens: rec.durableUsage.cacheCreationTokens,
      },
    };
  }

  async function sleep(ms) {
    await new Promise((r) => setTimeout(r, ms));
  }

  function startTurnExecution(wrapper, { text, attachments = [], sourceCommandId }) {
    const rec = wrapper.record;
    if (rec.titleSource === "default" && text.trim()) {
      rec.title = text.trim().slice(0, 60);
      rec.titleSource = "first_input";
    }

    if (text.includes("[crash]")) {
      setTimeout(() => {
        process.stderr.write("fatal simulated crash in zcode\n");
        process.exit(2);
      }, 15);
      return;
    }

    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    const fgId = `fg_${randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();

    const turnController = {
      turnId,
      fgId,
      stopped: false,
      interactionWaiters: new Map(), // interactionId -> (answer) => void
      steerWaiter: null,
      stopWaiter: null,
    };
    activeTurns.set(rec.sessionId, turnController);

    void (async () => {
      await sleep(8);
      updateSessionState(wrapper, {
        control: {
          phase: "running",
          activeWorks: [{ foregroundExecutionId: fgId }],
          lastError: null,
        },
        ...(rec.titleSource === "first_input" ? { title: rec.title, titleSource: rec.titleSource } : {}),
      });

      const header = appendRow(wrapper, {
        kind: "turnHeader",
        turnId,
        state: "running",
        startedAt,
        historyRoundCount: 1,
      });

      appendRow(wrapper, {
        kind: "userInput",
        turnId,
        entityId: `usr_${randomUUID().slice(0, 8)}`,
        origin: "realUser",
        text,
        sourceCommandId,
        attachments: hydrateInputAttachments(attachments),
      });

      const finishTurn = (turnState = "completedSuccess", { outTok = 24, fileChanges = null } = {}) => {
        activeTurns.delete(rec.sessionId);
        bumpUsage(wrapper, { outTok });
        updateSessionState(wrapper, {
          cumulativeUsage: rec.cumulativeUsage,
          contextWindow: rec.contextWindow,
          ...(fileChanges ? { latestFileChanges: fileChanges } : {}),
        });
        const endedAt = Date.now();
        header.state = turnState;
        header.endedAt = endedAt;
        header.activeMs = Math.max(10, endedAt - startedAt);
        header.outputTokens = outTok;
        upsertRow(wrapper, header);
        updateSessionState(wrapper, {
          control: {
            phase: turnState,
            activeWorks: [],
            lastError: turnState === "failed" ? { message: "Simulated model error" } : null,
          },
        });
      };

      // Scenario: slow turn for testing interrupt (`stop`) and mid-turn `steer` (`requestedDelivery: "guide"`).
      if (text.includes("[slow-turn]")) {
        const textRow = appendRow(wrapper, {
          kind: "assistantText",
          turnId,
          entityId: `asst_${randomUUID().slice(0, 8)}`,
          model: `${rec.config.provider}/${rec.config.model}`,
          text: "",
          actions: { canFork: true },
        });
        deltaRowText(wrapper, textRow, "text", "Working step 1...");
        upsertRow(wrapper, textRow);

        const bashId = `call_${randomUUID().slice(0, 8)}`;
        const bashRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId: bashId,
          toolName: "Bash",
          status: "running",
          input: { command: "sleep 30", description: "Long step" },
        });

        const outcome = await new Promise((resolveOutcome) => {
          turnController.stopWaiter = () => resolveOutcome({ kind: "stopped" });
          turnController.steerWaiter = (steered) => resolveOutcome({ kind: "steered", steered });
        });

        if (outcome.kind === "stopped") {
          bashRow.status = "cancelled";
          upsertRow(wrapper, bashRow);
          finishTurn("completedInterrupted", { outTok: 6 });
          return;
        }

        // Mid-turn steer (`guide`): finish first tool, emit steered userInput, then continue reply!
        bashRow.status = "success";
        bashRow.output = { text: "step 1 done\n" };
        upsertRow(wrapper, bashRow);

        appendRow(wrapper, {
          kind: "userInput",
          turnId,
          entityId: `usr_${randomUUID().slice(0, 8)}`,
          origin: "realUser",
          text: outcome.steered.text,
          sourceCommandId: outcome.steered.commandId,
          attachments: hydrateInputAttachments(outcome.steered.attachments || []),
        });

        const secondText = appendRow(wrapper, {
          kind: "assistantText",
          turnId,
          entityId: `asst_${randomUUID().slice(0, 8)}`,
          model: `${rec.config.provider}/${rec.config.model}`,
          text: `Steered to: ${outcome.steered.text}`,
          actions: { canFork: true },
        });
        upsertRow(wrapper, secondText);
        finishTurn("completedSuccess", { outTok: 20 });
        return;
      }

      // Scenario: tools (Bash + TodoWrite + ApplyPatch + Subagent).
      if (text.includes("[tools]")) {
        const bashId = `call_bash_${randomUUID().slice(0, 6)}`;
        const bashRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId: bashId,
          toolName: "Bash",
          status: "running",
          input: { command: "echo tool-ok", description: "Echo status" },
        });
        bashRow.status = "success";
        bashRow.output = { text: "tool-ok\n" };
        upsertRow(wrapper, bashRow);

        const todoId = `call_todo_${randomUUID().slice(0, 6)}`;
        const todoRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId: todoId,
          toolName: "TodoWrite",
          status: "running",
          input: {
            todos: [
              { content: "Inspect protocol", status: "completed", priority: "high" },
              { content: "Ship driver", status: "in_progress", priority: "medium" },
            ],
          },
        });
        todoRow.status = "success";
        todoRow.output = { text: "Todos updated" };
        upsertRow(wrapper, todoRow);

        const patchId = `call_patch_${randomUUID().slice(0, 6)}`;
        const patchText = [
          "*** Begin Patch",
          "*** Add File: src/added.txt",
          "+hello patch",
          "*** Update File: src/app.js",
          "@@ -1 +1 @@",
          "-const oldVal = 1;",
          "+const newVal = 2;",
          "*** Delete File: src/legacy.js",
          "*** End Patch",
        ].join("\n");
        const patchRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId: patchId,
          toolName: "ApplyPatch",
          status: "running",
          input: { patch_text: patchText },
        });
        patchRow.status = "success";
        patchRow.output = { text: "Updated 3 files" };
        upsertRow(wrapper, patchRow);

        const subNow = Date.now();
        const subRow = appendRow(wrapper, {
          kind: "subagent",
          turnId,
          entityId: `sub_${randomUUID().slice(0, 6)}`,
          workId: `work_${randomUUID().slice(0, 6)}`,
          childSessionId: `sess_child_${randomUUID().slice(0, 6)}`,
          subagentType: "explorer",
          status: "running",
          summaryText: "Scanning workspace",
          startedAt: subNow,
        });
        // Also persist a hidden subagent_child session to verify listSessions hides it.
        state.sessions[subRow.childSessionId] = {
          ...createSessionRecord(subRow.childSessionId, rec.workspacePath, {}, "immediate"),
          sessionKind: "subagent_child",
          title: "Hidden subagent child",
          titleSource: "first_input",
        };
        saveState();

        subRow.status = "success";
        subRow.summaryText = "Scanned 12 files";
        subRow.endedAt = subNow + 45;
        upsertRow(wrapper, subRow);

        appendRow(wrapper, {
          kind: "assistantText",
          turnId,
          entityId: `asst_${randomUUID().slice(0, 8)}`,
          model: `${rec.config.provider}/${rec.config.model}`,
          text: "All tools finished.",
          actions: { canFork: true },
        });

        finishTurn("completedSuccess", {
          outTok: 32,
          fileChanges: { activeMs: 95, fileChanges: { additions: 2, deletions: 2 } },
        });
        return;
      }

      // Scenario: permission approval (with or without `allowSession`).
      if (text.includes("[approval-session]") || text.includes("[approval-always-only]")) {
        const includeSessionOpt = text.includes("[approval-session]");
        const toolCallId = `call_perm_${randomUUID().slice(0, 6)}`;
        const toolName = "Bash";
        const toolInput = { command: "rm -f build.tmp", description: "Clean temporary build file" };

        if (rec.sessionAllowedTools.includes(toolName)) {
          const autoRow = appendRow(wrapper, {
            kind: "toolCall",
            turnId,
            toolCallId,
            toolName,
            status: "success",
            input: toolInput,
            output: { text: "cleaned automatically\n" },
          });
          upsertRow(wrapper, autoRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: "Auto-approved by session rule.",
            actions: { canFork: true },
          });
          finishTurn("completedSuccess", { outTok: 14 });
          return;
        }

        const toolRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId,
          toolName,
          status: "pendingApproval",
          input: toolInput,
        });

        const interactionId = `perm_${randomUUID().slice(0, 8)}`;
        const options = [
          { optionId: "allowOnce", kind: "allowOnce", label: "Allow once" },
          ...(includeSessionOpt
            ? [{ optionId: "allowSession", kind: "allowAlways", label: "Allow for session" }]
            : []),
          { optionId: "allowAlways", kind: "allowAlways", label: "Always allow" },
          { optionId: "deny", kind: "deny", label: "Deny" },
        ];

        // Emit BOTH reverse RPC requests (including a re-announcement with the same requestId!)
        // and the V4 `pendingInteractions` entry, just like real ZCode.
        const cancelRev1 = askClient(
          "interaction/requestPermission",
          {
            requestId: interactionId,
            sessionId: rec.sessionId,
            toolName,
            detail: toolInput,
            options,
          },
          { expectUnanswered: true },
        );
        const cancelRev2 = askClient(
          "interaction/requestPermission",
          {
            requestId: interactionId,
            sessionId: rec.sessionId,
            toolName,
            detail: toolInput,
            options,
          },
          { expectUnanswered: true },
        );

        updateSessionState(wrapper, {
          pendingInteractions: [
            {
              interactionId,
              kind: "permission",
              payload: {
                toolCallId,
                toolName,
                detail: toolInput,
                summary: "Run rm -f build.tmp",
                options,
              },
            },
          ],
        });

        const answer = await new Promise((resolveInteraction) => {
          turnController.interactionWaiters.set(interactionId, resolveInteraction);
        });
        cancelRev1();
        cancelRev2();

        updateSessionState(wrapper, { pendingInteractions: [] });

        if (answer.optionId === "deny") {
          toolRow.status = "cancelled";
          toolRow.output = {
            text: answer.freeText ? `Rejected: ${answer.freeText}` : "Permission denied",
          };
          upsertRow(wrapper, toolRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: `Command denied${answer.freeText ? ` (${answer.freeText})` : ""}.`,
            actions: { canFork: true },
          });
          finishTurn("completedSuccess", { outTok: 12 });
          return;
        }

        if (answer.optionId === "allowSession" || answer.optionId === "allowAlways") {
          rec.sessionAllowedTools.push(toolName);
        }
        toolRow.status = "running";
        upsertRow(wrapper, toolRow);
        toolRow.status = "success";
        toolRow.output = { text: "removed build.tmp\n" };
        upsertRow(wrapper, toolRow);

        appendRow(wrapper, {
          kind: "assistantText",
          turnId,
          entityId: `asst_${randomUUID().slice(0, 8)}`,
          model: `${rec.config.provider}/${rec.config.model}`,
          text: `Command approved (${answer.optionId}).`,
          actions: { canFork: true },
        });
        finishTurn("completedSuccess", { outTok: 16 });
        return;
      }

      // Scenario: AskUserQuestion (`userInput` interaction).
      if (text.includes("[ask-user]")) {
        const toolCallId = `call_ask_${randomUUID().slice(0, 6)}`;
        const questions = [
          {
            header: "Target",
            question: "Which environment should we deploy to?",
            options: [
              { label: "Staging", description: "Pre-production environment" },
              { label: "Production", description: "Live environment" },
            ],
          },
        ];
        const toolRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId,
          toolName: "AskUserQuestion",
          status: "pendingApproval",
          input: { questions },
        });

        const interactionId = `ask_${randomUUID().slice(0, 8)}`;
        const cancelRev = askClient(
          "interaction/requestUserInput",
          {
            requestId: interactionId,
            sessionId: rec.sessionId,
            questions,
          },
          { expectUnanswered: true },
        );

        updateSessionState(wrapper, {
          pendingInteractions: [
            {
              interactionId,
              kind: "userInput",
              payload: {
                toolCallId,
                toolName: "AskUserQuestion",
                questions,
              },
            },
          ],
        });

        const answer = await new Promise((resolveInteraction) => {
          turnController.interactionWaiters.set(interactionId, resolveInteraction);
        });
        cancelRev();
        updateSessionState(wrapper, { pendingInteractions: [] });

        if (answer.action === "accept") {
          const picked = answer.content?.answers?.["Which environment should we deploy to?"] || "Staging";
          toolRow.status = "success";
          toolRow.output = { text: JSON.stringify(answer.content?.answers || {}) };
          upsertRow(wrapper, toolRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: `Selected environment: ${picked}`,
            actions: { canFork: true },
          });
        } else {
          toolRow.status = "cancelled";
          upsertRow(wrapper, toolRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: "Question declined.",
            actions: { canFork: true },
          });
        }
        finishTurn("completedSuccess", { outTok: 15 });
        return;
      }

      // Scenario: ExitPlanMode (`userInput` interaction).
      if (text.includes("[plan-approval]")) {
        const toolCallId = `call_plan_${randomUUID().slice(0, 6)}`;
        const planInput = { plan: "1. Parse V4 frames\n2. Fold rows into reducer" };
        const toolRow = appendRow(wrapper, {
          kind: "toolCall",
          turnId,
          toolCallId,
          toolName: "ExitPlanMode",
          status: "pendingApproval",
          input: planInput,
        });

        const interactionId = `plan_${randomUUID().slice(0, 8)}`;
        const cancelRev = askClient(
          "interaction/requestUserInput",
          { requestId: interactionId, sessionId: rec.sessionId },
          { expectUnanswered: true },
        );

        updateSessionState(wrapper, {
          pendingInteractions: [
            {
              interactionId,
              kind: "userInput",
              payload: {
                toolCallId,
                toolName: "ExitPlanMode",
                schema: { interaction: "plan_approval" },
                input: planInput,
              },
            },
          ],
        });

        const answer = await new Promise((resolveInteraction) => {
          turnController.interactionWaiters.set(interactionId, resolveInteraction);
        });
        cancelRev();
        updateSessionState(wrapper, { pendingInteractions: [] });

        if (answer.action === "accept" && answer.content?.answer === "approve") {
          toolRow.status = "success";
          toolRow.output = { text: "Plan approved" };
          upsertRow(wrapper, toolRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: "Executing approved plan.",
            actions: { canFork: true },
          });
        } else {
          toolRow.status = "cancelled";
          toolRow.output = { text: answer.content?.answer || "Plan rejected" };
          upsertRow(wrapper, toolRow);
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_${randomUUID().slice(0, 8)}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: "Revising plan.",
            actions: { canFork: true },
          });
        }
        finishTurn("completedSuccess", { outTok: 15 });
        return;
      }

      // Scenario: >60 rows in a single turn to test `v4/conversation/rowsRange` paging in `history()`.
      if (text.includes("[many-rows]")) {
        for (let i = 1; i <= 34; i += 1) {
          const callId = `call_step_${i}`;
          appendRow(wrapper, {
            kind: "toolCall",
            turnId,
            toolCallId: callId,
            toolName: "Bash",
            status: "success",
            input: { command: `echo step-${i}` },
            output: { text: `step-${i}\n` },
          });
          appendRow(wrapper, {
            kind: "assistantText",
            turnId,
            entityId: `asst_step_${i}`,
            model: `${rec.config.provider}/${rec.config.model}`,
            text: `Completed step ${i}.`,
            actions: { canFork: true },
          });
        }
        finishTurn("completedSuccess", { outTok: 68 });
        return;
      }

      // Default streamed reply (supports `[fragmented]`, `[seq-gap]`, and attachment summaries).
      const useFragmented = text.includes("[fragmented]");
      const useSeqGap = text.includes("[seq-gap]");

      const reasoningRow = appendRow(wrapper, {
        kind: "reasoning",
        turnId,
        text: "",
      });
      deltaRowText(wrapper, reasoningRow, "text", "Analyzing ");
      deltaRowText(wrapper, reasoningRow, "text", "request.");
      upsertRow(wrapper, reasoningRow);

      const asstRow = appendRow(wrapper, {
        kind: "assistantText",
        turnId,
        entityId: `asst_${randomUUID().slice(0, 8)}`,
        model: `${rec.config.provider}/${rec.config.model}`,
        text: "",
        actions: { canFork: true },
      });

      const attSummary = attachments.length
        ? ` [attachments: ${attachments.map((a) => `${a.fileName}(${a.bytes}b)`).join(", ")}]`
        : "";

      deltaRowText(wrapper, asstRow, "text", "Hello ", { dropWire: useSeqGap });
      deltaRowText(wrapper, asstRow, "text", "from ", { fragmented: useFragmented });
      deltaRowText(wrapper, asstRow, "text", `ZCode!${attSummary}`);
      upsertRow(wrapper, asstRow);

      finishTurn("completedSuccess", { outTok: 18 });
    })();
  }

  // ---- client → server RPC dispatch -----------------------------------------------

  const ALLOWED_COMMAND_FIELDS = new Set([
    "workspace",
    "commandId",
    "clientId",
    "sessionId",
    "type",
    "payload",
    "issuedAt",
    "baseRevision",
    "baseLogEpoch",
  ]);

  async function handleV4Command(id, params) {
    for (const key of Object.keys(params || {})) {
      if (!ALLOWED_COMMAND_FIELDS.has(key)) {
        state.protocolErrors.push(`Unknown v4/command field: ${key}`);
        saveState();
        sendError(id, -32602, `Unrecognized key in v4/command: ${key}`);
        return;
      }
    }

    const { commandId, sessionId, type, payload = {}, baseRevision, workspace } = params;
    const workspacePath = payload.workspaceId || workspace?.workspacePath || process.cwd();

    if (type === "createSession") {
      const targetId = payload.sessionId;
      if (!targetId) {
        sendError(id, -32602, "createSession requires sessionId");
        return;
      }
      const hasFirstInput = Boolean(payload.firstInput);
      const record = createSessionRecord(
        targetId,
        workspacePath,
        payload.config || {},
        hasFirstInput ? "immediate" : "deferred",
      );
      const wrapper = ensureRuntimeWrapper(record);
      await runReverseProbesOnce(wrapper);

      if (hasFirstInput) {
        persistRecord(record);
      } else {
        memoryDrafts.set(targetId, record);
        state.openDraftIds = [...memoryDrafts.keys()];
        saveState();
      }

      state.recordedCommands.push({
        type,
        sessionId: targetId,
        persistence: record.persistence,
        config: payload.config || null,
        hasFirstInput,
      });
      saveState();

      sendResult(id, {
        commandId,
        status: "accepted",
        revisionAtDecision: record.revision,
        result: { sessionId: targetId },
      });

      if (hasFirstInput) {
        startTurnExecution(wrapper, {
          text: payload.firstInput.text || "",
          attachments: payload.firstInput.attachments || [],
          sourceCommandId: commandId,
        });
      }
      return;
    }

    if (type === "deleteSession") {
      const existed = Boolean(state.sessions[sessionId] || memoryDrafts.has(sessionId));
      delete state.sessions[sessionId];
      memoryDrafts.delete(sessionId);
      liveSessions.delete(sessionId);
      state.openDraftIds = [...memoryDrafts.keys()];
      state.recordedCommands.push({ type, sessionId, existed });
      saveState();
      if (!existed) {
        sendResult(id, {
          commandId,
          status: "rejected",
          reasonCode: "session.notFound",
          message: `Session not found: ${sessionId}`,
        });
        return;
      }
      sendResult(id, { commandId, status: "accepted", revisionAtDecision: 0 });
      return;
    }

    const wrapper = getSessionWrapper(sessionId);
    if (!wrapper) {
      sendResult(id, {
        commandId,
        status: "rejected",
        reasonCode: "session.notFound",
        message: `Session not found: ${sessionId}`,
      });
      return;
    }
    const rec = wrapper.record;

    if (type === "sendText") {
      await runReverseProbesOnce(wrapper);
      if (rec.persistence === "deferred") {
        rec.persistence = "immediate";
        persistRecord(rec);
      }
      state.recordedCommands.push({
        type,
        sessionId,
        text: payload.text,
        requestedDelivery: payload.requestedDelivery || null,
        attachmentCount: (payload.attachments || []).length,
      });
      saveState();

      const active = activeTurns.get(sessionId);
      if (active && payload.requestedDelivery === "guide" && active.steerWaiter) {
        const waiter = active.steerWaiter;
        active.steerWaiter = null;
        sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
        waiter({
          text: payload.text || "",
          attachments: payload.attachments || [],
          commandId,
        });
        return;
      }

      sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
      startTurnExecution(wrapper, {
        text: payload.text || "",
        attachments: payload.attachments || [],
        sourceCommandId: commandId,
      });
      return;
    }

    if (type === "stop") {
      const active = activeTurns.get(sessionId);
      state.recordedCommands.push({
        type,
        sessionId,
        expectedForegroundExecutionId: payload.expectedForegroundExecutionId || null,
      });
      saveState();
      if (active?.stopWaiter) {
        const waiter = active.stopWaiter;
        active.stopWaiter = null;
        waiter();
      }
      sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
      return;
    }

    if (type === "resolveInteraction") {
      const { interactionId, answer } = payload;
      state.recordedCommands.push({ type, sessionId, interactionId, answer });
      saveState();
      const active = activeTurns.get(sessionId);
      const waiter = active?.interactionWaiters.get(interactionId);
      if (waiter) {
        active.interactionWaiters.delete(interactionId);
        waiter(answer);
      }
      sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
      return;
    }

    if (type === "switchModelConfig" || type === "switchCollaborationMode") {
      if (state.simulateStaleCasCount > 0) {
        state.simulateStaleCasCount -= 1;
        rec.revision += 1;
        persistRecord(rec);
        state.recordedCommands.push({
          type,
          sessionId,
          payload,
          baseRevision,
          status: "stale",
          revisionAtDecision: rec.revision,
        });
        saveState();
        sendResult(id, {
          commandId,
          status: "stale",
          revisionAtDecision: rec.revision,
        });
        return;
      }

      if (baseRevision !== rec.revision) {
        state.recordedCommands.push({
          type,
          sessionId,
          payload,
          baseRevision,
          status: "stale",
          revisionAtDecision: rec.revision,
        });
        saveState();
        sendResult(id, {
          commandId,
          status: "stale",
          revisionAtDecision: rec.revision,
        });
        return;
      }

      if (type === "switchModelConfig") {
        const unchanged =
          rec.config.provider === payload.provider &&
          rec.config.model === payload.model &&
          rec.config.thought === (payload.thought ?? "");
        if (unchanged) {
          state.recordedCommands.push({ type, sessionId, payload, baseRevision, status: "noop" });
          saveState();
          sendResult(id, {
            commandId,
            status: "noop",
            reasonCode: "config.unchanged",
            revisionAtDecision: rec.revision,
          });
          return;
        }
        rec.config = defaultSessionConfig({
          mode: rec.config.mode,
          provider: payload.provider,
          model: payload.model,
          thought: payload.thought ?? "",
        });
      } else {
        if (rec.config.mode === payload.mode) {
          state.recordedCommands.push({ type, sessionId, payload, baseRevision, status: "noop" });
          saveState();
          sendResult(id, {
            commandId,
            status: "noop",
            reasonCode: "config.unchanged",
            revisionAtDecision: rec.revision,
          });
          return;
        }
        rec.config.mode = payload.mode;
      }

      rec.revision += 1;
      updateSessionState(wrapper, { config: rec.config, revision: rec.revision });
      state.recordedCommands.push({
        type,
        sessionId,
        payload,
        baseRevision,
        status: "accepted",
        revisionAtDecision: rec.revision,
      });
      saveState();
      sendResult(id, {
        commandId,
        status: "accepted",
        revisionAtDecision: rec.revision,
      });
      return;
    }

    if (type === "renameSession") {
      rec.title = String(payload.title || "");
      rec.titleSource = "custom";
      rec.revision += 1;
      updateSessionState(wrapper, {
        title: rec.title,
        titleSource: "custom",
        revision: rec.revision,
      });
      state.recordedCommands.push({ type, sessionId, title: rec.title });
      saveState();
      sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
      return;
    }

    if (type === "forkAssistant") {
      if (baseRevision !== undefined && baseRevision !== rec.revision) {
        sendResult(id, { commandId, status: "stale", revisionAtDecision: rec.revision });
        return;
      }
      const targetRowId = payload.target?.rowId;
      const targetEntityId = payload.target?.entityId;
      const targetRow = rec.rows.find(
        (r) => r.rowId === targetRowId && r.entityId === targetEntityId && r.kind === "assistantText",
      );
      if (!targetRow) {
        sendResult(id, {
          commandId,
          status: "rejected",
          reasonCode: "fork.invalidTarget",
          message: "Target assistant message not found",
        });
        return;
      }

      // Copy rows up through the target row's turn (including its turnHeader).
      const cutoffTurnId = targetRow.turnId;
      const forkedRows = structuredClone(
        rec.rows.filter((r) => r.rowId <= targetRow.rowId || (r.kind === "turnHeader" && r.turnId === cutoffTurnId)),
      );
      const childId = `sess_${randomUUID()}`;
      const child = createSessionRecord(childId, rec.workspacePath, rec.config, "immediate");
      child.title = `Fork of ${rec.title}`;
      child.titleSource = "custom";
      child.rows = forkedRows;
      child.nextRowId = forkedRows.reduce((m, r) => Math.max(m, r.rowId), 0) + 1;
      child.durableUsage = structuredClone(rec.durableUsage);
      persistRecord(child);

      state.recordedCommands.push({ type, sessionId, target: payload.target, childId });
      saveState();
      sendResult(id, {
        commandId,
        status: "accepted",
        revisionAtDecision: rec.revision,
        result: { sessionId: childId },
      });
      return;
    }

    if (type === "compact") {
      const markerRow = appendRow(wrapper, {
        kind: "timelineMarker",
        marker: {
          type: "compact",
          status: "success",
          origin: "manual",
          tokensBefore: 12_000,
          tokensAfter: 3_200,
        },
      });
      updateSessionState(wrapper, {
        control: { phase: "completedSuccess", activeWorks: [], lastError: null },
      });
      state.recordedCommands.push({ type, sessionId, rowId: markerRow.rowId });
      saveState();
      sendResult(id, { commandId, status: "accepted", revisionAtDecision: rec.revision });
      return;
    }

    sendError(id, -32601, `Unsupported V4 command type: ${type}`);
  }

  async function handleRequest(msg) {
    const { id, method, params = {} } = msg;

    if (method === "runtime/capabilities") {
      if (Object.keys(params).length > 0) {
        state.protocolErrors.push("runtime/capabilities must take {}");
        saveState();
        sendError(id, -32602, "Unexpected fields in runtime/capabilities");
        return;
      }
      sendResult(id, {
        protocolVersion: "v4",
        version: "0.4.0-test",
        transports: ["stdio"],
        features: { v4Conversation: true, attachments: true },
      });
      return;
    }

    if (method === "v4/command") {
      await handleV4Command(id, params);
      return;
    }

    if (method === "v4/conversation/subscribe") {
      const { topic, connectionId } = params;
      if (!topic || !topic.startsWith("conversation/")) {
        sendError(id, -32602, `Invalid topic: ${topic}`);
        return;
      }
      const sessionId = topic.slice("conversation/".length);
      const wrapper = getSessionWrapper(sessionId);
      if (!wrapper) {
        sendError(id, -32004, `Conversation not found: ${sessionId}`);
        return;
      }
      await runReverseProbesOnce(wrapper);

      // Replace existing subscription on the same (connectionId, topic), matching ZCode transport.ts!
      const connTopicKey = `${connectionId}\0${topic}`;
      const existing = subscriptionsByConnTopic.get(connTopicKey);
      if (existing) {
        subscriptionsById.delete(existing.subscriptionId);
        subscriptionsByConnTopic.delete(connTopicKey);
      }

      const subscriptionId = `sub_${++subSeqCounter}`;
      const sub = { subscriptionId, topic, connectionId };
      subscriptionsByConnTopic.set(connTopicKey, sub);
      subscriptionsById.set(subscriptionId, sub);

      sendResult(id, {
        ack: {
          topic,
          subscriptionId,
          logEpoch: wrapper.record.logEpoch,
          currentSeq: wrapper.seq,
          snapshotIncluded: false,
        },
      });

      sendLogicalFrame(sub, {
        topic,
        subscriptionId,
        logEpoch: wrapper.record.logEpoch,
        fromSeq: 0,
        toSeq: wrapper.seq,
        payload: {
          kind: "snapshot",
          snapshot: buildSnapshot(wrapper),
        },
      });
      return;
    }

    if (method === "v4/conversation/unsubscribe") {
      const sub = subscriptionsById.get(params.subscriptionId);
      if (sub) {
        subscriptionsById.delete(sub.subscriptionId);
        const key = `${sub.connectionId}\0${sub.topic}`;
        if (subscriptionsByConnTopic.get(key) === sub) subscriptionsByConnTopic.delete(key);
      }
      sendResult(id, { ok: true });
      return;
    }

    if (method === "v4/conversation/resync") {
      const sub = subscriptionsById.get(params.subscriptionId);
      if (!sub) {
        sendError(id, -32004, "Subscription not found");
        return;
      }
      const sessionId = sub.topic.slice("conversation/".length);
      const wrapper = getSessionWrapper(sessionId);
      if (!wrapper) {
        sendError(id, -32004, "Session not found");
        return;
      }
      const base = params.base;
      state.resyncCalls.push({
        topic: sub.topic,
        base,
        forceSnapshot: Boolean(params.forceSnapshot),
      });
      saveState();

      if (
        !params.forceSnapshot &&
        base &&
        base.logEpoch === wrapper.record.logEpoch &&
        typeof base.seq === "number"
      ) {
        const missed = wrapper.deltaLog.filter((entry) => entry.fromSeq >= base.seq);
        if (missed.length && missed[0].fromSeq === base.seq) {
          sendResult(id, { ack: { topic: sub.topic, subscriptionId: sub.subscriptionId, mode: "deltas" } });
          for (const entry of missed) {
            sendLogicalFrame(sub, {
              topic: sub.topic,
              subscriptionId: sub.subscriptionId,
              logEpoch: wrapper.record.logEpoch,
              fromSeq: entry.fromSeq,
              toSeq: entry.toSeq,
              payload: {
                kind: "deltas",
                deltas: entry.deltas,
              },
            });
          }
          return;
        }
      }

      sendResult(id, { ack: { topic: sub.topic, subscriptionId: sub.subscriptionId, mode: "snapshot" } });
      sendLogicalFrame(sub, {
        topic: sub.topic,
        subscriptionId: sub.subscriptionId,
        logEpoch: wrapper.record.logEpoch,
        fromSeq: 0,
        toSeq: wrapper.seq,
        payload: {
          kind: "snapshot",
          snapshot: buildSnapshot(wrapper),
        },
      });
      return;
    }

    if (method === "v4/conversation/rowsRange") {
      const wrapper = getSessionWrapper(params.sessionId);
      if (!wrapper) {
        sendError(id, -32004, `Session not found: ${params.sessionId}`);
        return;
      }
      const beforeRowId = Number(params.beforeRowId);
      const limit = Math.max(1, Number(params.limit) || 50);
      state.rowsRangeCalls.push({ sessionId: params.sessionId, beforeRowId, limit });
      saveState();

      const older = wrapper.record.rows.filter((r) => r.rowId < beforeRowId);
      const slice = older.slice(-limit);
      const hasMore = slice.length > 0 && older.length > slice.length;
      sendResult(id, {
        rows: structuredClone(slice),
        hasMore,
      });
      return;
    }

    if (method === "v4/conversation/usage") {
      const wrapper = getSessionWrapper(params.sessionId);
      if (!wrapper) {
        sendError(id, -32004, `Session not found: ${params.sessionId}`);
        return;
      }
      sendResult(id, structuredClone(wrapper.record.durableUsage));
      return;
    }

    if (method === "v4/attachment/begin") {
      const wrapper = getSessionWrapper(params.sessionId);
      if (!wrapper) {
        sendError(id, -32004, `Session not found for attachment upload: ${params.sessionId}`);
        return;
      }
      stagedUploads.set(params.uploadId, {
        fileName: params.fileName,
        mime: params.mime,
        totalBytes: params.totalBytes,
        totalChunks: params.totalChunks,
        checksum: params.checksum,
        chunks: new Array(params.totalChunks),
      });
      sendResult(id, { state: "staging", nextChunkIndex: 0 });
      return;
    }

    if (method === "v4/attachment/chunk") {
      const upload = stagedUploads.get(params.uploadId);
      if (!upload) {
        sendError(id, -32004, `Unknown uploadId: ${params.uploadId}`);
        return;
      }
      upload.chunks[params.chunkIndex] = Buffer.from(params.dataBase64, "base64");
      sendResult(id, { state: "staging", receivedChunkIndex: params.chunkIndex });
      return;
    }

    if (method === "v4/attachment/commit") {
      const upload = stagedUploads.get(params.uploadId);
      if (!upload) {
        sendError(id, -32004, `Unknown uploadId: ${params.uploadId}`);
        return;
      }
      stagedUploads.delete(params.uploadId);
      const bytes = upload.totalChunks === 0 ? Buffer.alloc(0) : Buffer.concat(upload.chunks);
      const actualHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      if (upload.checksum && upload.checksum !== actualHash) {
        sendError(id, -32602, `Attachment checksum mismatch: expected ${upload.checksum}, got ${actualHash}`);
        return;
      }
      const ref = `att_ref_${randomUUID().slice(0, 8)}`;
      committedAttachments.set(ref, {
        ref,
        fileName: upload.fileName,
        mime: upload.mime,
        bytes: bytes.length,
        dataBase64: bytes.toString("base64"),
      });
      sendResult(id, { state: "committed", ref });
      return;
    }

    if (method === "session/list") {
      const filterIds = Array.isArray(params.sessionIds) ? new Set(params.sessionIds) : null;
      const wsPath = params.workspace?.workspacePath;
      // Deferred V4 drafts (`memoryDrafts`) are NEVER listed, matching ZCode server-operations.ts!
      const all = Object.values(state.sessions)
        .filter((s) => s.persistence === "immediate")
        .filter((s) => (!filterIds || filterIds.has(s.sessionId)))
        .filter((s) => (!wsPath || s.workspacePath === wsPath))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, Number(params.limit) || 300)
        .map((s) => ({
          sessionId: s.sessionId,
          sessionKind: s.sessionKind || "normal",
          title: s.title,
          titleSource: s.titleSource,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          workspace: {
            workspacePath: s.workspacePath,
            workspaceKey: s.workspacePath,
          },
        }));
      sendResult(id, { sessions: all });
      return;
    }

    if (method === "session/read") {
      if (
        params.messageLimit !== undefined &&
        (!Number.isInteger(params.messageLimit) || params.messageLimit < 1)
      ) {
        state.protocolErrors.push(`Invalid session/read messageLimit: ${params.messageLimit}`);
        saveState();
        sendError(id, -32602, "messageLimit must be a positive integer");
        return;
      }
      const wrapper = getSessionWrapper(params.sessionId);
      if (!wrapper) {
        sendError(id, -32004, `Session not found: ${params.sessionId}`);
        return;
      }
      const rec = wrapper.record;
      state.recordedReads.push({ sessionId: rec.sessionId, persistence: rec.persistence });
      saveState();
      sendResult(id, {
        sessionId: rec.sessionId,
        settings: {
          mode: rec.config.mode,
          model: {
            current: {
              providerId: rec.config.provider,
              modelId: rec.config.model,
            },
            available: AVAILABLE_MODELS,
          },
        },
        messages: [],
      });
      return;
    }

    if (method === "session/close") {
      const { sessionId, expectedPersistence } = params;
      if (expectedPersistence === "deferred") {
        memoryDrafts.delete(sessionId);
        liveSessions.delete(sessionId);
        state.openDraftIds = [...memoryDrafts.keys()];
        saveState();
      }
      sendResult(id, { closed: true });
      return;
    }

    if (method === "workspace/readPresentation") {
      sendResult(id, {
        mode: "build",
        slashCommands: [
          { name: "compact", description: "Compact conversation context", source: "builtin" },
          { name: "review", description: "Review recent changes", inputHint: "[path]", source: "project" },
        ],
      });
      return;
    }

    if (method === "skills/referenceCatalog") {
      sendResult(id, {
        skills: [
          {
            id: "skill-unit-testing",
            name: "unit-testing",
            description: "Write isolated unit tests",
            path: "/tmp/project/.zcode/skills/unit-testing/SKILL.md",
            scope: "project",
            enabled: true,
          },
        ],
      });
      return;
    }

    if (method === "mcp/list") {
      sendResult(id, {
        statuses: {
          "docs-mcp": { status: "connected", transport: "stdio", toolCount: 4 },
          "offline-mcp": { status: "failed", transport: "sse", error: "Connection refused" },
        },
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  // ---- NDJSON stdin reader ---------------------------------------------------------

  let chunks = [];
  process.stdin.on("data", (buf) => {
    let start = 0;
    let nl;
    while ((nl = buf.indexOf(0x0a, start)) !== -1) {
      const slice = buf.subarray(start, nl);
      const full = chunks.length ? Buffer.concat([...chunks, slice]) : slice;
      chunks = [];
      handleLine(full.toString("utf8").trim());
      start = nl + 1;
    }
    if (start < buf.length) chunks.push(buf.subarray(start));
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });

  function handleLine(line) {
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // ZCode strictly rejects any frame containing `"jsonrpc"`.
    if (Object.hasOwn(msg, "jsonrpc")) {
      state.protocolErrors.push("Received forbidden jsonrpc field");
      saveState();
      if (msg.id !== undefined) {
        sendError(msg.id, -32600, "Unrecognized key(s) in object: 'jsonrpc'");
      }
      return;
    }

    // Response from client to a server→client reverse request.
    if (msg.method === undefined && msg.id !== undefined) {
      const pending = pendingClientCalls.get(msg.id);
      if (pending) {
        pendingClientCalls.delete(msg.id);
        pending.onReply(msg);
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null) {
      void handleRequest(msg).catch((error) => {
        sendError(msg.id, -32603, error.message || String(error));
      });
    }
  }
}

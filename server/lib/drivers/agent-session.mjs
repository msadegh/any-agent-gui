// Base session class for non-Claude drivers (ACP, Codex, ZCode, and test drivers).
// Mirrors the public surface of `ClaudeSession` without sharing code with `session-manager.mjs`
// (keeping upstream merges clean) and without Claude-only fields (`query`, `bin`, `initResult`, `transcriptCheck`).
// See docs/DRIVERS.md.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";

const MAX_BUFFER = 6000;
const MAX_STREAM_EVENTS = 300;
const MAX_STDERR_LINES = 300;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 500 * 1024;

const SUPPORTED_CONTROLS = new Set([
  "setModel",
  "setPermissionMode",
  "setEffort",
  "models",
  "commands",
  "context",
  "usage",
]);

function publicRequest(options) {
  const { signal, ...rest } = options || {};
  return rest;
}

function summarizeAnswer(answer) {
  if (!answer || typeof answer !== "object") return null;
  return { behavior: answer.behavior, action: answer.action, message: answer.message };
}

export class UnsupportedError extends Error {
  constructor(op, agentLabel) {
    super(`${op} is not supported by ${agentLabel || "this agent"}`);
    this.name = "UnsupportedError";
    this.status = 501;
    this.code = "UNSUPPORTED";
  }
}

export class AgentSession extends EventEmitter {
  constructor(manager, meta, { agent = null, store = null } = {}) {
    super();
    this.setMaxListeners(50);
    this.manager = manager;
    this.agent = agent;
    this.store = store;
    this.agentId = agent?.id || meta.agentId || "claude";
    this.id = meta.id;
    this.cwd = meta.cwd;
    const idStr = String(meta.id || "");
    const tilde = idStr.indexOf("~");
    const inferredNative = tilde > 0 && tilde < idStr.length - 1 && idStr.slice(0, tilde) === this.agentId ? idStr.slice(tilde + 1) : null;
    this.nativeId = meta.nativeId || inferredNative || null;
    this.meta = {
      ...meta,
      agentId: this.agentId,
      ...(this.nativeId ? { nativeId: this.nativeId } : {}),
    };
    this.persisted = Boolean(meta.persisted);
    this.seq = 0;
    this.buffer = [];
    this.streamEvents = 0;
    this.pending = new Map();
    this.state = "closed"; // closed | starting | idle | running | requires_action
    this.started = false;
    this.starting = null;
    this.init = null;
    this.stderr = [];
    this.lastActive = Date.now();
    this.startError = null;
    this.runningSince = null;
    this.lastResult = null;
    this.backgroundTasks = 0;
    this.agentTasks = 0;
    this.sessionAllowedTools = new Set();
  }

  get alive() {
    return this.started;
  }

  get agentLabel() {
    return this.agent?.label || this.agentId;
  }

  get driverName() {
    return this.agent?.driver || this.meta.driver || this.agentId;
  }

  get capabilities() {
    return this.agent?.capabilities || null;
  }

  /** Record the CLI-assigned session/thread id once a draft starts its first turn. */
  async setNativeId(nativeId) {
    this.nativeId = nativeId;
    this.meta.nativeId = nativeId;
    if (this.store?.patchSessionMeta) {
      await this.store.patchSessionMeta(this.id, { agentId: this.agentId, nativeId });
    }
  }

  pushStderr(line) {
    this.stderr.push(String(line));
    if (this.stderr.length > MAX_STDERR_LINES) this.stderr.shift();
  }

  summary() {
    return {
      id: this.id,
      cwd: this.cwd,
      agentId: this.agentId,
      driver: this.driverName,
      capabilities: this.capabilities,
      state: this.state,
      alive: this.alive,
      pending: [...this.pending.values()].map((entry) => entry.request),
      meta: this.meta,
      init: this.init
        ? {
            model: this.init.model ?? this.meta.model ?? null,
            permissionMode: this.init.permissionMode ?? this.meta.permissionMode ?? null,
            effort: this.init.effort ?? this.meta.effort ?? null,
            tools: this.init.tools,
            skills: this.init.skills,
            mcp_servers: this.init.mcp_servers,
          }
        : null,
      lastResult: this.lastResult,
      backgroundTasks: this.backgroundTasks,
      agentTasks: this.agentTasks,
      outbox: this.manager?.outboxView?.(this.id) || null,
      seq: this.seq,
      startError: this.startError,
    };
  }

  // ---- event plumbing ------------------------------------------------------------
  emitMessage(msg) {
    if (msg.type === "system" && msg.subtype === "init") {
      this.init = msg;
      this.persisted = true;
      if ((!this.meta.model || this.meta.model === "default") && msg.model) this.meta.model = msg.model;
    } else if (msg.type === "result") {
      this.lastResult = {
        is_error: msg.is_error,
        subtype: msg.subtype,
        total_cost_usd: msg.total_cost_usd ?? null,
        duration_ms: msg.duration_ms,
        num_turns: msg.num_turns,
        usage: msg.usage,
        modelUsage: msg.modelUsage,
        stop_reason: msg.stop_reason,
      };
      this.persisted = true;
    }

    const entry = { seq: ++this.seq, msg };
    if (msg.type === "stream_event") {
      this.streamEvents += 1;
      if (this.streamEvents > MAX_STREAM_EVENTS) {
        const index = this.buffer.findIndex((item) => item.msg.type === "stream_event");
        if (index >= 0) {
          this.buffer.splice(index, 1);
          this.streamEvents -= 1;
        }
      }
    }
    this.buffer.push(entry);
    if (this.buffer.length > MAX_BUFFER) this.buffer.splice(0, this.buffer.length - MAX_BUFFER);
    this.emit("event", entry);

    if (msg.type === "result" && (this.state === "running" || this.state === "requires_action")) {
      this.setState("idle");
    }
    return entry;
  }

  eventsAfter(after = 0) {
    return this.buffer.filter((entry) => entry.seq > after);
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    if (state === "running") this.runningSince = Date.now();
    if (state === "running" || state === "requires_action" || state === "idle") {
      this.emitMessage({ type: "system", subtype: "session_state_changed", state });
    }
    this.manager?.emit("session.state", this.summary());
  }

  // ---- lifecycle -----------------------------------------------------------------
  async start() {
    if (this.alive) return;
    if (this.starting) return this.starting;
    const wasPersisted = this.persisted;
    const run = (async () => {
      this.startError = null;
      this.setState("starting");
      try {
        await this.onStart();
        if (this.starting !== run) {
          if (!this.alive) throw new Error("the session was closed while it was starting");
          return;
        }
        this.started = true;
        if (wasPersisted) await this.applyStoredControls();
        if (this.state === "starting") this.setState("idle");
      } catch (error) {
        if (this.starting === run) {
          this.started = false;
          this.startError = error.message;
          this.emitMessage({ type: "wh_error", where: "start", message: error.message, stderr: this.stderr.slice(-20) });
          this.setState("closed");
        }
        throw error;
      } finally {
        if (this.starting === run) this.starting = null;
      }
    })();
    this.starting = run;
    return run;
  }

  /** Re-apply model, permissionMode and effort stored in `meta` after a resume. */
  async applyStoredControls() {
    const caps = this.capabilities;
    if (this.meta.model && this.meta.model !== "default" && caps?.models !== false) {
      await this.onControl("setModel", { model: this.meta.model });
    }
    if (this.meta.permissionMode && this.meta.permissionMode !== "default" && caps?.permissionModes) {
      await this.onControl("setPermissionMode", { mode: this.meta.permissionMode });
    }
    if (this.meta.effort && caps?.effort !== false) {
      await this.onControl("setEffort", { effort: this.meta.effort });
    }
  }

  async ensureStarted() {
    if (!this.alive) await this.start();
  }

  close() {
    const wasAlive = this.alive || this.state !== "closed";
    this.started = false;
    this.starting = null;
    this.cancelAllPending("session closed");
    this.backgroundTasks = 0;
    this.agentTasks = 0;
    const exited = Promise.resolve(this.onClose()).catch(() => {});
    this.setState("closed");
    if (wasAlive) this.emitMessage({ type: "wh_closed" });
    return exited;
  }

  /** Report an unexpected child-process exit to attached views; the next message starts it again. */
  handleProcessExit(error) {
    if (!this.alive && this.state === "closed") return;
    if (error) {
      this.emitMessage({
        type: "wh_error",
        where: "process",
        message: error.message || String(error),
        stderr: this.stderr.slice(-20),
      });
    }
    this.close();
  }

  detach() {
    const exited = this.close();
    this.emit("detached");
    return exited;
  }

  async restart(patch = {}) {
    Object.assign(this.meta, patch);
    await this.close();
    await this.start();
  }

  // ---- user input ----------------------------------------------------------------
  async sendUser({ text = "", images = [], priority, uuid, source = "user" } = {}) {
    const caps = this.capabilities;
    const shown = [];
    const files = [];
    const named = [];
    for (const item of images) {
      const mediaType = String(item.mediaType || "");
      const name = String(item.name || "file").replace(/[\r\n"]+/g, " ");
      if (mediaType.startsWith("image/")) {
        if (caps && caps.images === false) throw new UnsupportedError("images", this.agentLabel);
        shown.push(item);
      } else if (mediaType === "application/pdf") {
        if (caps && caps.files === false) throw new UnsupportedError("files", this.agentLabel);
        if (Buffer.byteLength(String(item.data || ""), "base64") > MAX_PDF_BYTES) {
          throw new Error(`${name} is too large (PDF: max 10 MB)`);
        }
        files.push({ kind: "pdf", name, mediaType, data: item.data });
        named.push(name);
      } else {
        if (caps && caps.files === false) throw new UnsupportedError("files", this.agentLabel);
        const bytes = Buffer.from(String(item.data || ""), "base64");
        if (bytes.length > MAX_TEXT_BYTES) throw new Error(`${name} is too large (text: max 500 KB)`);
        files.push({ kind: "text", name, mediaType, text: bytes.toString("utf8") });
        named.push(name);
      }
    }
    if (!text && !shown.length && !files.length) throw new Error("empty message");

    await this.ensureStarted();

    const shownText = named.length ? [text, ...named.map((name) => `[${name}]`)].filter(Boolean).join("\n\n") : text;
    const fullText = files.length
      ? [
          ...files.filter((f) => f.kind === "text").map((f) => `<file name="${f.name}">\n${f.text}\n</file>`),
          text,
        ].filter(Boolean).join("\n\n")
      : text;

    const messageUuid = uuid || randomUUID();
    this.lastActive = Date.now();
    this.emitMessage({
      type: "wh_user_message",
      uuid: messageUuid,
      text: shownText,
      images: shown.map((image) => ({ mediaType: image.mediaType, name: image.name, data: image.data })),
      priority: priority || null,
      at: Date.now(),
    });
    if (this.state === "idle") this.setState("running");
    this.manager?.emit("session.sent", { id: this.id, source });
    await this.onSend({
      text: fullText,
      rawText: text,
      shownText,
      images: shown,
      files,
      attachments: images,
      priority: priority || null,
      uuid: messageUuid,
      source,
    });
    return { uuid: messageUuid };
  }

  async interrupt() {
    if (!this.alive) return { interrupted: false };
    if (this.capabilities && this.capabilities.interrupt === false) {
      throw new UnsupportedError("interrupt", this.agentLabel);
    }
    this.cancelAllPending("interrupted");
    const receipt = await this.onInterrupt();
    return { interrupted: true, receipt: receipt || null };
  }

  // ---- control -------------------------------------------------------------------
  #assertControlSupported(op) {
    if (!SUPPORTED_CONTROLS.has(op)) throw new UnsupportedError(op, this.agentLabel);
    const caps = this.capabilities;
    if (!caps) return;
    if ((op === "setModel" || op === "models") && !caps.models) throw new UnsupportedError(op, this.agentLabel);
    if (op === "setEffort" && !caps.effort) throw new UnsupportedError(op, this.agentLabel);
    if (op === "setPermissionMode" && !caps.permissionModes) throw new UnsupportedError(op, this.agentLabel);
    if (op === "commands" && !caps.commands) throw new UnsupportedError(op, this.agentLabel);
    if (op === "context" && !caps.contextUsage) throw new UnsupportedError(op, this.agentLabel);
    if (op === "usage" && !caps.usage) throw new UnsupportedError(op, this.agentLabel);
  }

  async control(op, args = {}) {
    this.#assertControlSupported(op);
    if (!this.alive) throw new Error("session is not running");
    switch (op) {
      case "setModel":
        await this.onControl(op, args);
        this.meta.model = args.model;
        if (this.init && args.model && args.model !== "default") this.init.model = args.model;
        return { ok: true };
      case "setPermissionMode":
        await this.onControl(op, args);
        this.meta.permissionMode = args.mode;
        if (this.init) this.init.permissionMode = args.mode;
        this.manager?.emit("session.state", this.summary());
        return { ok: true };
      case "setEffort":
        await this.onControl(op, args);
        this.meta.effort = args.effort || null;
        if (this.init) this.init.effort = this.meta.effort;
        return { ok: true };
      default:
        return this.onControl(op, args);
    }
  }

  // ---- permissions / questions ---------------------------------------------------
  requestPermission(toolName, input, opts = {}) {
    if (this.capabilities?.alwaysAllow === "emulated" && this.sessionAllowedTools.has(toolName)) {
      return Promise.resolve({ behavior: "allow", emulated: true });
    }
    return new Promise((resolve) => {
      const id = opts.requestId || randomUUID();
      const suggestions = opts.suggestions ?? (
        this.capabilities?.alwaysAllow && this.capabilities.alwaysAllow !== "none"
          ? [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName }] }]
          : undefined
      );
      const request = {
        id,
        kind: "permission",
        toolName,
        input,
        ...publicRequest(opts),
        ...(suggestions ? { suggestions } : {}),
        at: Date.now(),
      };
      this.registerPending(id, request, resolve, opts.signal, () => ({ behavior: "deny", cancelled: true, message: "Request cancelled" }));
    });
  }

  requestElicitation(requestData, opts = {}) {
    return new Promise((resolve) => {
      const id = opts.requestId || randomUUID();
      const request = { id, kind: "elicitation", ...requestData, at: Date.now() };
      this.registerPending(id, request, resolve, opts.signal, () => ({ action: "cancel", cancelled: true }));
    });
  }

  registerPending(id, request, resolve, signal, onCancel = () => ({ behavior: "cancelled", cancelled: true })) {
    const entry = { request, resolve, onCancel };
    this.pending.set(id, entry);
    if (this.state === "running") this.state = "requires_action";
    this.emitMessage({ type: "wh_request", request });
    this.emitMessage({ type: "system", subtype: "session_state_changed", state: this.state });
    this.manager?.emit("session.attention", { sessionId: this.id, request });
    this.manager?.emit("session.state", this.summary());
    const onAbort = () => {
      if (this.pending.get(id) !== entry) return;
      this.pending.delete(id);
      this.emitMessage({ type: "wh_request_resolved", id, cancelled: true });
      resolve(onCancel());
      if (this.alive && !this.pending.size && this.state === "requires_action") this.setState("running");
      else this.manager?.emit("session.state", this.summary());
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  }

  respond(id, answer) {
    const entry = this.pending.get(id);
    if (!entry) throw new Error("request is no longer pending");
    this.pending.delete(id);
    if (this.capabilities?.alwaysAllow === "emulated" && answer?.behavior === "allow" && Array.isArray(answer.updatedPermissions)) {
      for (const item of answer.updatedPermissions) {
        for (const rule of item?.rules || []) {
          if (rule?.toolName) this.sessionAllowedTools.add(rule.toolName);
        }
      }
      if (entry.request?.toolName && answer.updatedPermissions.length) {
        this.sessionAllowedTools.add(entry.request.toolName);
      }
    }
    this.emitMessage({ type: "wh_request_resolved", id, answer: summarizeAnswer(answer) });
    entry.resolve(answer);
    if (!this.pending.size && this.state === "requires_action") this.setState("running");
    else this.manager?.emit("session.state", this.summary());
  }

  cancelAllPending(reason) {
    if (!this.pending.size) return;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      try { entry.resolve(entry.onCancel()); } catch { /* ignore */ }
      this.emitMessage({ type: "wh_request_resolved", id, cancelled: true, reason });
    }
    if (this.alive && !this.pending.size && this.state === "requires_action") {
      this.setState("running");
    }
  }

  // ---- protocol hooks for driver subclasses --------------------------------------
  async onStart() {}

  async onSend(_message) {
    throw new UnsupportedError("sendUser", this.agentLabel);
  }

  async onInterrupt() {
    return null;
  }

  async onControl(op, _args) {
    if (op === "setModel" || op === "setPermissionMode" || op === "setEffort") return { ok: true };
    throw new UnsupportedError(op, this.agentLabel);
  }

  async onClose() {}
}

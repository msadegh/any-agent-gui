// NDJSON JSON-RPC transport over a child process's stdio.
// Supports envelopes with or without `"jsonrpc": "2.0"` (Codex and ZCode omit it; ZCode rejects unknown fields),
// unbounded multi-megabyte lines, outgoing request timeouts, incoming notifications, agent→client requests
// (answering -32601 for unknown methods), a stderr ring buffer, and staged shutdown (stdin EOF → SIGTERM → SIGKILL by PID).
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export const METHOD_NOT_FOUND = -32601;
export const INTERNAL_ERROR = -32603;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_STDERR_LINES = 300;

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message || `RPC error (${code})`);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Feed arbitrary Buffer chunks and invoke `onLine(string)` on each `\n` in O(N) total bytes scanned. */
function createLineReader(onLine) {
  let parts = [];
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      let nl;
      while ((nl = buf.indexOf(0x0a, start)) !== -1) {
        const slice = buf.subarray(start, nl);
        const full = parts.length ? Buffer.concat([...parts, slice]) : slice;
        parts = [];
        const trimmed = full.length && full[full.length - 1] === 0x0d ? full.subarray(0, -1) : full;
        onLine(trimmed.toString("utf8"));
        start = nl + 1;
      }
      if (start < buf.length) parts.push(buf.subarray(start));
    },
    flush() {
      if (!parts.length) return;
      const full = Buffer.concat(parts);
      parts = [];
      const trimmed = full.length && full[full.length - 1] === 0x0d ? full.subarray(0, -1) : full;
      if (trimmed.length) onLine(trimmed.toString("utf8"));
    },
  };
}

function waitOrExit(exited, ms) {
  let timer;
  return Promise.race([
    exited.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export class RpcConnection extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} [opts.command]
   * @param {string[]} [opts.args]
   * @param {string} [opts.cwd]
   * @param {Record<string, string>} [opts.env]
   * @param {import("node:child_process").ChildProcess} [opts.child]
   * @param {boolean} [opts.jsonrpc=true]   include `"jsonrpc": "2.0"` in every frame
   * @param {number} [opts.timeout=60000]   default outgoing request timeout in ms (0 = no timeout)
   * @param {number} [opts.maxStderrLines=300]
   * @param {Function | Record<string, Function>} [opts.onRequest]
   * @param {Function} [opts.onNotification]
   */
  constructor(opts = {}) {
    super();
    this.jsonrpc = opts.jsonrpc !== false;
    this.defaultTimeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxStderrLines = opts.maxStderrLines ?? DEFAULT_MAX_STDERR_LINES;
    this.stderr = [];
    this.pending = new Map(); // id -> { resolve, reject, timer, cleanup }
    this.handlers = new Map();
    this.fallbackHandler = null;
    this.nextId = 0;
    this.closed = false;
    this.closing = null;
    this.exitInfo = null;
    this.spawnError = null;

    if (typeof opts.onRequest === "function") {
      this.fallbackHandler = opts.onRequest;
    } else if (opts.onRequest && typeof opts.onRequest === "object") {
      for (const [method, fn] of Object.entries(opts.onRequest)) {
        if (typeof fn === "function") this.handlers.set(method, fn);
      }
    }
    if (typeof opts.onNotification === "function") {
      this.on("notification", opts.onNotification);
    }

    this.child = opts.child || spawn(opts.command, opts.args || [], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutReader = createLineReader((line) => this.#onStdoutLine(line));
    const stderrReader = createLineReader((line) => this.#pushStderr(line));

    this.child.stdout?.on("data", (chunk) => stdoutReader.push(chunk));
    this.child.stdout?.on("end", () => stdoutReader.flush());
    this.child.stderr?.on("data", (chunk) => stderrReader.push(chunk));
    this.child.stderr?.on("end", () => stderrReader.flush());
    this.child.stdin?.on("error", () => { /* broken pipe during shutdown is expected */ });

    this.exited = new Promise((resolve) => {
      const finish = (code, signal, error) => {
        if (this.exitInfo) return;
        stdoutReader.flush();
        stderrReader.flush();
        this.closed = true;
        this.exitInfo = { code: code ?? null, signal: signal ?? null, error: error || null };
        const reason = error
          ? error
          : new Error(`RPC process exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`);
        this.#rejectAllPending(reason);
        this.emit("exit", this.exitInfo);
        this.emit("close", this.exitInfo);
        resolve(this.exitInfo);
      };
      this.child.once("error", (error) => {
        this.spawnError = error;
        if (this.listenerCount("error") > 0) this.emit("error", error);
        finish(null, null, error);
      });
      this.child.once("exit", (code, signal) => finish(code, signal, null));
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        finish(this.child.exitCode, this.child.signalCode, null);
      }
    });
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get alive() {
    return !this.closed && this.child?.exitCode === null && this.child?.signalCode === null;
  }

  /** Register a handler for an agent→client request method. */
  handle(method, fn) {
    if (fn) this.handlers.set(method, fn);
    else this.handlers.delete(method);
    return this;
  }

  #pushStderr(line) {
    this.stderr.push(line);
    if (this.stderr.length > this.maxStderrLines) this.stderr.shift();
    this.emit("stderr", line);
  }

  #envelope(fields) {
    return this.jsonrpc ? { jsonrpc: "2.0", ...fields } : fields;
  }

  #write(frame) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw this.spawnError || new Error("RPC connection is closed");
    }
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Send a notification (no response expected). */
  notify(method, params) {
    const body = { method, ...(params !== undefined ? { params } : {}) };
    this.#write(this.#envelope(body));
  }

  /** Send a request and resolve with `result` (or reject on `error`, timeout, abort or process exit). */
  request(method, params, { timeout = this.defaultTimeout, signal } = {}) {
    if (this.closed) {
      return Promise.reject(this.spawnError || new Error("RPC connection is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new Error(`RPC request "${method}" aborted`));
    }
    const id = ++this.nextId;
    const body = { id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        this.#takePending(id);
        reject(signal.reason || new Error(`RPC request "${method}" aborted`));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      if (timeout && Number.isFinite(timeout) && timeout > 0) {
        timer = setTimeout(() => {
          if (!this.#takePending(id)) return;
          reject(new Error(`RPC request "${method}" timed out after ${timeout}ms`));
        }, timeout);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup });
      try {
        this.#write(this.#envelope(body));
      } catch (error) {
        this.#takePending(id);
        reject(error);
      }
    });
  }

  #takePending(id) {
    let key = id;
    if (!this.pending.has(key) && typeof id === "string" && /^\d+$/.test(id)) key = Number(id);
    const entry = this.pending.get(key);
    if (!entry) return null;
    this.pending.delete(key);
    entry.cleanup();
    return entry;
  }

  #rejectAllPending(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error);
    }
  }

  #onStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (error) {
      this.emit("invalidLine", trimmed, error);
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const hasMethod = typeof msg.method === "string";
    const hasId = msg.id !== undefined && msg.id !== null;

    if (hasMethod && hasId) {
      this.#handleAgentRequest(msg);
      return;
    }
    if (hasMethod) {
      this.emit("notification", msg.method, msg.params, msg);
      return;
    }
    if (hasId) {
      const entry = this.#takePending(msg.id);
      if (!entry) return;
      if (msg.error) {
        const err = msg.error;
        entry.reject(new RpcError(err.code ?? INTERNAL_ERROR, err.message || "RPC error", err.data));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  async #handleAgentRequest(msg) {
    const { id, method, params } = msg;
    const handler = this.handlers.get(method);
    if (!handler && !this.fallbackHandler) {
      this.#tryReplyError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }
    try {
      const result = handler ? await handler(params, id, msg) : await this.fallbackHandler(method, params, id, msg);
      this.#tryWrite(this.#envelope({ id, result: result === undefined ? null : result }));
    } catch (error) {
      const code = Number.isInteger(error?.code) ? error.code : INTERNAL_ERROR;
      this.#tryReplyError(id, code, error?.message || "Internal error", error?.data);
    }
  }

  #tryReplyError(id, code, message, data) {
    const error = { code, message, ...(data !== undefined ? { data } : {}) };
    this.#tryWrite(this.#envelope({ id, error }));
  }

  #tryWrite(frame) {
    try {
      this.#write(frame);
    } catch { /* process closed before reply could be written */ }
  }

  /**
   * Stop the child process cleanly: close stdin first, wait, then SIGTERM by PID, wait, then SIGKILL by PID.
   * Never uses pkill.
   */
  close({ stdinWaitMs = 1000, termWaitMs = 1000, killWaitMs = 1000 } = {}) {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.closed = true;
      this.#rejectAllPending(new Error("RPC connection closed"));
      if (this.exitInfo || this.child.exitCode !== null || this.child.signalCode !== null) {
        return this.exitInfo;
      }
      try {
        this.child.stdin?.end();
      } catch { /* ignore */ }
      if (await waitOrExit(this.exited, stdinWaitMs)) return this.exitInfo;

      const pid = this.child?.pid;
      if (typeof pid === "number" && pid > 0) {
        try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
      }
      if (await waitOrExit(this.exited, termWaitMs)) return this.exitInfo;

      if (typeof pid === "number" && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
      await waitOrExit(this.exited, killWaitMs);
      try { this.child.stdout?.destroy(); } catch { /* ignore */ }
      try { this.child.stderr?.destroy(); } catch { /* ignore */ }
      return this.exitInfo;
    })();
    return this.closing;
  }
}

export function createRpc(opts) {
  return new RpcConnection(opts);
}

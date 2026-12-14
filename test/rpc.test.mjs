import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { METHOD_NOT_FOUND, RpcError, createRpc } from "../server/lib/drivers/rpc.mjs";

const fixture = fileURLToPath(new URL("./fixtures/fake-rpc-child.mjs", import.meta.url));

test("rpc: JSON-RPC 2.0 requests, errors, timeouts, notifications, agent→client requests and -32601", async () => {
  const notifications = [];
  const rpc = createRpc({
    command: process.execPath,
    args: [fixture, "--rpc-child"],
    jsonrpc: true,
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: {
      "session/readReplyLanguage": async () => ({ language: "fa" }),
      "interaction/ zeroId": async (params) => ({ got: params.value }),
    },
  });
  rpc.handle("session/requestPermission", async (params) => ({ decision: "accept", tool: params.tool }));

  try {
    // Outgoing request / response with jsonrpc: "2.0".
    const echoed = await rpc.request("echo", { hello: "world" });
    assert.deepEqual(echoed, { echoed: { hello: "world" }, hadJsonrpc: true });

    // Server→client notification + client→server notification.
    await rpc.request("emitNotification", { method: "session/update", payload: { step: 1 } });
    rpc.notify("client/ping", { seq: 9 });
    for (let i = 0; i < 40 && notifications.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(notifications, [
      { method: "session/update", params: { step: 1 } },
      { method: "server/pong", params: { seq: 9 } },
    ]);

    // Agent→client request with string id and numeric id 0.
    const answered = await rpc.request("askClient", {
      reqId: "perm-req-7",
      method: "session/requestPermission",
      payload: { tool: "Bash" },
    });
    assert.deepEqual(answered.clientReply, {
      jsonrpc: "2.0",
      id: "perm-req-7",
      result: { decision: "accept", tool: "Bash" },
    });

    const zeroId = await rpc.request("askClient", {
      reqId: 0,
      method: "session/readReplyLanguage",
      payload: {},
    });
    assert.deepEqual(zeroId.clientReply, {
      jsonrpc: "2.0",
      id: 0,
      result: { language: "fa" },
    });

    // Unknown agent→client request gets -32601 Method not found.
    const unknown = await rpc.request("askClient", {
      reqId: "unk-1",
      method: "nonexistent/method",
      payload: {},
    });
    assert.equal(unknown.clientReply.id, "unk-1");
    assert.equal(unknown.clientReply.error.code, METHOD_NOT_FOUND);
    assert.match(unknown.clientReply.error.message, /Method not found/);

    // Remote RPC error surfaces as RpcError with code and data.
    await assert.rejects(
      rpc.request("fail"),
      (err) => err instanceof RpcError && err.code === -32001 && err.data?.detail === 42,
    );

    // Per-call timeout rejects promptly while connection remains usable.
    await assert.rejects(rpc.request("hang", {}, { timeout: 60 }), /timed out/);
    const stillAlive = await rpc.request("echo", { ok: true });
    assert.equal(stillAlive.echoed.ok, true);
  } finally {
    await rpc.close();
  }
  assert.equal(rpc.alive, false);
});

test("rpc: jsonrpc:false omits the jsonrpc field on requests, notifications and responses (ZCode / Codex envelope)", async () => {
  const rpc = createRpc({
    command: process.execPath,
    args: [fixture, "--rpc-child", "--no-jsonrpc"],
    jsonrpc: false,
    onRequest: {
      "session/requestRuntimePreferences": () => ({
        askUserQuestionAutoResolutionEnabled: false,
        agentAlwaysBackgroundEnabled: false,
      }),
    },
  });

  try {
    const echoed = await rpc.request("echo", { v4: true });
    assert.deepEqual(echoed, { echoed: { v4: true }, hadJsonrpc: false });

    const prefReply = await rpc.request("askClient", {
      reqId: 12,
      method: "session/requestRuntimePreferences",
      payload: {},
    });
    assert.equal(Object.hasOwn(prefReply.clientReply, "jsonrpc"), false);
    assert.deepEqual(prefReply.clientReply.result, {
      askUserQuestionAutoResolutionEnabled: false,
      agentAlwaysBackgroundEnabled: false,
    });

    const notFound = await rpc.request("askClient", {
      reqId: 13,
      method: "unknown/op",
      payload: {},
    });
    assert.equal(Object.hasOwn(notFound.clientReply, "jsonrpc"), false);
    assert.equal(notFound.clientReply.error.code, -32601);
  } finally {
    await rpc.close();
  }
});

test("rpc: handles a single NDJSON line of several megabytes and captures stderr in a ring buffer", async () => {
  const rpc = createRpc({
    command: process.execPath,
    args: [fixture, "--rpc-child"],
    maxStderrLines: 5,
  });

  try {
    // 5 MB single NDJSON line containing multi-byte Persian UTF-8 text.
    const big = await rpc.request("bigLine", { bytes: 5 * 1024 * 1024 });
    assert.equal(big.payload.length, big.length);
    assert.ok(Buffer.byteLength(big.payload, "utf8") >= 5 * 1024 * 1024);
    assert.ok(big.payload.startsWith("سلام-دنیا-"));

    // Send a multi-MB payload TO the child as well and receive it back intact.
    const echoedBig = await rpc.request("echo", { blob: big.payload });
    assert.equal(echoedBig.echoed.blob.length, big.length);

    // Stderr ring buffer keeps the most recent maxStderrLines (5) lines.
    await rpc.request("writeStderr", { lines: ["l1", "l2", "l3", "l4", "l5", "l6", "l7"] });
    for (let i = 0; i < 40 && rpc.stderr.length < 5; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Wait briefly in case trailing lines are still flushing from the OS pipe.
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(rpc.stderr, ["l3", "l4", "l5", "l6", "l7"]);
  } finally {
    await rpc.close();
  }
});

test("rpc: close() escalates from stdin EOF to SIGTERM to SIGKILL by PID", async () => {
  // 1. Exits on stdin EOF.
  const onEof = createRpc({ command: process.execPath, args: [fixture, "--rpc-child", "--shutdown=eof"] });
  await onEof.request("echo", { step: "eof" });
  const eofExit = await onEof.close({ stdinWaitMs: 500, termWaitMs: 500, killWaitMs: 500 });
  assert.equal(eofExit.code, 0);

  // 2. Ignores stdin EOF, stops at the SIGTERM stage (without waiting out termWaitMs for SIGKILL).
  const onTerm = createRpc({ command: process.execPath, args: [fixture, "--rpc-child", "--shutdown=sigterm"] });
  await onTerm.request("echo", { step: "sigterm" });
  const t0 = Date.now();
  const termExit = await onTerm.close({ stdinWaitMs: 80, termWaitMs: 4000, killWaitMs: 500 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `ended at SIGTERM stage without waiting 4s for SIGKILL (took ${elapsed}ms)`);
  if (process.platform === "win32") {
    // Windows has no real SIGTERM: process.kill(pid, "SIGTERM") terminates immediately (exit code 1, no handler).
    assert.equal(onTerm.alive, false);
    assert.ok(termExit.code !== null || termExit.signal !== null);
    return;
  }
  assert.equal(termExit.code, 0);

  // 3. POSIX only: ignores both stdin EOF and SIGTERM, terminated by SIGKILL.
  const onKill = createRpc({ command: process.execPath, args: [fixture, "--rpc-child", "--shutdown=sigkill"] });
  await onKill.request("echo", { step: "sigkill" });
  const killExit = await onKill.close({ stdinWaitMs: 80, termWaitMs: 120, killWaitMs: 1000 });
  assert.equal(killExit.signal, "SIGKILL");
  assert.ok(onKill.stderr.includes("ignoring SIGTERM"));
});

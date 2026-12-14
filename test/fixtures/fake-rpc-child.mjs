// Small NDJSON RPC child process used by test/rpc.test.mjs.
// Every script in test/fixtures/ must exit 0 immediately when started without its own flag,
// because `node --test` discovers and runs every `test/**/*.mjs` file.
if (process.argv.includes("--rpc-child")) {
  runChild();
}

function runChild() {
const noJsonrpc = process.argv.includes("--no-jsonrpc");
const shutdownArg = process.argv.find((a) => a.startsWith("--shutdown="));
const shutdownMode = shutdownArg ? shutdownArg.split("=")[1] : "eof";

let keepAlive = null;
if (shutdownMode === "sigterm" || shutdownMode === "sigkill") {
  keepAlive = setInterval(() => {}, 10_000);
}
if (shutdownMode === "sigterm") {
  process.on("SIGTERM", () => {
    clearInterval(keepAlive);
    process.exit(0);
  });
} else if (shutdownMode === "sigkill") {
  process.on("SIGTERM", () => {
    process.stderr.write("ignoring SIGTERM\n");
  });
}

const pendingClientCalls = new Map();

function send(obj) {
  const frame = noJsonrpc ? obj : { jsonrpc: "2.0", ...obj };
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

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
  if (shutdownMode === "eof") process.exit(0);
});

function handleLine(line) {
  if (!line) return;
  const msg = JSON.parse(line);
  if (noJsonrpc && Object.hasOwn(msg, "jsonrpc")) {
    if (msg.id !== undefined) {
      send({ id: msg.id, error: { code: -32600, message: "unexpected jsonrpc field" } });
    }
    return;
  }

  // Response from the client to one of our agent→client requests.
  if (msg.method === undefined && msg.id !== undefined) {
    const waiter = pendingClientCalls.get(msg.id);
    if (waiter) {
      pendingClientCalls.delete(msg.id);
      waiter(msg);
    }
    return;
  }

  // Notification from the client.
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === "client/ping") {
      send({ method: "server/pong", params: msg.params });
    }
    return;
  }

  // Request from the client.
  const { id, method, params = {} } = msg;
  if (method === "echo") {
    send({ id, result: { echoed: params, hadJsonrpc: Object.hasOwn(msg, "jsonrpc") } });
  } else if (method === "emitNotification") {
    send({ method: params.method, params: params.payload });
    send({ id, result: { ok: true } });
  } else if (method === "askClient") {
    const reqId = params.reqId ?? "srv-req-1";
    pendingClientCalls.set(reqId, (clientReply) => {
      send({ id, result: { clientReply } });
    });
    send({ id: reqId, method: params.method, params: params.payload });
  } else if (method === "bigLine") {
    const bytes = Math.max(1, Number(params.bytes) || 4 * 1024 * 1024);
    const unit = "سلام-دنیا-0123456789-abcdef|";
    const text = unit.repeat(Math.ceil(bytes / Buffer.byteLength(unit, "utf8")));
    send({ id, result: { length: text.length, sample: text.slice(0, 27), payload: text } });
  } else if (method === "writeStderr") {
    for (const entry of params.lines || []) process.stderr.write(`${entry}\n`);
    send({ id, result: { count: (params.lines || []).length } });
  } else if (method === "fail") {
    send({ id, error: { code: -32001, message: "deliberate failure", data: { detail: 42 } } });
  } else if (method === "hang") {
    // Intentionally never respond.
  } else {
    send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
}
}

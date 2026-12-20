// Agent-aware route handlers: agent discovery, merged session list, per-agent session open/create,
// catalog dispatch, and rename/fork/delete/tag dispatch with fallbacks. Plain functions so tests
// can exercise the full routing and fallback behaviour in-process without starting an HTTP server.
import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { deriveTitle } from "./title.mjs";
import { UnsupportedError } from "./drivers/agent-session.mjs";

const DEFAULT_LIST_TIMEOUT_MS = 3_000;
const DEFAULT_LIST_CACHE_MS = 10_000;
const DEFAULT_CATALOG_CACHE_MS = 5 * 60_000;

function withTimeout(promise, ms, message) {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

class DefaultHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createAgentRoutes({
  config,
  agents,
  manager,
  store,
  HttpError = DefaultHttpError,
  workspaceRoot = () => config.workspaceRoot || config.defaultCwd,
  listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
  listCacheMs = DEFAULT_LIST_CACHE_MS,
  catalogCacheMs = DEFAULT_CATALOG_CACHE_MS,
}) {
  const listCache = new Map(); // `${agentId}\0${dir}\0${limit}` -> { at, fresh, items }
  const catalogCache = new Map(); // `${agentId}\0${cwd}` -> { at, data }
  const catalogInflight = new Map();

  const invalidateListCache = (agentId) => {
    for (const [key, entry] of listCache) {
      if (!agentId || key.startsWith(`${agentId}\0`)) entry.fresh = false;
    }
  };

  const invalidateCatalogCache = (agentId) => {
    if (!agentId) {
      catalogCache.clear();
      return;
    }
    for (const key of [...catalogCache.keys()]) {
      if (key.startsWith(`${agentId}\0`)) catalogCache.delete(key);
    }
  };

  manager?.on?.("sessions.changed", () => invalidateListCache());

  function normalizeSessionInfo(info) {
    const id = info.sessionId;
    const agentId = info.agentId || agents.forSession(id).agentId || "claude";
    const meta = store.sessionMeta(id);
    const live = manager.get(id);
    return {
      id,
      agentId,
      // info.summary is the *last prompt* for Claude when there is no custom title, so it is not used for Claude titles.
      title: info.customTitle || info.title || meta.title || (agentId !== "claude" && info.summary ? info.summary : "") || deriveTitle(info.firstPrompt),
      summary: info.summary,
      firstPrompt: info.firstPrompt,
      cwd: info.cwd,
      gitBranch: info.gitBranch,
      tag: info.tag,
      lastModified: info.lastModified,
      createdAt: info.createdAt,
      fileSize: info.fileSize,
      pinned: store.data.pins.includes(id),
      archived: store.data.archived.includes(id),
      state: live?.state || "closed",
      pending: live ? live.pending.size : 0,
    };
  }

  async function listForAgent(entry, { dir, limit, force }) {
    if (!entry.available || !entry.instance?.listSessions) return [];
    if (entry.id === "claude") {
      try {
        const raw = await entry.instance.listSessions({ cwd: dir, limit });
        return (Array.isArray(raw) ? raw : []).map((item) => ({
          ...item,
          agentId: "claude",
          sessionId: agents.publicId("claude", item.sessionId),
        }));
      } catch {
        return [];
      }
    }
    const cacheable = listCacheMs > 0;
    const key = `${entry.id}\0${dir || ""}\0${limit}`;
    const cached = listCache.get(key);
    if (cacheable && !force && cached?.fresh && Date.now() - cached.at < listCacheMs) {
      return cached.items;
    }
    try {
      const raw = await withTimeout(
        Promise.resolve(entry.instance.listSessions({ cwd: dir, limit })),
        listTimeoutMs,
        `${entry.id} listSessions timed out`,
      );
      const items = (Array.isArray(raw) ? raw : []).map((item) => ({
        ...item,
        agentId: entry.id,
        sessionId: agents.publicId(entry.id, item.sessionId),
      }));
      if (cacheable) listCache.set(key, { at: Date.now(), fresh: true, items });
      return items;
    } catch {
      return cached?.items || [];
    }
  }

  async function listAgents() {
    return {
      defaultAgent: agents.defaultAgent,
      agents: agents.list(),
    };
  }

  async function testAgent(agentId) {
    const entry = agents.get(agentId);
    if (!entry) throw new HttpError(404, `unknown agent: ${agentId}`);
    if (!entry.available || !entry.instance?.test) {
      return { agent: agentId, ok: false, error: entry.problem || `Agent "${agentId}" is not available` };
    }
    const res = await entry.instance.test();
    if (res?.version) entry.version = res.version;
    return { agent: agentId, ...res };
  }

  async function getCatalog({ cwd, agent: requestedAgent, force = false } = {}) {
    const agentId = requestedAgent || "claude";
    const entry = agents.get(agentId);
    if (!entry) throw new HttpError(404, `unknown agent: ${agentId}`);
    if (!entry.available || !entry.instance?.catalog) {
      throw new HttpError(503, entry.problem || `agent "${agentId}" is not available`);
    }
    const folder = cwd || config.defaultCwd;
    if (agentId === "claude") {
      return entry.instance.catalog({ cwd: folder, force });
    }
    const key = `${agentId}\0${folder}`;
    const cached = catalogCache.get(key);
    if (!force && cached && Date.now() - cached.at < catalogCacheMs) return cached.data;
    if (catalogInflight.has(key)) return catalogInflight.get(key);
    const promise = Promise.resolve(entry.instance.catalog({ cwd: folder, force }))
      .then((raw) => {
        const data = {
          models: [],
          commands: [],
          agents: [],
          mcp: [],
          account: null,
          loadedAt: Date.now(),
          ...(raw || {}),
          agentId,
          capabilities: raw?.capabilities || entry.capabilities || null,
        };
        catalogCache.set(key, { at: Date.now(), data });
        return data;
      })
      .finally(() => catalogInflight.delete(key));
    catalogInflight.set(key, promise);
    return promise;
  }

  async function listSessions({ cwd, limit = 300, force = false } = {}) {
    const dir = cwd || undefined;
    const perAgent = await Promise.all(
      agents.entries().map((entry) => listForAgent(entry, { dir, limit, force })),
    );
    const seen = new Set();
    const list = [];
    for (const items of perAgent) {
      for (const info of items) {
        if (!info?.sessionId || seen.has(info.sessionId)) continue;
        seen.add(info.sessionId);
        list.push(normalizeSessionInfo(info));
      }
    }
    // Draft/new sessions that are alive (or already hold messages/title) but have no transcript yet.
    for (const live of manager.sessions.values()) {
      if (seen.has(live.id) || (dir && live.cwd !== dir)) continue;
      if (!live.alive && !live.buffer.length && !live.meta.title) continue; // untouched draft
      list.push({
        id: live.id,
        agentId: live.agentId || live.meta?.agentId || "claude",
        // not in the transcript list yet: name it from the first message until a title arrives
        title: live.meta.title || deriveTitle(live.buffer.find((entry) => entry.msg.type === "wh_user_message")?.msg.text),
        cwd: live.cwd,
        lastModified: live.lastActive,
        state: live.state,
        pending: live.pending.size,
        pinned: store.data.pins.includes(live.id),
        archived: store.data.archived.includes(live.id),
        draft: true,
      });
    }
    list.sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
    return { sessions: list };
  }

  async function createSession({ cwd: rawCwd, meta = {}, start = false } = {}) {
    const agentId = meta?.agentId || agents.defaultAgent || "claude";
    const entry = agents.get(agentId);
    if (!entry) throw new HttpError(404, `unknown agent: ${agentId}`);
    if (!entry.available || !entry.instance) {
      throw new HttpError(400, entry.problem || `agent "${agentId}" is not available`);
    }
    const scratch = Boolean(meta?.scratch);
    const cwd = scratch ? workspaceRoot() : resolve(rawCwd || config.defaultCwd);
    if (scratch) await mkdir(cwd, { recursive: true });
    const info = await stat(cwd).catch(() => null);
    if (!info?.isDirectory()) throw new HttpError(400, `cwd is not a directory: ${cwd}`);
    const created = manager.create({ cwd, meta: { ...meta, agentId } });
    if (agentId !== "claude") {
      await store.patchSessionMeta(created.id, { agentId });
    }
    if (!scratch) store.touchProject(cwd);
    if (start) await created.start();
    return created.summary();
  }

  async function getSession(rawId, { cwd } = {}) {
    const { id, nativeId, agentId, agent, driver } = agents.forSession(rawId);
    const live = manager.get(id);
    const effectiveCwd = cwd || live?.cwd || undefined;
    let history = [];
    let info = null;
    if (driver?.history) {
      try {
        history = (await driver.history(nativeId, { cwd: effectiveCwd })) || [];
      } catch { /* draft or no transcript */ }
    }
    if (driver?.info) {
      try {
        info = await driver.info(nativeId, { cwd: effectiveCwd });
      } catch { /* ignore */ }
    }
    let recoveredCwd;
    if (!info?.cwd && (history.length || info) && driver?.recoverCwd) {
      recoveredCwd = await driver.recoverCwd(nativeId).catch(() => undefined);
    }
    const meta = {
      ...store.sessionMeta(id),
      ...(live?.meta || {}),
      agentId,
    };
    const entries = live
      ? live.buffer.filter((entry) => entry.msg.type !== "stream_event" || entry.seq > live.seq - 80)
      : [];
    return {
      id,
      agentId,
      capabilities: agent?.capabilities || null,
      cwd: info?.cwd || live?.cwd || recoveredCwd || cwd || config.defaultCwd,
      info: info ? normalizeSessionInfo({ ...info, sessionId: id, agentId }) : null,
      meta,
      history,
      live: live ? live.summary() : null,
      outbox: live ? undefined : manager.outboxView?.(id) || null,
      buffer: entries.slice(-800),
      seq: live?.seq || 0,
    };
  }

  async function renameSession(rawId, { title: rawTitle, cwd } = {}) {
    const title = String(rawTitle || "").trim();
    if (!title) throw new HttpError(400, "title required");
    const { id, nativeId, agentId, agent, driver } = agents.forSession(rawId);
    const live = manager.get(id);
    const dir = cwd || live?.cwd;
    if (driver?.rename && agent?.capabilities?.rename !== false) {
      try {
        await driver.rename(nativeId, title, { cwd: dir });
        if (store.sessionMeta(id).title) await store.patchSessionMeta(id, { title });
      } catch {
        await store.patchSessionMeta(id, { ...(agentId !== "claude" ? { agentId } : {}), title });
      }
    } else {
      await store.patchSessionMeta(id, { ...(agentId !== "claude" ? { agentId } : {}), title });
    }
    if (live) live.meta.title = title;
    invalidateListCache(agentId);
    manager.emit("sessions.changed");
    return { ok: true };
  }

  async function forkSession(rawId, { cwd, upToMessageId, title } = {}) {
    const { id, nativeId, agentId, agent, driver } = agents.forSession(rawId);
    if (!driver?.fork || agent?.capabilities?.fork === false) {
      throw new UnsupportedError("fork", agent?.label || agentId);
    }
    const dir = cwd || manager.get(id)?.cwd;
    const result = await driver.fork(nativeId, { cwd: dir, upToMessageId, title });
    if (agentId !== "claude" && result?.sessionId) {
      const publicId = agents.publicId(agentId, result.sessionId);
      const rawNative = String(result.sessionId).startsWith(`${agentId}~`)
        ? String(result.sessionId).slice(agentId.length + 1)
        : String(result.sessionId);
      await store.patchSessionMeta(publicId, { agentId, nativeId: rawNative });
      invalidateListCache(agentId);
      manager.emit("sessions.changed");
      return { ...result, sessionId: publicId };
    }
    invalidateListCache(agentId);
    manager.emit("sessions.changed");
    return result;
  }

  async function deleteSession(rawId, { cwd } = {}) {
    const { id, nativeId, agentId, agent, driver } = agents.forSession(rawId);
    if (!driver?.remove || agent?.capabilities?.delete === false) {
      throw new UnsupportedError("delete", agent?.label || agentId);
    }
    const dir = cwd || manager.get(id)?.cwd;
    const exited = manager.remove(id); // also ends the streams attached to it (not awaited: a process can be slow to go)
    await driver.remove(nativeId, { cwd: dir, exited });
    invalidateListCache(agentId);
    manager.emit("sessions.changed");
    return { ok: true };
  }

  async function tagSession(rawId, { tag, cwd } = {}) {
    const { id, nativeId, agentId, agent, driver } = agents.forSession(rawId);
    if (!driver?.tag) {
      throw new UnsupportedError("tag", agent?.label || agentId);
    }
    await driver.tag(nativeId, tag || null, { cwd: cwd || manager.get(id)?.cwd });
    invalidateListCache(agentId);
    manager.emit("sessions.changed");
    return { ok: true };
  }

  async function listSubagents(rawId, { cwd } = {}) {
    const { nativeId, driver } = agents.forSession(rawId);
    if (!driver?.listSubagents) return { agents: [] };
    return { agents: await driver.listSubagents(nativeId, { cwd }) };
  }

  async function getSubagentMessages(rawId, subagentId, { cwd } = {}) {
    const { nativeId, driver } = agents.forSession(rawId);
    if (!driver?.subagentMessages) return { messages: [] };
    return { messages: await driver.subagentMessages(nativeId, subagentId, { cwd }) };
  }

  function register(route) {
    route("GET", "/api/agents", async () => listAgents());
    route("POST", "/api/agents/([^/]+)/test", async ({ params }) => testAgent(params[0]));
    route("GET", "/api/catalog", async ({ query }) =>
      getCatalog({
        cwd: query.get("cwd") || config.defaultCwd,
        agent: query.get("agent") || undefined,
        force: query.get("force") === "1",
      }));
    route("GET", "/api/sessions", async ({ query }) =>
      listSessions({
        cwd: query.get("cwd") || undefined,
        limit: Number(query.get("limit") || 300),
        force: query.get("force") === "1",
      }));
    route("POST", "/api/sessions", async ({ body }) =>
      createSession({ cwd: body.cwd, meta: body.meta || {}, start: Boolean(body.start) }));
    route("GET", "/api/sessions/([^/]+)", async ({ params, query }) =>
      getSession(params[0], { cwd: query.get("cwd") || undefined }));
    route("GET", "/api/sessions/([^/]+)/subagent/([^/]+)", async ({ params, query }) =>
      getSubagentMessages(params[0], params[1], { cwd: query.get("cwd") || undefined }));
    route("GET", "/api/sessions/([^/]+)/subagents", async ({ params, query }) =>
      listSubagents(params[0], { cwd: query.get("cwd") || undefined }));
    route("POST", "/api/sessions/([^/]+)/rename", async ({ params, body }) =>
      renameSession(params[0], { title: body.title, cwd: body.cwd }));
    route("POST", "/api/sessions/([^/]+)/tag", async ({ params, body }) =>
      tagSession(params[0], { tag: body.tag, cwd: body.cwd }));
    route("POST", "/api/sessions/([^/]+)/fork", async ({ params, body }) =>
      forkSession(params[0], { cwd: body.cwd, upToMessageId: body.upToMessageId, title: body.title }));
    route("DELETE", "/api/sessions/([^/]+)", async ({ params, query }) =>
      deleteSession(params[0], { cwd: query.get("cwd") || undefined }));
  }

  return {
    normalizeSessionInfo,
    invalidateListCache,
    invalidateCatalogCache,
    listAgents,
    testAgent,
    getCatalog,
    listSessions,
    createSession,
    getSession,
    renameSession,
    forkSession,
    deleteSession,
    tagSession,
    listSubagents,
    getSubagentMessages,
    register,
  };
}

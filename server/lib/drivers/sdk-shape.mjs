// Builders for the Claude Agent SDK message subset that `web/js/chat/reducer.js` consumes.
// Non-Claude drivers construct their live stream and history messages through these helpers
// rather than hand-writing SDK envelopes. See "The event contract" in docs/DRIVERS.md.
import { randomUUID } from "node:crypto";

export function init({
  model = null,
  permissionMode = "default",
  tools,
  mcp_servers,
  mcpServers,
  skills,
  sessionId = null,
  uuid = randomUUID(),
} = {}) {
  const servers = mcp_servers ?? mcpServers;
  return {
    type: "system",
    subtype: "init",
    uuid,
    ...(sessionId ? { session_id: sessionId } : {}),
    model,
    permissionMode,
    ...(tools !== undefined ? { tools } : {}),
    ...(servers !== undefined ? { mcp_servers: servers } : {}),
    ...(skills !== undefined ? { skills } : {}),
  };
}

export function stateChanged(state, { sessionId = null } = {}) {
  return {
    type: "system",
    subtype: "session_state_changed",
    state,
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}

/** User prompt message (used in `history()` replays so the reducer renders the user's bubble). */
export function userMessage(text, { uuid = randomUUID(), sessionId = null, images = [], timestamp } = {}) {
  const parts = [];
  for (const image of images) {
    parts.push({
      type: "image",
      source: { type: "base64", media_type: image.mediaType || "image/png", data: image.data },
    });
  }
  if (text) parts.push({ type: "text", text });
  const content = parts.length === 1 && parts[0].type === "text" && !images.length ? text : parts;
  return {
    type: "user",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: { role: "user", content },
    ...(timestamp ? { timestamp } : {}),
  };
}

export function assistantBlock(
  messageId,
  block,
  { model = null, uuid = randomUUID(), sessionId = null, parentToolUseId = null, stopReason = null } = {},
) {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: parentToolUseId,
    message: {
      id: messageId,
      role: "assistant",
      model,
      stop_reason: stopReason,
      content: [block],
    },
  };
}

export function toolUse(messageId, id, name, input = {}, opts = {}) {
  return assistantBlock(messageId, { type: "tool_use", id, name, input }, opts);
}

export function toolResult(id, content = "", isError = false, { uuid = randomUUID(), sessionId = null, parentToolUseId = null } = {}) {
  return {
    type: "user",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: parentToolUseId,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, is_error: Boolean(isError) }],
    },
  };
}

/** Tool result whose text triggers the reducer's `"denied"` classification (`is_error: true`). */
export function toolDenied(id, reason = "", opts = {}) {
  const detail = String(reason || "").trim();
  const message = detail ? `Permission denied: ${detail}` : "Permission denied by user.";
  return toolResult(id, message, true, opts);
}

export function result({
  isError = false,
  subtype,
  durationMs = 0,
  numTurns = 1,
  usage = {},
  totalCostUsd = null,
  result: resultText,
  stopReason,
  modelUsage,
  uuid = randomUUID(),
  sessionId = null,
} = {}) {
  const err = Boolean(isError);
  return {
    type: "result",
    uuid,
    ...(sessionId ? { session_id: sessionId } : {}),
    subtype: subtype || (err ? "error_during_execution" : "success"),
    is_error: err,
    duration_ms: Number(durationMs) || 0,
    num_turns: Number(numTurns) || 1,
    usage: {
      input_tokens: Number(usage?.input_tokens) || 0,
      output_tokens: Number(usage?.output_tokens) || 0,
      cache_read_input_tokens: Number(usage?.cache_read_input_tokens) || 0,
      cache_creation_input_tokens: Number(usage?.cache_creation_input_tokens) || 0,
    },
    total_cost_usd: totalCostUsd ?? null,
    ...(modelUsage ? { modelUsage } : {}),
    ...(stopReason !== undefined ? { stop_reason: stopReason } : {}),
    ...(resultText !== undefined ? { result: resultText } : {}),
  };
}

export function error(where, message, stderr = []) {
  return {
    type: "wh_error",
    where: String(where || "stream"),
    message: String(message || "Unknown error"),
    stderr: Array.isArray(stderr) ? stderr : [String(stderr)],
  };
}

function streamEvent(event, { sessionId = null, parentToolUseId = null } = {}) {
  return {
    type: "stream_event",
    uuid: randomUUID(),
    session_id: sessionId,
    parent_tool_use_id: parentToolUseId,
    event,
  };
}

/**
 * Stateful builder for one assistant reply (stable `message.id` across its streamed deltas,
 * finished content blocks, and tool calls).
 *
 * When `emit` is given, every generated message is passed to `emit(msg)` immediately; each
 * method also returns the array of messages it produced. Set `stream: false` when building
 * history messages without `stream_event` deltas.
 */
export function createReply({
  id = randomUUID(),
  model = null,
  sessionId = null,
  parentToolUseId = null,
  stream = true,
  emit = null,
} = {}) {
  const liveStream = Boolean(stream) && !parentToolUseId;
  let started = false;
  let finished = false;
  let nextIndex = 0;
  let openBlock = null; // { index, kind: "text" | "thinking", buffer: string }

  const send = (out, msg) => {
    out.push(msg);
    emit?.(msg);
  };

  const ensureStarted = (out) => {
    if (started || !liveStream) {
      started = true;
      return;
    }
    started = true;
    send(out, streamEvent({ type: "message_start", message: { id, role: "assistant", model } }, { sessionId, parentToolUseId }));
  };

  const closeOpenBlock = (out, stopReason = null) => {
    if (!openBlock) return;
    const { index, kind, buffer } = openBlock;
    openBlock = null;
    if (liveStream) {
      send(out, streamEvent({ type: "content_block_stop", index }, { sessionId, parentToolUseId }));
    }
    const block = kind === "thinking" ? { type: "thinking", thinking: buffer } : { type: "text", text: buffer };
    send(out, assistantBlock(id, block, { model, sessionId, parentToolUseId, stopReason }));
  };

  const pushDelta = (kind, deltaText) => {
    const chunk = String(deltaText ?? "");
    if (!chunk || finished) return [];
    const out = [];
    ensureStarted(out);
    if (openBlock && openBlock.kind !== kind) closeOpenBlock(out);
    if (!openBlock) {
      const index = nextIndex++;
      openBlock = { index, kind, buffer: "" };
      if (liveStream) {
        const contentBlock = kind === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" };
        send(out, streamEvent({ type: "content_block_start", index, content_block: contentBlock }, { sessionId, parentToolUseId }));
      }
    }
    openBlock.buffer += chunk;
    if (liveStream) {
      const delta = kind === "thinking" ? { type: "thinking_delta", thinking: chunk } : { type: "text_delta", text: chunk };
      send(out, streamEvent({ type: "content_block_delta", index: openBlock.index, delta }, { sessionId, parentToolUseId }));
    }
    return out;
  };

  return {
    id,
    text(delta) {
      return pushDelta("text", delta);
    },
    thinking(delta) {
      return pushDelta("thinking", delta);
    },
    toolUse(toolId, name, input = {}) {
      if (finished) return [];
      const out = [];
      closeOpenBlock(out);
      send(out, toolUse(id, toolId, name, input, { model, sessionId, parentToolUseId, stopReason: null }));
      return out;
    },
    toolResult(toolId, content = "", isError = false) {
      const out = [];
      closeOpenBlock(out);
      send(out, toolResult(toolId, content, isError, { sessionId, parentToolUseId }));
      return out;
    },
    toolDenied(toolId, reason = "") {
      const out = [];
      closeOpenBlock(out);
      send(out, toolDenied(toolId, reason, { sessionId, parentToolUseId }));
      return out;
    },
    finish({ stopReason = "end_turn" } = {}) {
      if (finished) return [];
      const out = [];
      closeOpenBlock(out, liveStream ? null : stopReason);
      finished = true;
      if (started && liveStream) {
        send(out, streamEvent({ type: "message_stop" }, { sessionId, parentToolUseId }));
      }
      return out;
    },
  };
}

export { createReply as reply };

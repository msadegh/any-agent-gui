// What the Claude Agent SDK's session list misses: it reads only the first 64 KB of a transcript, and a first message
// with pasted images (base64 inside that one line) pushes the session's cwd and first prompt past it. These helpers
// read a transcript line by line until both are found and remember the answer per file.
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const MAX_SCAN_CHARS = 16 * 1024 * 1024; // a first message with a few pictures; never a whole long session
const MAX_CACHED = 2000;
const cache = new Map(); // transcript path -> { ino, size, mtimeMs, complete, head }

const COMMAND = /<command-name>(.*?)<\/command-name>/;
const MARKUP = /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/;

/**
 * The prompt a transcript line holds, by the SDK's rules for `firstPrompt`: real user text only (no meta, compact
 * summaries or tool results; image blocks are skipped), no command or markup lines, at most 200 characters.
 * A slash command is remembered in `state.command` as the fallback.
 */
export function promptText(entry, state = {}) {
  if (entry?.type !== "user" || entry.isMeta === true || entry.isCompactSummary === true) return undefined;
  const content = entry.message?.content;
  const texts = [];
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "tool_result") return undefined;
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  }
  for (const raw of texts) {
    let text = raw.replaceAll("\n", " ").trim();
    if (!text) continue;
    const command = COMMAND.exec(text);
    if (command) {
      state.command ||= command[1];
      continue;
    }
    const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
    if (bash) return `! ${bash[1].trim()}`;
    if (MARKUP.test(text)) continue;
    if (text.length > 200) text = `${text.slice(0, 200).trim()}…`;
    return text;
  }
  return undefined;
}

async function scan(path) {
  const head = { cwd: undefined, firstPrompt: undefined };
  const state = {};
  const input = createReadStream(path, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let chars = 0;
  try {
    for await (const line of lines) {
      chars += line.length + 1;
      const wantsCwd = !head.cwd && line.includes('"cwd"');
      const wantsPrompt = !head.firstPrompt && line.includes('"type":"user"') && !line.includes('"tool_result"');
      if (wantsCwd || wantsPrompt) {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch { /* torn or foreign line */ }
        if (wantsCwd && typeof entry?.cwd === "string" && entry.cwd) head.cwd = entry.cwd;
        if (wantsPrompt) head.firstPrompt = promptText(entry, state);
      }
      if ((head.cwd && head.firstPrompt) || chars > MAX_SCAN_CHARS) break;
    }
  } finally {
    lines.close();
    // Wait for the file to be closed: on Windows an open handle keeps Claude Code (and a delete) from replacing it.
    if (!input.closed) {
      const closed = once(input, "close").catch(() => {});
      input.destroy();
      await closed;
    }
  }
  head.firstPrompt ||= state.command || undefined;
  return head;
}

/** `{ cwd, firstPrompt }` of a transcript file. Read once per file: again only when it changed and the answer was partial. */
export async function transcriptHead(path) {
  const info = await stat(path);
  const cached = cache.get(path);
  if (cached && cached.ino === info.ino && (cached.complete || (cached.size === info.size && cached.mtimeMs === info.mtimeMs))) {
    return cached.head;
  }
  const head = await scan(path);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(path, { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, complete: Boolean(head.cwd && head.firstPrompt), head });
  return head;
}

/** Map session id -> transcript path for every project folder under `<configDir>/projects`. */
export async function transcriptPaths(configDir) {
  const root = join(configDir, "projects");
  const paths = new Map();
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  await Promise.all(folders.filter((folder) => folder.isDirectory()).map(async (folder) => {
    const names = await readdir(join(root, folder.name)).catch(() => []);
    for (const name of names) {
      if (name.endsWith(".jsonl") && !paths.has(name.slice(0, -6))) paths.set(name.slice(0, -6), join(root, folder.name, name));
    }
  }));
  return paths;
}

/** Path of one session's transcript, or undefined. */
export async function findTranscript(configDir, id) {
  const root = join(configDir, "projects");
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const path = join(root, folder.name, `${id}.jsonl`);
    if (await stat(path).then((info) => info.isFile(), () => false)) return path;
  }
  return undefined;
}

/**
 * Fill in `cwd` and `firstPrompt` of session list entries that lack them, from their transcripts
 * (a few files at a time, so a long list stays quick).
 */
export async function completeFromTranscripts(infos, configDir, { concurrency = 8 } = {}) {
  const missing = infos.filter((info) => info?.sessionId && (!info.cwd || !info.firstPrompt));
  if (!missing.length) return infos;
  const paths = await transcriptPaths(configDir);
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const info = missing[next++];
      const path = paths.get(info.sessionId);
      if (!path) continue;
      const head = await transcriptHead(path).catch(() => null);
      if (!info.cwd && head?.cwd) info.cwd = head.cwd;
      if (!info.firstPrompt && head?.firstPrompt) info.firstPrompt = head.firstPrompt;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
  return infos;
}

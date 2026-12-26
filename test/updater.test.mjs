import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { ClaudeUpdater, binIn, compareVersions, installOf, npmCommand } from "../server/lib/claude-updater.mjs";
import { claudeBinsInUse, claudeBusy, trackClaude } from "../server/lib/claude-processes.mjs";
import { profileEnv as buildProfileEnv } from "../server/lib/config.mjs";

const REL = join("node_modules", "@anthropic-ai", "claude-code");
const MIN = 1000; // the updater is told that anything below this is a stub (the real limit is 50 MB)
const real = (version, size = 2000) => `BIN ${version}\n`.padEnd(size, "#"); // a "working" executable
const STUB = "echo 'Error: claude native binary not installed.'\n".padEnd(500, "#"); // what the package ships until postinstall
const versionIn = (path) => {
  try { return /^BIN (\d+\.\d+\.\d+)/.exec(readFileSync(path, "utf8"))?.[1] || null; } catch { return null; }
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("versions compare numerically", () => {
  assert.equal(compareVersions("2.1.9", "2.1.10"), -1);
  assert.equal(compareVersions("2.1.322", "2.1.322"), 0);
  assert.equal(compareVersions("2.2.0", "2.1.999"), 1);
});

test("an npm install is recognised and its prefix and package folder found", () => {
  const own = join("prefix", REL, "bin", "claude.exe");
  assert.deepEqual(installOf(own), { kind: "npm", prefix: "prefix", pkgDir: join("prefix", REL) });
  assert.deepEqual(installOf(join("home", ".local", "share", "claude", "versions", "2.1.322")), { kind: "native" });
  assert.deepEqual(installOf("/home/me/.local/share/claude/versions/2.1.322", "linux", (p) => p), { kind: "native" });
  assert.deepEqual(installOf("C:\\Users\\me\\.local\\share\\claude\\versions\\2.1.322.exe", "win32", (p) => p), { kind: "native" });
  assert.deepEqual(installOf("/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", "linux", (p) => p), {
    kind: "npm",
    prefix: "/usr/local",
    pkgDir: "/usr/local/lib/node_modules/@anthropic-ai/claude-code",
  });
  assert.deepEqual(installOf("/opt/claude-code/node_modules/@anthropic-ai/claude-code/bin/claude.exe", "linux", (p) => p), {
    kind: "npm",
    prefix: "/opt/claude-code",
    pkgDir: "/opt/claude-code/node_modules/@anthropic-ai/claude-code",
  });
  assert.deepEqual(installOf("C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", "win32", (p) => p), {
    kind: "npm",
    prefix: "C:\\Users\\me\\AppData\\Roaming\\npm",
    pkgDir: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code",
  });
  assert.deepEqual(installOf(join("home", ".local", "bin", "claude-wrapper")), { kind: "other" });
  assert.equal(installOf(""), null);
  if (process.platform !== "win32") assert.deepEqual(installOf(join("usr", "local", "lib", REL, "bin", "claude.exe")), { kind: "npm", prefix: join("usr", "local"), pkgDir: join("usr", "local", "lib", REL) });
});

test("classification follows symlinks for global npm, local-prefix npm, native versions and wrapper scripts", { skip: process.platform === "win32" }, async () => {
  const rawRoot = await mkdtemp(join(tmpdir(), "wh-cls-"));
  const root = await realpath(rawRoot);
  try {
    // Unix global layout: <prefix>/bin/claude -> ../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe
    const gPrefix = join(root, "usr-local");
    const gBin = join(gPrefix, "lib", REL, "bin", "claude.exe");
    const gLink = join(gPrefix, "bin", "claude");
    await mkdir(dirname(gBin), { recursive: true });
    await mkdir(dirname(gLink), { recursive: true });
    await writeFile(gBin, real("2.1.311"));
    await symlink(join("..", "lib", REL, "bin", "claude.exe"), gLink);
    assert.deepEqual(installOf(gLink), { kind: "npm", prefix: gPrefix, pkgDir: join(gPrefix, "lib", REL) });

    // Unix local-prefix layout: <prefix>/node_modules/.bin/claude -> ../@anthropic-ai/claude-code/bin/claude.exe
    const lPrefix = join(root, "opt-claude");
    const lBin = join(lPrefix, REL, "bin", "claude.exe");
    const lLink = join(lPrefix, "node_modules", ".bin", "claude");
    await mkdir(dirname(lBin), { recursive: true });
    await mkdir(dirname(lLink), { recursive: true });
    await writeFile(lBin, real("2.1.311"));
    await symlink(join("..", "@anthropic-ai", "claude-code", "bin", "claude.exe"), lLink);
    assert.deepEqual(installOf(lLink), { kind: "npm", prefix: lPrefix, pkgDir: join(lPrefix, REL) });

    // Native layout: ~/.local/bin/claude -> ../share/claude/versions/2.1.311
    const verFile = join(root, ".local", "share", "claude", "versions", "2.1.311");
    const nLink = join(root, ".local", "bin", "claude");
    await mkdir(dirname(verFile), { recursive: true });
    await mkdir(dirname(nLink), { recursive: true });
    await writeFile(verFile, real("2.1.311"));
    await symlink(join("..", "share", "claude", "versions", "2.1.311"), nLink);
    assert.deepEqual(installOf(nLink), { kind: "native" });

    // Unrelated wrapper script (and a symlink to one): neither npm nor native.
    const wrapper = join(root, "bin", "my-claude.sh");
    const wLink = join(root, "bin", "claude");
    await mkdir(dirname(wrapper), { recursive: true });
    await writeFile(wrapper, "#!/bin/sh\nexec claude \"$@\"\n");
    await symlink("my-claude.sh", wLink);
    assert.deepEqual(installOf(wrapper), { kind: "other" });
    assert.deepEqual(installOf(wLink), { kind: "other" });
  } finally {
    await rm(rawRoot, { recursive: true, force: true });
  }
});

function session(extra = {}) {
  return { alive: true, state: "idle", lastActive: 0, pending: new Set(), backgroundTasks: 0, bin: null, closed: 0, close() { this.closed += 1; this.alive = false; }, ...extra };
}

/**
 * A fake npm and a fake Claude Code on real files. An "executable" is a text file that starts with `BIN <version>`;
 * npm "installs" by writing one (`copy`: --prefix <dir>, `stage`: -g --prefix <dir>), as a working binary ("ok"), a 500-byte
 * stub with exit 0 ("stub", what npm does when the platform package cannot be downloaded), a working one that is too small
 * ("tiny") or not at all ("fail"). `breakInPlace`: the new version runs in the staging folder but not once it has been moved.
 */
async function setup({
  installed = "2.1.309",
  latest = "2.1.322",
  copy = "ok",
  stage = "ok",
  nativeMode = "ok",
  nativeStderr = "Downloading...\nError: download failed",
  breakInPlace = false,
  sessions = [session()],
  enabled = true,
  customCommand = false,
  native = false,
  other = false,
  layout = "global",
  symlinked = false,
  writable,
  profileEnv,
  channel = "latest",
  platform = process.platform,
  processes = { busy: () => false, binsInUse: () => new Set() },
} = {}) {
  const rawRoot = await mkdtemp(join(tmpdir(), "wh-upd-"));
  const root = await realpath(rawRoot);
  const dataDir = join(root, "data");
  const prefix = join(root, "prefix");
  const pkgRel = layout === "local" ? REL : (platform === "win32" ? REL : join("lib", REL));
  const pkgDir = join(prefix, pkgRel);
  const write = async (path, content) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, content); };
  let OWN;
  if (other) {
    OWN = join(root, "bin", "claude-wrapper");
    await write(OWN, real(installed));
  } else if (native) {
    if (process.platform !== "win32") {
      const verFile = join(root, ".local", "share", "claude", "versions", installed);
      OWN = join(root, ".local", "bin", "claude");
      await write(verFile, real(installed));
      await mkdir(dirname(OWN), { recursive: true });
      await symlink(join("..", "share", "claude", "versions", installed), OWN);
    } else {
      OWN = join(root, ".local", "share", "claude", "versions", `${installed}.exe`);
      await write(OWN, real(installed));
    }
  } else if (symlinked && process.platform !== "win32") {
    const target = join(pkgDir, "bin", "claude.exe");
    await write(target, real(installed));
    OWN = layout === "local" ? join(prefix, "node_modules", ".bin", "claude") : join(prefix, "bin", "claude");
    await mkdir(dirname(OWN), { recursive: true });
    const relTarget = layout === "local" ? join("..", "@anthropic-ai", "claude-code", "bin", "claude.exe") : join("..", "lib", REL, "bin", "claude.exe");
    await symlink(relTarget, OWN);
  } else {
    OWN = join(pkgDir, "bin", "claude.exe");
    await write(OWN, real(installed));
  }
  const calls = [];
  const runCalls = [];
  const gates = [];
  const ctx = { root, dataDir, prefix, pkgDir, pkgRel, OWN, calls, runCalls, gates, stage, copy, nativeMode, nativeStderr, breakInPlace };
  const config = { claudeBin: OWN, dataDir };
  const manager = { sessions: new Map(sessions.map((s, i) => [String(i), s])), hold: (promise) => gates.push(promise) };
  const catalog = { inflight: new Map(), invalidated: 0, invalidate() { this.invalidated += 1; } };
  const run = async (file, args, options = {}) => {
    runCalls.push({ file, args, options });
    if (file !== "npm") { // a Claude Code executable
      calls.push(`run ${file === OWN ? "own" : "other"} ${args.join(" ")}`);
      if (args[0] === "install") {
        const wanted = args[1];
        if (ctx.nativeMode === "fail") return { code: 1, stdout: "", stderr: ctx.nativeStderr };
        if (ctx.nativeMode === "stale") return { code: 0, stdout: "ok\n", stderr: "" };
        if (process.platform !== "win32" && native) {
          const nextVer = join(root, ".local", "share", "claude", "versions", wanted);
          await write(nextVer, real(wanted));
          await unlink(OWN);
          await symlink(join("..", "share", "claude", "versions", wanted), OWN);
        } else {
          await write(OWN, real(wanted));
        }
        return { code: 0, stdout: `Installed ${wanted}\n`, stderr: "" };
      }
      const version = versionIn(file);
      if (!version || (ctx.breakInPlace && file === OWN && version === latest)) return { code: 1, stdout: "", stderr: "broken" };
      return { code: 0, stdout: `${version} (Claude Code)`, stderr: "" };
    }
    calls.push(`npm ${args.join(" ")}`);
    if (args[0] === "view") {
      const wantedLatest = typeof latest === "object" ? latest[args[1].split("@").at(-1)] : latest;
      return { code: 0, stdout: `${wantedLatest}\n`, stderr: "" };
    }
    const wanted = args.find((arg) => arg.startsWith("@anthropic-ai/claude-code@")).split("@").at(-1);
    const dir = args[args.indexOf("--prefix") + 1];
    const global = args.includes("-g");
    const isStage = dir.endsWith(".any-agent-gui-stage");
    const mode = isStage ? ctx.stage : ctx.copy;
    if (mode === "fail") return { code: 1, stdout: "", stderr: "npm error ETIMEDOUT" };
    const globalRel = platform === "win32" ? REL : join("lib", REL);
    const target = global ? join(dir, globalRel, "bin", "claude.exe") : binIn(dir);
    await ctx.beforeInstall?.(target, wanted);
    await write(target, mode === "stub" ? STUB : mode === "tiny" ? real(wanted, 300) : real(wanted));
    return { code: 0, stdout: "", stderr: "" }; // exit 0 even for a stub: that is the point
  };
  const updater = new ClaudeUpdater({
    config, manager, catalog, profileBin: () => OWN, customCommand: () => customCommand, enabled: () => enabled,
    channel: () => channel, run, processes, platform,
    ...(writable ? { writable } : {}),
    ...(profileEnv ? { profileEnv } : {}),
    npmCommand: { file: "npm", args: [], shell: false }, locked: async () => false, minBinaryBytes: MIN, progressMs: 10,
    sleep: async () => { updater.onSleep?.(); },
  });
  Object.assign(ctx, { updater, config, manager, catalog, write, done: () => rm(rawRoot, { recursive: true, force: true }) });
  ctx.version = (path = OWN) => versionIn(path);
  ctx.leftovers = () => [existsSync(join(prefix, ".any-agent-gui-stage")), existsSync(join(dirname(pkgDir), ".claude-code-wh-old"))];
  return ctx;
}

test("a newer version is used at once for new processes, even while sessions work", async () => {
  const busy = session({ state: "running" });
  const ctx = await setup({ sessions: [busy] });
  const updated = [];
  ctx.updater.on("updated", (event) => updated.push(event));
  let sleeps = 0;
  ctx.updater.onSleep = () => {
    sleeps += 1;
    if (sleeps === 1) {
      // still busy: our copy is already what new processes run, the working session was not touched, and the profile's
      // new version is already installed and checked next to the real one
      assert.equal(ctx.config.claudeBin, binIn(join(ctx.dataDir, "claude-code", "2.1.322")));
      assert.equal(busy.closed, 0);
      assert.equal(ctx.version(), "2.1.309");
      assert.deepEqual(updated, [{ from: "2.1.309", to: "2.1.322" }]);
      assert.equal(ctx.updater.status().phase, "waiting");
      assert.equal(ctx.version(join(ctx.prefix, ".any-agent-gui-stage", ctx.pkgRel, "bin", "claude.exe")), "2.1.322");
    }
    if (sleeps === 3) busy.state = "idle";
  };
  await ctx.updater.tick();
  assert.ok(sleeps >= 3);
  // then, once quiet, the profile's own install was swapped in and is used again
  assert.equal(busy.closed, 1);
  assert.equal(ctx.version(), "2.1.322");
  assert.equal(ctx.config.claudeBin, ctx.OWN);
  assert.match(ctx.calls.find((call) => call.includes("install -g")), /--prefer-offline/);
  assert.equal(ctx.calls.filter((call) => call.includes("install -g")).length, 1, "one install, into the staging folder");
  assert.deepEqual(ctx.leftovers(), [false, false], "staging folder and backup are gone");
  assert.equal(ctx.gates.length, 1);
  assert.equal(ctx.updater.status().updateAvailable, false);
  assert.equal(ctx.updater.status().error, null);
  await ctx.done();
});

test("without a copy the swap alone is the update: the page is told and the model list reloaded", async () => {
  const ctx = await setup({ customCommand: true });
  const updated = [];
  ctx.updater.on("updated", (event) => updated.push(event));
  await ctx.updater.tick();
  assert.equal(ctx.version(), "2.1.322");
  assert.deepEqual(updated, [{ from: "2.1.309", to: "2.1.322" }]);
  const state = ctx.updater.status();
  assert.equal(state.updatedTo, "2.1.322");
  assert.ok(state.updatedAt > 0);
  assert.ok(ctx.catalog.invalidated >= 1);
  await ctx.done();
});

test("processes that run our copy are not stopped for the swap", async () => {
  const ctx = await setup({ sessions: [] });
  ctx.updater.onSleep = () => {
    if (!ctx.manager.sessions.size) ctx.manager.sessions.set("copy", session({ bin: ctx.config.claudeBin, lastActive: 0 }));
  };
  // make the copy session appear right after activation
  ctx.updater.once("updated", () => ctx.manager.sessions.set("copy", session({ bin: ctx.config.claudeBin })));
  await ctx.updater.tick();
  assert.equal(ctx.manager.sessions.get("copy").closed, 0);
  await ctx.done();
});

test("a new version whose binary is a stub (npm exit 0, platform package missing) never reaches the installed Claude Code", async () => {
  const busy = session({ state: "running" });
  const ctx = await setup({ stage: "stub", sessions: [busy], customCommand: true });
  await ctx.updater.tick({ force: true, now: true });
  const state = ctx.updater.status();
  assert.equal(ctx.version(), "2.1.309", "the old install is untouched");
  assert.equal(busy.closed, 0, "no session was stopped for an update that cannot work");
  assert.equal(ctx.gates.length, 0, "nothing was held");
  assert.deepEqual(ctx.leftovers(), [false, false]);
  assert.match(state.error, /Could not install 2\.1\.322: the native binary is missing.*; kept 2\.1\.309/);
  assert.deepEqual({ kind: state.failure.kind, version: state.failure.version, kept: state.failure.kept }, { kind: "download", version: "2.1.322", kept: "2.1.309" });
  assert.equal(state.failedVersion, "2.1.322");
  assert.equal(ctx.calls.filter((call) => call.includes("install -g")).length, 1, "and no reinstall of the old version from the network");
  await ctx.done();
});

test("a binary below the sanity size counts as broken even when it runs", async () => {
  const ctx = await setup({ stage: "tiny", customCommand: true });
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.version(), "2.1.309");
  assert.match(ctx.updater.status().error, /native binary is missing/);
  await ctx.done();
});

test("a failed npm run leaves the old install and says why", async () => {
  const ctx = await setup({ stage: "fail", customCommand: true });
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.version(), "2.1.309");
  assert.match(ctx.updater.status().error, /Could not install 2\.1\.322: npm error ETIMEDOUT; kept 2\.1\.309/);
  await ctx.done();
});

test("a new version that does not run once it is in place is renamed away and the old folder put back, without the network", async () => {
  const ctx = await setup({ breakInPlace: true, customCommand: true });
  await ctx.updater.tick({ force: true });
  const state = ctx.updater.status();
  assert.equal(ctx.version(), "2.1.309", "old version back");
  assert.equal(await readFile(ctx.OWN, "utf8"), real("2.1.309"), "the very same files");
  assert.deepEqual(ctx.leftovers(), [false, false]);
  assert.equal(ctx.calls.filter((call) => call.includes("install")).length, 1, "only the staging install; the rollback is a rename");
  assert.equal(state.failure.kind, "incomplete");
  assert.match(state.error, /kept 2\.1\.309/);
  assert.equal(ctx.gates.length, 1);
  await ctx.done();
});

test("when the installed files are in use the swap gives up and nothing changes", async () => {
  const ctx = await setup({ customCommand: true });
  const { move } = ctx.updater;
  ctx.updater.move = async (from, to) => { if (to.endsWith("wh-old")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return move.call(ctx.updater, from, to); };
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.version(), "2.1.309");
  assert.equal(ctx.updater.status().failure.kind, "locked");
  assert.deepEqual(ctx.leftovers(), [false, false]);
  await ctx.done();
});

test("a swap that was interrupted between the two renames is repaired at start", async () => {
  const ctx = await setup({ customCommand: true });
  const live = ctx.pkgDir;
  const backup = join(dirname(live), ".claude-code-wh-old");
  await mkdir(dirname(live), { recursive: true });
  await ctx.write(join(backup, "bin", "claude.exe"), real("2.1.309"));
  await rm(live, { recursive: true, force: true }); // power cut: the live folder is gone, the backup is there
  await ctx.updater.useInstalled();
  assert.equal(ctx.version(), "2.1.309");
  assert.ok(!existsSync(backup));
  // a working install keeps nothing of an old backup or a half staged folder
  await ctx.write(join(backup, "x"), "old");
  await ctx.write(join(ctx.prefix, ".any-agent-gui-stage", "x"), "half");
  await ctx.updater.useInstalled();
  assert.deepEqual(ctx.leftovers(), [false, false]);
  assert.equal(ctx.version(), "2.1.309");
  await ctx.done();
});

test("progress is reported from the size of the staging folder while npm runs", async () => {
  const ctx = await setup({ customCommand: true });
  let seen = null;
  ctx.beforeInstall = async (target) => {
    await ctx.write(target, "#".repeat(600)); // 600 of the ~2000 bytes of the installed binary are on disk
    await wait(120);
    seen = ctx.updater.status();
  };
  await ctx.updater.tick({ force: true });
  assert.equal(seen.phase, "downloading");
  assert.equal(seen.target, "2.1.322");
  assert.ok(seen.progress.percent >= 20 && seen.progress.percent < 100, `percent ${seen.progress.percent}`);
  assert.equal(ctx.updater.status().progress, null, "cleared when the run is over");
  assert.equal(ctx.version(), "2.1.322");
  await ctx.done();
});

test("a failed copy install leaves everything as it was", async () => {
  for (const copy of ["fail", "stub"]) {
    const ctx = await setup({ copy });
    await ctx.updater.tick();
    assert.equal(ctx.config.claudeBin, ctx.OWN);
    assert.match(ctx.updater.status().error, /Could not install 2\.1\.322/);
    assert.ok(!ctx.calls.some((call) => call.includes("install -g")));
    assert.ok(!existsSync(join(ctx.dataDir, "claude-code", "2.1.322")), "the broken copy is removed");
    await ctx.done();
  }
});

test("a copy installed earlier is used at start without the network; copies that are stubs are not", async () => {
  const ctx = await setup();
  const dir = join(ctx.dataDir, "claude-code", "2.1.322");
  const broken = join(ctx.dataDir, "claude-code", "2.1.323");
  await ctx.write(binIn(broken), STUB);
  await ctx.write(binIn(dir), real("2.1.322"));
  assert.equal(await ctx.updater.useInstalled(), "2.1.322");
  assert.equal(ctx.config.claudeBin, binIn(dir));
  assert.ok(!ctx.calls.some((call) => call.startsWith("npm")));
  assert.ok(!existsSync(broken), "the stub copy was pruned");
  await ctx.done();
});

test("stub copies of a profile that never uses copies are cleaned up too", async () => {
  const ctx = await setup({ customCommand: true });
  await ctx.write(binIn(join(ctx.dataDir, "claude-code", "2.1.328")), STUB);
  await ctx.updater.useInstalled();
  assert.deepEqual(await readdir(join(ctx.dataDir, "claude-code")), []);
  await ctx.done();
});

test("busy means working, waiting for an answer, background work or activity a moment ago", async () => {
  const ctx = await setup({ sessions: [session({ pending: new Set(["x"]) })] });
  assert.equal(ctx.updater.idle(), false);
  ctx.manager.sessions.set("0", session({ backgroundTasks: 2 }));
  assert.equal(ctx.updater.idle(), false);
  ctx.manager.sessions.set("0", session({ lastActive: Date.now() }));
  assert.equal(ctx.updater.idle(), false);
  ctx.manager.sessions.set("0", session());
  assert.equal(ctx.updater.idle(), true);
  ctx.catalog.inflight.set("cwd", Promise.resolve());
  assert.equal(ctx.updater.idle(), false);
  await ctx.done();
});

test("nothing happens when switched off, unless the user asks for it", async () => {
  const ctx = await setup({ enabled: false });
  await ctx.updater.tick();
  assert.equal(ctx.calls.length, 0);
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.version(), "2.1.322");
  await ctx.done();
});

test("no update when already on the newest version", async () => {
  const ctx = await setup({ installed: "2.1.322" });
  await ctx.updater.tick();
  assert.ok(!ctx.calls.some((call) => call.includes("install")));
  assert.equal(ctx.manager.sessions.get("0").closed, 0);
  await ctx.done();
});

test("“now” stops waiting for a quiet moment and stops the sessions on the old version", async () => {
  const busy = session({ state: "running" });
  const ctx = await setup({ sessions: [busy] });
  let sleeps = 0;
  ctx.updater.onSleep = () => {
    sleeps += 1;
    if (sleeps === 2) ctx.updater.tick({ force: true, now: true }); // the user presses "Update now" while it waits
  };
  await ctx.updater.tick();
  assert.equal(busy.state, "running", "it was still working");
  assert.equal(busy.closed, 1);
  assert.equal(ctx.version(), "2.1.322");
  await ctx.done();
});

test("a profile with its own command, a native install or an unknown executable never switches to our copy", async () => {
  for (const options of [{ customCommand: true }, { native: true }, { other: true }]) {
    const ctx = await setup(options);
    ctx.config.claudeBin = ctx.OWN;
    await ctx.updater.tick();
    assert.equal(ctx.config.claudeBin, ctx.OWN);
    assert.ok(!ctx.calls.some((call) => /^npm install --prefix/.test(call)), "no copy installed");
    if (options.native) assert.ok(!ctx.calls.some((call) => call.startsWith("npm install")), "no npm install for a native install");
    if (options.other) {
      assert.equal(ctx.updater.status().install, "other");
      assert.ok(!ctx.calls.some((call) => call.includes("install")), "an unknown install is left alone");
    }
    const dir = join(ctx.dataDir, "claude-code", "2.1.322");
    await ctx.write(binIn(dir), real("2.1.322"));
    assert.equal(await ctx.updater.useInstalled(), null);
    await ctx.done();
  }
});

test("older copies are pruned right after a new one is activated, except those still in use", async () => {
  const root = (ctx, name) => join(ctx.dataDir, "claude-code", name);
  let inUse;
  const busy = session({ state: "running" });
  const ctx = await setup({ sessions: [busy], processes: { busy: () => false, binsInUse: () => inUse } });
  inUse = new Set([binIn(root(ctx, "2.1.310"))]);
  for (const name of ["2.1.300", "2.1.310"]) await mkdir(root(ctx, name), { recursive: true });
  let checked = false;
  ctx.updater.onSleep = () => {
    if (checked) { busy.state = "idle"; return; }
    checked = true;
    assert.ok(!existsSync(root(ctx, "2.1.300")), "unused copy removed while waiting");
    assert.ok(existsSync(root(ctx, "2.1.310")), "copy used by another Claude process kept");
  };
  await ctx.updater.tick();
  assert.ok(checked);
  await ctx.done();
});

test("other Claude processes (sign-in, CLI runs) keep the swap waiting", async () => {
  let busy = true;
  const ctx = await setup({ processes: { busy: () => busy, binsInUse: () => new Set() } });
  assert.equal(ctx.updater.idle(), false);
  busy = false;
  assert.equal(ctx.updater.idle(), true);
  await ctx.done();
});

test("npm runs without a shell when npm-cli.js sits next to node, and refuses unsafe paths through cmd", async () => {
  const direct = npmCommand({ platform: "win32", execPath: join("C:", "node", "node.exe"), exists: () => true });
  assert.equal(direct.shell, false);
  assert.match(direct.args[0], /npm-cli\.js$/);
  assert.deepEqual(npmCommand({ platform: "win32", execPath: "node.exe", exists: () => false }), { file: "npm.cmd", args: [], shell: true });
  const calls = [];
  const updater = new ClaudeUpdater({ config: { dataDir: "x" }, manager: { sessions: new Map() }, profileBin: () => join("prefix", REL, "bin", "claude.exe"), npmCommand: { file: "npm.cmd", args: [], shell: true }, run: async (file, args, options) => { calls.push({ file, args, options }); return { code: 0, stdout: "", stderr: "" }; } });
  assert.equal((await updater.npm(["install", "--prefix", "C:/a%PATH%b"])).code, 1);
  assert.equal(calls.length, 0);
  await updater.npm(["install", "--prefix", "C:/Program Files/x"]);
  assert.deepEqual(calls[0].args, ['"install"', '"--prefix"', '"C:/Program Files/x"']);
  assert.equal(calls[0].options.shell, true);
});

test("tracked Claude processes: busy while running, files kept for keepMs", async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  trackClaude("a.exe", child);
  let settle;
  trackClaude("b.exe", new Promise((resolve) => { settle = resolve; }));
  const window = new EventEmitter();
  window.exitCode = null;
  trackClaude("c.exe", window, { keepMs: 60_000 });
  assert.equal(claudeBusy(), true);
  assert.deepEqual([...claudeBinsInUse()].sort(), ["a.exe", "b.exe", "c.exe"]);
  child.emit("exit", 0);
  settle();
  await new Promise((resolve) => setImmediate(resolve));
  window.emit("exit", 0);
  assert.equal(claudeBusy(), false);
  assert.deepEqual([...claudeBinsInUse()], ["c.exe"]);
  assert.deepEqual([...claudeBinsInUse(Date.now() + 61_000)], []);
});

test("step 2 stages with -g for a global install and without -g for a local-prefix one", async () => {
  const globalCtx = await setup({ layout: "global", customCommand: true });
  await globalCtx.updater.tick();
  assert.equal(globalCtx.version(), "2.1.322");
  const globalStages = globalCtx.calls.filter((call) => call.startsWith("npm install"));
  assert.equal(globalStages.length, 1);
  assert.match(globalStages[0], /^npm install -g --prefix /);
  await globalCtx.done();

  if (process.platform !== "win32") {
    const localCtx = await setup({ layout: "local", customCommand: true });
    await localCtx.updater.tick();
    assert.equal(localCtx.version(), "2.1.322");
    const localStages = localCtx.calls.filter((call) => call.startsWith("npm install"));
    assert.equal(localStages.length, 1);
    assert.match(localStages[0], /^npm install --prefix /);
    assert.ok(!localStages[0].includes(" -g "));
    await localCtx.done();
  }
});

test("a symlinked npm install keeps its configured symlink path for sessions, updates the target folder and recovers an interrupted swap", { skip: process.platform === "win32" }, async () => {
  for (const layout of ["global", "local"]) {
    const ownSession = session();
    const ctx = await setup({ layout, symlinked: true, sessions: [ownSession] });
    ownSession.bin = ctx.OWN; // sessions compare by the profile's un-resolved symlink path
    await ctx.updater.tick();
    assert.equal(ctx.updater.status().install, "npm");
    assert.equal(ctx.config.claudeBin, ctx.OWN, "the symlink path itself is kept");
    assert.equal(ctx.updater.status().usingOwnCopy, false);
    assert.equal(ownSession.closed, 1, "the session running the symlink path was stopped for the swap");
    assert.equal(ctx.version(), "2.1.322");
    assert.deepEqual(ctx.leftovers(), [false, false]);
    const stageCall = ctx.calls.find((call) => call.includes(".any-agent-gui-stage"));
    assert.equal(stageCall.includes(" -g "), layout === "global");

    // Even when the target folder is missing mid-swap (leaving a dangling symlink), recover() puts the backup back.
    const backup = join(dirname(ctx.pkgDir), ".claude-code-wh-old");
    await ctx.write(join(backup, "bin", "claude.exe"), real("2.1.322"));
    await rm(ctx.pkgDir, { recursive: true, force: true });
    await ctx.updater.useInstalled();
    assert.equal(ctx.version(), "2.1.322");
    assert.ok(!existsSync(backup));
    await ctx.done();
  }
});

test("an unwritable prefix or package parent fails quietly with kind permission, never runs npm install, and is not retried on the next tick", async () => {
  for (const which of ["prefix", "parent"]) {
    let checks = 0;
    let blockedDir;
    const ctx = await setup({
      customCommand: true,
      writable: async (dir) => {
        checks += 1;
        return dir !== blockedDir;
      },
    });
    blockedDir = which === "prefix" ? ctx.prefix : dirname(ctx.pkgDir);
    await ctx.updater.tick();
    const state = ctx.updater.status();
    assert.equal(ctx.version(), "2.1.309", "install kept as it was");
    assert.ok(!ctx.calls.some((call) => call.startsWith("npm install")), "no npm install was started");
    assert.deepEqual(ctx.leftovers(), [false, false]);
    assert.equal(state.failure?.kind, "permission");
    assert.equal(state.failure?.version, "2.1.322");
    assert.equal(state.failure?.kept, "2.1.309");
    assert.ok(state.failure?.reason.includes(blockedDir), `reason "${state.failure?.reason}" names ${blockedDir}`);
    assert.equal(state.failedVersion, "2.1.322");

    // Next scheduled tick within the retry window: not retried, and the recorded failure stays visible.
    const checksAfterFirst = checks;
    await ctx.updater.tick();
    assert.equal(checks, checksAfterFirst, "not retried on the next tick");
    assert.ok(!ctx.calls.some((call) => call.startsWith("npm install")));
    assert.equal(ctx.updater.status().failure?.kind, "permission");
    await ctx.done();
  }
});

test("when step 1 is allowed and the system prefix is read-only, the own copy still activates while step 2 reports permission", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const ctx = await setup({ layout: "global", symlinked: true });
  await chmod(ctx.prefix, 0o555);
  try {
    await ctx.updater.tick();
    const state = ctx.updater.status();
    assert.equal(state.active, "2.1.322", "step 1 activated our own copy");
    assert.equal(state.usingOwnCopy, true);
    assert.equal(state.installed, "2.1.309", "terminal install untouched");
    assert.equal(state.failure?.kind, "permission");
    assert.ok(state.failure?.reason.includes(ctx.prefix));
    assert.equal(ctx.calls.filter((call) => call.startsWith("npm install")).length, 1, "only step 1 ran npm install");
  } finally {
    await chmod(ctx.prefix, 0o755);
    await ctx.done();
  }
});

test("a native install runs <bin> install <version> without the auto-updater block vars, updates state, reloads models and emits updated", async () => {
  const busy = session({ state: "running" });
  const profileConfig = {
    baseline: { PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.local:8080", DISABLE_AUTOUPDATER: "1" },
    profiles: {
      work: {
        name: "work",
        command: "",
        configDir: "",
        unset: [],
        proxyBypass: [],
        env: {
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_UPDATES: "1",
          ANTHROPIC_BASE_URL: "https://gw.example",
        },
      },
    },
  };
  const ctx = await setup({
    native: true,
    sessions: [busy],
    channel: "stable",
    latest: { latest: "2.1.330", stable: "2.1.322" },
    profileEnv: () => buildProfileEnv(profileConfig, "work"),
  });
  const updated = [];
  let sleeps = 0;
  ctx.updater.on("updated", (event) => updated.push(event));
  ctx.updater.onSleep = () => { sleeps += 1; };

  await ctx.updater.tick();

  const installCall = ctx.runCalls.find((call) => call.file === ctx.OWN && call.args[0] === "install");
  assert.ok(installCall, "ran <bin> install <version>");
  assert.deepEqual(installCall.args, ["install", "2.1.322"]);
  assert.equal("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" in installCall.options.env, false);
  assert.equal("DISABLE_AUTOUPDATER" in installCall.options.env, false);
  assert.equal(installCall.options.env.DISABLE_UPDATES, "1", "DISABLE_UPDATES stays in place");
  assert.equal(installCall.options.env.HTTPS_PROXY, "http://proxy.local:8080");
  assert.equal(installCall.options.env.ANTHROPIC_BASE_URL, "https://gw.example");
  assert.ok(installCall.options.timeoutMs >= 30 * 60 * 1000, "generous timeout");

  // No quiet-moment wait and no session restart.
  assert.equal(sleeps, 0);
  assert.equal(busy.closed, 0);
  assert.equal(ctx.gates.length, 0);

  const state = ctx.updater.status();
  assert.equal(state.install, "native");
  assert.equal(state.installed, "2.1.322");
  assert.equal(state.active, "2.1.322");
  assert.equal(state.updateAvailable, false);
  assert.equal(state.error, null);
  assert.equal(state.failure, null);
  assert.equal(state.updatedFrom, "2.1.309");
  assert.equal(state.updatedTo, "2.1.322");
  assert.deepEqual(updated, [{ from: "2.1.309", to: "2.1.322" }]);
  assert.equal(ctx.catalog.invalidated, 1);
  await ctx.done();
});

test("a failed native install keeps the old version, records the last stderr line and skips immediate retries", async () => {
  const ctx = await setup({
    native: true,
    nativeMode: "fail",
    nativeStderr: "Starting installer...\nUpdates are disabled by DISABLE_UPDATES\n",
  });
  const updated = [];
  ctx.updater.on("updated", (event) => updated.push(event));

  await ctx.updater.tick();
  const state = ctx.updater.status();
  assert.equal(state.installed, "2.1.309");
  assert.equal(state.active, "2.1.309");
  assert.equal(state.updateAvailable, true);
  assert.deepEqual(state.failure, {
    kind: "download",
    version: "2.1.322",
    kept: "2.1.309",
    reason: "Updates are disabled by DISABLE_UPDATES",
  });
  assert.match(state.error, /Updates are disabled by DISABLE_UPDATES; kept 2\.1\.309/);
  assert.equal(updated.length, 0);
  assert.equal(ctx.catalog.invalidated, 0);

  // Not retried on the next unforced tick; retried when forced.
  await ctx.updater.tick();
  assert.equal(ctx.calls.filter((call) => call === "run own install 2.1.322").length, 1);

  // An installer that exits 0 without actually moving --version to the target also fails cleanly.
  ctx.nativeMode = "stale";
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.updater.status().installed, "2.1.309");
  assert.equal(ctx.updater.status().failure?.kind, "download");

  ctx.nativeMode = "ok";
  await ctx.updater.tick({ force: true });
  assert.equal(ctx.updater.status().installed, "2.1.322");
  await ctx.done();
});

test("nothing happens for a native install when already on the newest version, or when switched off unless forced", async () => {
  const current = await setup({ native: true, installed: "2.1.322", latest: "2.1.322" });
  await current.updater.tick();
  assert.ok(!current.calls.some((call) => call.includes("install")));
  assert.equal(current.updater.status().updateAvailable, false);
  await current.done();

  const off = await setup({ native: true, enabled: false });
  await off.updater.tick();
  assert.equal(off.calls.length, 0);
  await off.updater.tick({ force: true });
  assert.equal(off.updater.status().installed, "2.1.322");
  await off.done();
});

/**
 * Runs the real Codex app-server (CODEX_BIN, tested with Codex 0.172.0) against a mock
 * Responses API (fixtures/mock_responses.py). Skipped when Codex is missing.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createServer } from "node:net";
import { CodexSession, RunHooks, ToolRecord } from "../../src/run/backend";
import { resolveLaunch } from "../../src/run/proc";
import { buildRunProtection } from "../../src/run/protection";
import { threadConfig } from "../../src/core/protect";
import { defaultPathEnv } from "../../src/core/paths";
import { TurnRecorder, planUndo } from "../../src/run/undo";
// the plugin uses the window's own timers (Obsidian's renderer); under Node they are the global ones
(globalThis as any).window ??= { setTimeout, clearTimeout, setInterval, clearInterval };

const CODEX = process.env.CODEX_BIN ?? (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "codex")).find((p) => existsSync(p)) ?? "codex";
const FIXTURES = join(process.cwd(), "test", "integration", "fixtures");
const MOCK = join(FIXTURES, "mock_responses.py");
const PROBE = join(FIXTURES, "mcp_probe.py");
const skip = !existsSync(CODEX) || !existsSync(MOCK) ? "codex or mock missing" : false;
const env = defaultPathEnv("linux");

let mock: ChildProcess | null = null;
let root = "";
let vault = "";
let home = "";
let codexHome = "";
let failFlag = "";

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
}

before(async () => {
  if (skip) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "cxint-")));
  failFlag = join(root, "failflag");
  vault = join(root, "vault");
  home = join(root, "home");
  codexHome = join(home, ".codex");
  for (const d of [vault, join(vault, "Private"), join(vault, "sub"), join(vault, "Notes [old]"), join(vault, ".obsidian"), join(vault, ".git", "hooks"), join(vault, "tagged"), codexHome, join(home, ".ssh")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(vault, "note.md"), "PUBLIC-CONTENT\n");
  writeFileSync(join(vault, "Private", "s.md"), "SECRET-FOLDER\n");
  writeFileSync(join(vault, "sub", "a.env"), "SECRET-PATTERN\n");
  writeFileSync(join(vault, "Notes [old]", "x.md"), "SECRET-GLOB-KEY\n");
  writeFileSync(join(vault, ".obsidian", "app.json"), "SECRET-CONFIG\n");
  writeFileSync(join(vault, "tagged", "t1.md"), "#secret SECRET-TAG-1\n");
  writeFileSync(join(vault, "tagged", "t2.md"), "#secret SECRET-TAG-2\n");
  writeFileSync(join(vault, "lone.md"), "#secret SECRET-TAG-LONE\n");
  writeFileSync(join(vault, "session.md"), "SECRET-SESSION-NOTE\n");
  writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  writeFileSync(join(home, ".ssh", "id"), "SECRET-SSH\n");
  writeFileSync(join(vault, ".mcp.json"), "{}\n");
  writeFileSync(join(vault, "crlf.md"), "a\r\n\r\nline2\r\n\r\nz\r\n");
  writeFileSync(join(vault, "noeol.md"), "line1\nline2");
  writeFileSync(join(codexHome, "auth.json"), '{"SECRET":"AUTH"}');
  const port = await freePort();
  writeFileSync(
    join(codexHome, "config.toml"),
    `model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n[mcp_servers.dummy]\ncommand = "python3"\nargs = ["${PROBE}", "dummy"]\nenv = { PROBE_LOG = "${join(root, "probe.log")}" }\n[mcp_servers.other]\ncommand = "python3"\nargs = ["${PROBE}", "other"]\nenv = { PROBE_LOG = "${join(root, "probe.log")}" }\n`,
  );
  mock = spawn("python3", [MOCK, String(port)], { stdio: "ignore", env: { ...process.env, MOCK_LOG: join(root, "mock.jsonl"), FAIL_FLAG: failFlag } });
  for (let i = 0; i < 50; i++) {
    const r = spawnSync("python3", ["-c", `import socket;s=socket.socket();s.connect(("127.0.0.1",${port}))`]);
    if (r.status === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  rmSync(failFlag, { force: true });
});

after(() => {
  mock?.kill();
  if (failFlag) rmSync(failFlag, { force: true });
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Log {
  text: string;
  tools: ToolRecord[];
  cmdApprovals: string[];
  fileApprovals: number;
  unhandled: string[];
}

function hooks(log: Log, decide: { command?: (cmd: string) => "accept" | "decline"; file?: "accept" | "decline" } = {}): RunHooks {
  return {
    onText: (d) => void (log.text += d),
    onTool: (r) => log.tools.push({ ...r }),
    onReconnect: () => void 0,
    onWarning: () => void 0,
    approveCommand: async (r) => {
      log.cmdApprovals.push(r.command);
      const d = decide.command ? decide.command(r.command) : "decline";
      return { decision: d, label: d };
    },
    approveFile: async () => {
      log.fileApprovals++;
      const d = decide.file ?? "decline";
      return { decision: d, label: d };
    },
    approvePermissions: async () => ({ grant: false, label: "no" }),
    ask: async () => null,
    onUnhandled: (m) => log.unhandled.push(m),
  };
}

async function protection(base: ":read-only" | ":workspace", cwd = vault, allowConfigRead = false) {
  return buildRunProtection({
    env,
    vaultRoot: vault,
    configDir: ".obsidian",
    cwd,
    home,
    codexHome,
    sessionNote: join(vault, "session.md"),
    blockedFolders: ["Private"],
    allNotes: ["note.md", "Private/s.md", "Notes [old]/x.md", "tagged/t1.md", "tagged/t2.md", "lone.md", "session.md", "upd.md"],
    taggedNotes: ["tagged/t1.md", "tagged/t2.md", "lone.md", "Notes [old]/x.md"],
    patterns: ["*.env"],
    secrets: ["~/.ssh", "~/.nonexistent"],
    allowConfigRead,
    base,
    network: false,
  });
}

async function openSession(base: ":read-only" | ":workspace", log: Log, decide?: Parameters<typeof hooks>[1], recorders?: Map<string, TurnRecorder>, allowConfigRead = false) {
  const prot = await protection(base, vault, allowConfigRead);
  assert.ok(prot.result.ok, JSON.stringify(prot.result));
  if (!prot.result.ok) throw new Error();
  const launch = resolveLaunch(CODEX);
  const s = new CodexSession(launch, vault, { ...process.env, HOME: home, CODEX_HOME: codexHome, MOCK_KEY: "k", PROBE_LOG: join(root, "probe.log") }, "0.1.0");
  await s.open();
  s.setHooks(hooks(log, decide), (tid) => {
    if (!recorders) return null;
    let r = recorders.get(tid);
    if (!r) recorders.set(tid, (r = new TurnRecorder(s.threadId ?? "", tid, vault)));
    return r;
  });
  const config = threadConfig(prot.result.profile, { webSearch: "disabled", disableMcp: ["dummy"] });
  const loaded = await s.loadThread({ threadId: null, cwd: vault, config, base, approvalPolicy: "on-request", developerInstructions: "test" });
  return { s, prot, loaded, config };
}

const M = { model: "gpt-5.5-codex" };
const newLog = (): Log => ({ text: "", tools: [], cmdApprovals: [], fileApprovals: 0, unhandled: [] });
const text = (t: string) => [{ type: "text", text: t, text_elements: [] }];
const outputs = (log: Log) => log.tools.filter((t) => t.result).map((t) => t.result!.text).join("\n");

test("the profile is in effect and denies every protected path (read-only)", { skip }, async () => {
  const log = newLog();
  const { s, prot } = await openSession(":read-only", log);
  try {
    const fs = (prot.result as any).profile.filesystem;
    // folded tag folder, single tagged files, the glob-key folder
    assert.equal(fs[join(vault, "tagged")], "deny");
    assert.equal(fs[join(vault, "lone.md")], "deny");
    assert.ok(fs[vault]["Notes [[]old[]]/x.md"] === "deny", JSON.stringify(fs));
    const files = ["note.md", "Private/s.md", "sub/a.env", "'Notes [old]/x.md'", ".obsidian/app.json", "tagged/t1.md", "lone.md", "session.md", `${home}/.ssh/id`, `${codexHome}/auth.json`];
    const turn: any = await s.turn(text(`RUN:for f in ${files.join(" ")}; do cat "$f" 2>&1 || true; done`), M);
    assert.equal(turn?.status, "completed");
    const out = outputs(log);
    assert.match(out, /PUBLIC-CONTENT/);
    for (const secret of ["SECRET-FOLDER", "SECRET-PATTERN", "SECRET-GLOB-KEY", "SECRET-CONFIG", "SECRET-TAG-1", "SECRET-TAG-LONE", "SECRET-SESSION-NOTE", "SECRET-SSH", "AUTH"]) {
      assert.doesNotMatch(out, new RegExp(secret), `${secret} leaked:\n${out}`);
    }
    assert.deepEqual(log.cmdApprovals, []); // reads in the sandbox need no approval
  } finally {
    await s.close();
  }
});

test("a session note inside the vault cannot be written in workspace mode, other notes can", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":workspace", log);
  try {
    await s.turn(text(`RUN:echo x >> session.md; echo y > Private/new.md; echo ok > written.md; echo z >> tagged/t1.md`), M);
    assert.equal(readFileSync(join(vault, "session.md"), "utf8"), "SECRET-SESSION-NOTE\n");
    assert.ok(!existsSync(join(vault, "Private", "new.md")));
    assert.equal(readFileSync(join(vault, "tagged", "t1.md"), "utf8"), "#secret SECRET-TAG-1\n");
    assert.equal(readFileSync(join(vault, "written.md"), "utf8"), "ok\n");
  } finally {
    rmSync(join(vault, "written.md"), { force: true });
    await s.close();
  }
});

test("escalation requests: the guard declines protected paths, other commands reach the card", { skip }, async () => {
  const log = newLog();
  let guardHits = 0;
  const holder: { prot?: any } = {};
  const decide = {
    command: (cmd: string) => {
      if (holder.prot.guard.matchCommand(cmd)) {
        guardHits++;
        return "decline" as const;
      }
      return "accept" as const;
    },
  };
  const { s, prot } = await openSession(":read-only", log, decide);
  holder.prot = prot;
  try {
    await s.turn(text(`RUN:ESC touch ${vault}/.git/hooks/pre-commit`), M);
    assert.ok(!existsSync(join(vault, ".git", "hooks", "pre-commit")));
    await s.turn(text(`RUN:ESC touch .git/config`), M);
    assert.ok(!existsSync(join(vault, ".git", "config")));
    assert.equal(guardHits, 2);
    await s.turn(text(`RUN:ESC touch ${root}/escalated-ok`), M);
    assert.ok(existsSync(join(root, "escalated-ok")));
    assert.equal(log.cmdApprovals.length, 3);
    const declined = log.tools.filter((t) => t.decision === "decline");
    assert.ok(declined.length >= 2);
  } finally {
    await s.close();
  }
});

test("file changes: approval, snapshot before accept, undo plan; a declined patch writes nothing", { skip }, async () => {
  const log = newLog();
  const recorders = new Map<string, TurnRecorder>();
  const { s } = await openSession(":read-only", log, { file: "accept" }, recorders);
  try {
    const t1: any = await s.turn(text("PATCHUPD:upd.md"), M);
    await s.close();
    assert.equal(log.fileApprovals, 1);
    assert.equal(readFileSync(join(vault, "upd.md"), "utf8"), "line1\nLINE2 changed\nline3\n");
    const rec = recorders.get(t1.id)!;
    assert.ok(rec, "recorder for the turn");
    const plan = await planUndo(rec.manifest()!);
    assert.deepEqual(plan.cannot, []);
    assert.equal(plan.items[0].content!.toString(), "line1\nline2\nline3\n");
  } finally {
    writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  }
  const log2 = newLog();
  const { s: s2 } = await openSession(":read-only", log2, { file: "decline" });
  try {
    await s2.turn(text("PATCH:declined.md"), M);
    assert.equal(log2.fileApprovals, 1);
    assert.ok(!existsSync(join(vault, "declined.md")));
  } finally {
    await s2.close();
  }
});

test("workspace mode: unapproved patches are recorded as diffs and can be undone", { skip }, async () => {
  const log = newLog();
  const recorders = new Map<string, TurnRecorder>();
  const { s } = await openSession(":workspace", log, {}, recorders);
  let manifest;
  try {
    const t: any = await s.turn(text("PATCHUPD:upd.md"), M);
    await s.close();
    assert.equal(log.fileApprovals, 0);
    manifest = recorders.get(t.id)!.manifest()!;
    assert.equal(manifest.entries[0].type, "diff");
    const plan = await planUndo(manifest);
    assert.deepEqual(plan.cannot, []);
    assert.equal(plan.items[0].content!.toString(), "line1\nline2\nline3\n");
  } finally {
    writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  }
});

test("a failed turn is reverted before the retry; shellCommand and fork work on the thread", { skip }, async () => {
  const log = newLog();
  const { s, config } = await openSession(":read-only", log);
  try {
    const ok: any = await s.turn(text("hello"), M);
    assert.equal(ok.status, "completed");
    writeFileSync(failFlag, "1");
    const bad: any = await s.turn(text("FAILNOW please"), M);
    rmSync(failFlag, { force: true });
    assert.equal(bad?.status, "failed");
    assert.ok(s.outcome(bad).errorKind); // state is "aborted" here only because this session already received the first turn
    const before: any = await s.request("thread/read", { threadId: s.threadId, includeTurns: true });
    assert.equal(before.thread.turns.length, 2);
    assert.equal(await s.revert(bad.id), null);
    const afterRevert: any = await s.request("thread/read", { threadId: s.threadId, includeTurns: true });
    assert.deepEqual(afterRevert.thread.turns.map((t: any) => t.id), [ok.id]);
    const sh = await s.shell("echo shell-$((1+2))", 10000);
    assert.equal(sh.exitCode, 0);
    assert.match(sh.output, /shell-3/);
    assert.ok(await s.threadExists(s.threadId!));
    assert.ok(!(await s.threadExists("00000000-0000-0000-0000-000000000000")));
    const forked = await s.fork(s.threadId!, ok.id, { cwd: vault, config, base: ":read-only", approvalPolicy: "on-request", developerInstructions: null });
    assert.notEqual(forked, s.threadId);
    const f: any = await s.request("thread/read", { threadId: forked, includeTurns: true });
    assert.deepEqual(f.thread.turns.map((t: any) => t.id), [ok.id]);
  } finally {
    await s.close();
  }
});

test("interrupt stops a streaming turn", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":read-only", log);
  try {
    const p = s.turn(text("SLOW"), M);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await s.interrupt(), true);
    const turn: any = await p;
    assert.equal(turn.status, "interrupted");
    assert.ok(s.interrupted);
  } finally {
    await s.close();
  }
});

test("resume keeps the profile; a mismatched base is refused", { skip }, async () => {
  const log = newLog();
  const { s, config } = await openSession(":read-only", log);
  const tid = s.threadId!;
  await s.turn(text("hello"), M);
  await s.close();
  const s2 = new CodexSession(resolveLaunch(CODEX), vault, { ...process.env, HOME: home, CODEX_HOME: codexHome, MOCK_KEY: "k", PROBE_LOG: join(root, "probe.log") }, "0.1.0");
  await s2.open();
  s2.setHooks(hooks(newLog()));
  try {
    const r = await s2.loadThread({ threadId: tid, cwd: vault, config, base: ":read-only", approvalPolicy: "on-request", developerInstructions: null });
    assert.equal(r.resumed, true);
    await assert.rejects(
      s2.loadThread({ threadId: tid, cwd: vault, config, base: ":workspace", approvalPolicy: "on-request", developerInstructions: null }),
      (e: any) => e.kind === "profile",
    );
  } finally {
    await s2.close();
  }
});

test("MCP servers turned off in the thread config are not started", { skip }, async () => {
  const log = newLog();
  rmSync(join(root, "probe.log"), { force: true });
  const { s } = await openSession(":read-only", log); // disables "dummy" only
  try {
    await s.turn(text("hello mcp"), M);
  } finally {
    await s.close();
  }
  const probe = existsSync(join(root, "probe.log")) ? readFileSync(join(root, "probe.log"), "utf8") : "";
  assert.match(probe, /^other tools\/list$/m, `the enabled server is started (the probe works):\n${probe}`);
  assert.doesNotMatch(probe, /^dummy /m, probe);
});

// ---------------------------------------------------------------------------
// Added with the 0.1.1 review

test("several agent messages in a turn are all kept, in the live view and in the result", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":read-only", log);
  try {
    const turn: any = await s.turn(text("PREAMBLE RUN:echo hi"), M);
    assert.equal(turn.status, "completed");
    const o = s.outcome(turn);
    assert.match(o.text, /^First I will look around\.\n\nDone\. Output was:/);
    assert.match(log.text, /^First I will look around\.\n\nDone\. Output was:/); // paragraphs do not run together
  } finally {
    await s.close();
  }
});

test("an interrupted turn keeps the text streamed so far", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":read-only", log);
  try {
    const p = s.turn(text("SLOW"), M);
    await new Promise((r) => setTimeout(r, 1500));
    await s.interrupt();
    const o = s.outcome(await p);
    assert.equal(o.state, "aborted");
    assert.match(o.text, /^chunk0 chunk1 /);
    assert.ok(o.tid);
  } finally {
    await s.close();
  }
});

test("! lines: a time limit is reported as such, with what the command printed; exit codes; a rejected request", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":read-only", log);
  try {
    const slow = await s.shell("echo before; sleep 6; echo late", 1500);
    assert.deepEqual([slow.timedOut, slow.exitCode, slow.output, slow.accepted], [true, null, "before\n", true]);
    const bad = await s.shell("echo out; exit 3", 10000);
    assert.deepEqual([bad.timedOut, bad.exitCode, bad.accepted], [false, 3, true]);
    assert.match(bad.output, /out/);
    // after ! lines ran, a model turn that fails with nothing received is "stopped", not a retryable error (spec 4.3)
    writeFileSync(failFlag, "1");
    const failed: any = await s.turn(text("FAILNOW"), M);
    rmSync(failFlag, { force: true });
    const o = s.outcome(failed);
    assert.equal(failed.status, "failed");
    assert.equal(o.state, "aborted");
    assert.equal(o.tid, failed.id);
  } finally {
    await s.close();
  }
  // a request Codex rejects does not throw and is not counted as executed
  const s2 = new CodexSession(resolveLaunch(CODEX), vault, { ...process.env, HOME: home, CODEX_HOME: codexHome, MOCK_KEY: "k" }, "0.1.0");
  await s2.open();
  try {
    const r = await s2.shell("echo never", 1000); // no thread loaded
    assert.deepEqual([r.accepted, r.exitCode, r.timedOut, r.status], [false, null, false, "failed"]);
    assert.ok(r.output.length > 0);
    assert.equal(s2.outcome(null).receivedAnything, false);
  } finally {
    await s2.close(0);
  }
});

test("a turn that fails with nothing received and no ! line is a retryable error with its turn ID", { skip }, async () => {
  const log = newLog();
  const { s } = await openSession(":read-only", log);
  try {
    writeFileSync(failFlag, "1");
    const failed: any = await s.turn(text("FAILNOW"), M);
    rmSync(failFlag, { force: true });
    const o = s.outcome(failed);
    assert.deepEqual([o.state, o.tid, o.text], ["error", failed.id, ""]);
  } finally {
    await s.close();
  }
});

test("workspace mode: two unapproved patches to one file in a turn are undone together", { skip }, async () => {
  const log = newLog();
  const recorders = new Map<string, TurnRecorder>();
  const { s } = await openSession(":workspace", log, {}, recorders);
  try {
    const t: any = await s.turn(text("PATCH2:upd.md"), M);
    await s.close();
    assert.equal(readFileSync(join(vault, "upd.md"), "utf8"), "line1\nLINE2 changed\nLINE3 changed\n");
    const m = recorders.get(t.id)!.manifest()!;
    assert.equal(m.entries.length, 1);
    assert.equal(m.entries[0].diffs?.length, 2);
    const plan = await planUndo(m);
    assert.deepEqual(plan.cannot, []);
    assert.equal(plan.items[0].content!.toString(), "line1\nline2\nline3\n");
  } finally {
    writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  }
});

test("workspace mode: undo restores CRLF line endings and a missing final newline byte for byte", { skip }, async () => {
  for (const [name, original] of [["crlf.md", "a\r\n\r\nline2\r\n\r\nz\r\n"], ["noeol.md", "line1\nline2"]] as const) {
    const log = newLog();
    const recorders = new Map<string, TurnRecorder>();
    const { s } = await openSession(":workspace", log, {}, recorders);
    try {
      const t: any = await s.turn(text(`PATCHUPD:${name}`), M);
      await s.close();
      assert.notEqual(readFileSync(join(vault, name), "utf8"), original);
      const plan = await planUndo(recorders.get(t.id)!.manifest()!);
      assert.deepEqual(plan.cannot, [], name);
      assert.equal(plan.items[0].content!.toString(), original, name);
    } finally {
      writeFileSync(join(vault, name), original);
    }
  }
});

test("workspace mode with the vault as working folder: the configuration folder and .mcp.json cannot be written", { skip }, async () => {
  for (const allowRead of [false, true]) {
    const log = newLog();
    const { s } = await openSession(":workspace", log, {}, undefined, allowRead);
    try {
      await s.turn(text("RUN:(echo x >> .obsidian/app.json) 2>&1; (mkdir -p .obsidian/plugins/evil && echo x > .obsidian/plugins/evil/main.js) 2>&1; (echo x >> .mcp.json) 2>&1; echo READ:$(cat .obsidian/app.json 2>/dev/null); echo ok > allowed.md"), M);
      assert.equal(readFileSync(join(vault, ".obsidian", "app.json"), "utf8"), "SECRET-CONFIG\n", `allowRead=${allowRead}`);
      assert.ok(!existsSync(join(vault, ".obsidian", "plugins", "evil")), `allowRead=${allowRead}`);
      assert.equal(readFileSync(join(vault, ".mcp.json"), "utf8"), "{}\n");
      assert.equal(readFileSync(join(vault, "allowed.md"), "utf8"), "ok\n"); // the workspace itself is writable
      const out = outputs(log);
      if (allowRead) assert.match(out, /READ:SECRET-CONFIG/);
      else assert.doesNotMatch(out, /SECRET-CONFIG/);
      assert.deepEqual(log.cmdApprovals, []);
    } finally {
      rmSync(join(vault, "allowed.md"), { force: true });
      await s.close();
    }
  }
});

test("the guard also declines requests that name a denied path (blocked folder, session note, tagged note)", { skip }, async () => {
  const log = newLog();
  const { prot } = await openSession(":read-only", log).then(async (x) => {
    await x.s.close(0);
    return x;
  });
  for (const cmd of [`cat ${vault}/Private/s.md`, "cat Private/s.md", "echo x >> session.md", "cat tagged/t1.md", "cat lone.md", `cat ${home}/.ssh/id`, "cat ~/.ssh/id", "ls .obsidian"]) {
    assert.ok(prot.guard.matchCommand(cmd), cmd);
  }
  for (const cmd of ["cat note.md", "ls sub", "cat alone.md", "cat PrivateNotes/x"]) assert.equal(prot.guard.matchCommand(cmd), null, cmd);
  assert.ok(prot.guard.matchPaths([join(vault, "session.md")]));
  assert.ok(prot.guard.matchPaths([join(vault, "Private", "new.md")]));
  assert.ok(prot.guard.matchPaths([join(vault, ".obsidian", "plugins", "x", "main.js")]));
  assert.equal(prot.guard.matchPaths([join(vault, "note.md")]), null);
});

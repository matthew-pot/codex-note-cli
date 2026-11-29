/**
 * The run controller end to end: a real folder as the vault (test/fakes/obsidian.ts), the real
 * Codex app-server and the mock Responses API. Skipped when Codex is missing.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createServer } from "node:net";
import { makeApp, modalAnswers, modalLog, notices, TFile } from "../fakes/obsidian";

const CODEX = process.env.CODEX_BIN ?? (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "codex")).find((p) => existsSync(p)) ?? "codex";
const FIXTURES = join(process.cwd(), "test", "integration", "fixtures");
const skip = !existsSync(CODEX) ? "codex missing" : false;

// a DOM stand-in: every property is another stand-in, every call returns one
function stub(): any {
  const f: any = function () {};
  return new Proxy(f, {
    get: (_t, k) => (k === Symbol.iterator ? function* () {} : k === Symbol.toPrimitive ? () => "" : k === "then" ? undefined : k === "length" ? 0 : stub()),
    set: () => true,
    apply: () => stub(),
    construct: () => stub(),
  });
}
const pad = (n: number) => String(n).padStart(2, "0");
let clipboard = "";
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (x: string) => void (clipboard = x) } }, configurable: true });
(globalThis as any).document = { createElement: () => stub(), body: stub(), activeElement: null, querySelector: () => null };
// Obsidian's global createEl, and the window's own timers (the plugin uses window.setTimeout)
(globalThis as any).createEl = () => stub();
(globalThis as any).window = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  moment: () => {
    const d = new Date();
    const m: any = {
      locale: () => m,
      format: (fmt: string) =>
        fmt.replace("YYYY", String(d.getFullYear())).replace("MM", pad(d.getMonth() + 1)).replace("DD", pad(d.getDate())).replace("HH", pad(d.getHours())).replace("mm", pad(d.getMinutes())).replace("ss", pad(d.getSeconds())),
    };
    return m;
  },
};

let mock: ChildProcess | null = null;
let root = "";
let vault = "";
let home = "";
let codexHome = "";
let failFlag = "";
let mockLog = "";
let app: any;
let controller: any;
let C: typeof import("../../src/run/controller");
let conf: any;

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
  root = realpathSync(mkdtempSync(join(tmpdir(), "cxe2e-")));
  vault = join(root, "vault");
  home = join(root, "home");
  codexHome = join(home, ".codex");
  failFlag = join(root, "failflag");
  mockLog = join(root, "mock.jsonl");
  for (const d of [vault, join(vault, "Private"), join(vault, ".obsidian"), codexHome, join(home, ".cache")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(vault, "Private", "s.md"), "SECRET-FOLDER\n");
  writeFileSync(join(vault, "ref.md"), "---\ntags: x\n---\nREFERENCE-BODY\n");
  writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  const port = await freePort();
  writeFileSync(join(codexHome, "config.toml"), `model = "gpt-5.5-codex"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n`);
  mock = spawn("python3", [join(FIXTURES, "mock_responses.py"), String(port)], { stdio: "ignore", env: { ...process.env, MOCK_LOG: mockLog, FAIL_FLAG: failFlag } });
  for (let i = 0; i < 50; i++) {
    if (spawnSync("python3", ["-c", `import socket;s=socket.socket();s.connect(("127.0.0.1",${port}))`]).status === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  process.env.HOME = home;
  process.env.XDG_CACHE_HOME = join(home, ".cache");
  C = await import("../../src/run/controller");
  const { resolveLaunch } = await import("../../src/run/proc");
  app = makeApp(vault);
  conf = { ...C.DEFAULTS, blockedFolders: "Private" };
  const detected = { launch: resolveLaunch(CODEX), env: { ...process.env, HOME: home, CODEX_HOME: codexHome, MOCK_KEY: "k" }, version: "0.172.0" };
  controller = new C.Controller(app, () => conf, async () => detected, () => void 0, () => void 0, "0.1.1");
  controller.createSessionNote = async (name: string | null) => app.vault.create(`${name ?? "new-" + Date.now()}.md`, "---\ncxnote: session\n---\n\n```cxcli\n\n```\n");
  controller.createNote = async (name: string, content: string) => app.vault.create(`${name}.md`, content);
  controller.createForkNote = async (fm: string[], prefix: string[]) => app.vault.create(`fork-${Date.now()}.md`, [...fm, "", ...prefix, "", "```cxcli", "", "```", ""].join("\n"));
});

after(() => {
  controller?.abortAll();
  mock?.kill();
  if (root) rmSync(root, { recursive: true, force: true });
});

const read = (name: string) => readFileSync(join(vault, name), "utf8");
const fileOf = (name: string): TFile => app.vault.getAbstractFileByPath(name);

/** Create a session note, or put text into its last input block; then run it. */
async function run(name: string, input: string, opts: { during?: () => Promise<void> } = {}): Promise<string> {
  const p = join(vault, name);
  if (!existsSync(p)) writeFileSync(p, `---\ncxnote: session\n---\n\n\`\`\`cxcli\n${input}\n\`\`\`\n`);
  else {
    const lines = read(name).split("\n");
    let open = -1;
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i] === "```cxcli") { open = i; break; }
    const close = lines.indexOf("```", open + 1);
    writeFileSync(p, [...lines.slice(0, open + 1), ...input.split("\n"), ...lines.slice(close)].join("\n"));
  }
  controller.authored.set(name, input);
  const done = controller.runFile(fileOf(name));
  if (opts.during) await opts.during();
  await done;
  return read(name);
}

async function answerNextCard(name: string, answer: any, timeoutMs = 15000): Promise<any> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const a = controller.active.get(name);
    const pending = a?.panel.pending[0];
    if (pending) {
      const card = pending.card;
      a.panel.answer(pending.id, answer);
      return card;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no card appeared");
}

const markers = (text: string) => [...text.matchAll(/cxcli:turn=(\d+) state=(\w+) tid=(\S+) hash=(\S+)/g)].map((m) => ({ turn: Number(m[1]), state: m[2], tid: m[3], hash: m[4] }));
const requests = () => (existsSync(mockLog) ? readFileSync(mockLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).req) : []);
const userTexts = (req: any) => (req.input ?? []).filter((i: any) => i.type === "message" && i.role === "user").flatMap((i: any) => i.content.map((c: any) => c.text ?? "")).filter((x: string) => !x.startsWith("<"));

test("a turn, then a second one on the same thread", { skip }, async () => {
  let text = await run("s1.md", "hello one");
  let ms = markers(text);
  assert.deepEqual(ms.map((m) => [m.turn, m.state]), [[1, "done"]]);
  assert.notEqual(ms[0].tid, "-");
  assert.match(text, /^cxnote-thread: \S+$/m);
  assert.match(text, /> Hello from mock\./);
  assert.match(text, /```cxcli\n\n```\n$/); // a new empty input block at the end
  const thread = /^cxnote-thread: (\S+)$/m.exec(text)![1];
  text = await run("s1.md", "hello two");
  ms = markers(text);
  assert.deepEqual(ms.map((m) => [m.turn, m.state]), [[1, "done"], [2, "done"]]);
  assert.equal(/^cxnote-thread: (\S+)$/m.exec(text)![1], thread);
  const last = requests().pop();
  assert.deepEqual(userTexts(last).filter((x: string) => x.includes("hello")).map((x: string) => x.trim().split("\n").pop()), ["hello one", "hello two"]);
});

test("a failed turn is retryable; the retry replaces the error block and the thread holds the instruction once", { skip }, async () => {
  writeFileSync(failFlag, "1");
  let text = await run("s2.md", "FAILNOW please");
  let ms = markers(text);
  assert.deepEqual(ms.map((m) => [m.turn, m.state]), [[1, "error"]]);
  assert.notEqual(ms[0].tid, "-");
  assert.doesNotMatch(text, /```cxcli\n\n```\n$/); // no new input block: the same one is run again
  assert.equal((text.match(/```cxcli/g) ?? []).length, 1);
  // a second failure keeps one error block
  text = await run("s2.md", "FAILNOW please");
  assert.deepEqual(markers(text).map((m) => [m.turn, m.state]), [[1, "error"]]);
  rmSync(failFlag);
  text = await run("s2.md", "FAILNOW please");
  ms = markers(text);
  assert.deepEqual(ms.map((m) => [m.turn, m.state]), [[1, "done"]]);
  const last = requests().pop();
  assert.equal(userTexts(last).filter((x: string) => x.includes("FAILNOW")).length, 1, JSON.stringify(userTexts(last)));
});

test("! lines run through Codex; a failure after them is 'stopped', not retryable", { skip }, async () => {
  let text = await run("s3.md", "!echo shell-$((2+3))\nhello after shell");
  assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
  assert.match(text, /shell-5/);
  writeFileSync(failFlag, "1");
  text = await run("s3.md", "!echo again\nFAILNOW");
  rmSync(failFlag);
  const ms = markers(text);
  assert.deepEqual(ms.map((m) => m.state), ["done", "aborted"]);
  assert.match(text, /```cxcli\n\n```\n$/);
  // ! lines only
  text = await run("s3.md", "!echo only-shell");
  assert.deepEqual(markers(text).map((m) => m.state), ["done", "aborted", "done"]);
  assert.match(text, /only-shell/);
});

test("a file change needs approval; :undo puts the file back", { skip }, async () => {
  let card: any;
  let text = await run("s4.md", "PATCHUPD:upd.md", { during: async () => void (card = await answerNextCard("s4.md", { kind: "allow" })) });
  assert.equal(card.kind, "approval");
  assert.match(card.body, /LINE2 changed/);
  assert.equal(read("upd.md"), "line1\nLINE2 changed\nline3\n");
  assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
  text = await run("s4.md", ":undo");
  assert.equal(read("upd.md"), "line1\nline2\nline3\n");
  assert.deepEqual(markers(text).map((m) => m.state), ["done", "done"]);
  assert.ok(modalLog.length > 0);
  // a second :undo has nothing to do
  text = await run("s4.md", ":undo");
  assert.deepEqual(markers(text).map((m) => m.state), ["done", "done", "error"]);
});

test("a declined change writes nothing; a change to a blocked folder never reaches a card", { skip }, async () => {
  let text = await run("s5.md", "PATCH:declined.md", { during: async () => void (await answerNextCard("s5.md", { kind: "deny", message: "" })) });
  assert.ok(!existsSync(join(vault, "declined.md")));
  assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
  text = await run("s5.md", "PATCH:Private/new.md");
  assert.ok(!existsSync(join(vault, "Private", "new.md")));
  assert.equal(controller.active.size, 0);
});

test("links: a blocked note is left out with a note; an embed is sent", { skip }, async () => {
  const text = await run("s6.md", "look at ![[ref]] and [[Private/s]]");
  assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
  const sent = JSON.stringify(requests().pop().input);
  assert.match(sent, /REFERENCE-BODY/);
  assert.doesNotMatch(sent, /SECRET-FOLDER/);
  assert.doesNotMatch(sent, /Private\/s\.md/);
  assert.match(text, /Private\/s/); // the warning in the output block names the link
});

test("stopping a turn keeps what was streamed", { skip }, async () => {
  const text = await run("s7.md", "SLOW", {
    during: async () => {
      await new Promise((r) => setTimeout(r, 2500));
      await controller.abort("s7.md");
    },
  });
  const ms = markers(text);
  assert.deepEqual(ms.map((m) => m.state), ["aborted"]);
  assert.match(text, /> chunk0 chunk1/);
  assert.notEqual(ms[0].tid, "-");
});

test("/status and /model answer without a turn; :fork makes a new thread; :summary writes the property", { skip }, async () => {
  await run("s8.md", "hello fork");
  const before = requests().length;
  let text = await run("s8.md", "/status");
  assert.match(text, /Codex CLI `0\.172\.0`/);
  text = await run("s8.md", "/model");
  assert.equal(requests().length, before); // no model call
  assert.deepEqual(markers(text).map((m) => [m.state, m.tid]), [["done", markers(text)[0].tid], ["done", "-"], ["done", "-"]]);
  text = await run("s8.md", ":fork");
  const link = /\[\[(fork-\d+)\]\]/.exec(text);
  assert.ok(link, text);
  const forked = read(`${link![1]}.md`);
  const t1 = /^cxnote-thread: (\S+)$/m.exec(text)![1];
  const t2 = /^cxnote-thread: (\S+)$/m.exec(forked)![1];
  assert.notEqual(t1, t2);
  assert.match(forked, /hello fork/);
  text = await run("s8.md", ":summary");
  assert.match(text, /^cxnote-summary: .+$/m);
  assert.match(text, /^cxnote-summary-turn: "?\d+"?$/m);
});

test("unknown commands and misplaced ones do not run", { skip }, async () => {
  const n = requests().length;
  const before = notices.length;
  let text = await run("s9.md", "/nosuch");
  assert.deepEqual(markers(text), []);
  text = await run("s9.md", ":undo\nand more");
  assert.deepEqual(markers(text), []);
  assert.equal(requests().length, n);
  assert.ok(notices.length >= before + 2);
});

test("! lines run by the plugin itself (setting off): same rules for 'stopped' and for shell-only blocks", { skip }, async () => {
  conf.attachShellResults = false;
  try {
    let text = await run("s10.md", "!echo local-$((1+1))");
    assert.deepEqual(markers(text).map((m) => [m.state, m.tid]), [["done", "-"]]);
    assert.match(text, /local-2/);
    writeFileSync(failFlag, "1");
    text = await run("s10.md", "!echo before-fail\nFAILNOW");
    rmSync(failFlag);
    assert.deepEqual(markers(text).map((m) => m.state), ["done", "aborted"]); // the ! line ran: not retryable
    assert.match(text, /before-fail/);
  } finally {
    conf.attachShellResults = true;
  }
});

test("'trust the working folder': changes need no card and :undo still restores them (two patches to one file)", { skip }, async () => {
  conf.approvalScope = "workspace";
  try {
    let text = await run("s11.md", "PATCH2:upd.md");
    assert.equal(read("upd.md"), "line1\nLINE2 changed\nLINE3 changed\n");
    assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
    text = await run("s11.md", "/status"); // a block without a Codex turn in between
    text = await run("s11.md", ":undo");
    assert.equal(read("upd.md"), "line1\nline2\nline3\n");
    // the session note itself stays out of reach
    text = await run("s11.md", "RUN:echo x >> s11.md; echo done");
    assert.doesNotMatch(read("s11.md").split("```cxcli").pop()!, /^x$/m);
  } finally {
    conf.approvalScope = "all";
    writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  }
});

// ---------------------------------------------------------------------------
// Every "/" command (0.2.0)

const threadOf = (text: string) => /^cxnote-thread: "?([^"\s]+)"?$/m.exec(text)![1];
const lastBlock = (text: string) => text.slice(text.lastIndexOf("> [!cxcli-out]")).split("```cxcli")[0];
const lastState = (text: string) => markers(text).pop()?.state;

test("'/' commands of Codex's screen go to the interactive screen (none here, so they say so); the IDE's own ones explain themselves", { skip }, async () => {
  const n = requests().length;
  for (const cmd of ["/vim", "/keymap", "/theme", "/pet off", "/statusline --clear", "/agents", "/setup-default-sandbox"]) {
    const text = await run("c1.md", cmd);
    assert.equal(lastState(text), "error", cmd);
    assert.match(lastBlock(text), /interactive screen cannot be opened here/, cmd);
  }
  for (const cmd of ["/cloud", "/ide-context", "/project", "/local", "/cloud-environment"]) {
    const text = await run("c1.md", cmd);
    assert.equal(lastState(text), "done", cmd);
    assert.match(lastBlock(text), /belongs to Codex's own screen/, cmd);
  }
  assert.equal(requests().length, n);
});


test("information commands: /pwd /cd /hooks /plugins /apps /experimental /debug-config /warnings /memories /import /skills /mcp verbose", { skip }, async () => {
  const n = requests().length;
  let text = await run("c2.md", "/pwd");
  assert.ok(lastBlock(text).includes(vault));
  text = await run("c2.md", "/cwd");
  assert.equal(lastState(text), "done");
  for (const cmd of ["/hooks", "/plugins", "/apps", "/experimental", "/debug-config", "/warnings", "/memories", "/import", "/skills", "/mcp verbose", "/cd"]) {
    text = await run("c2.md", cmd);
    assert.equal(lastState(text), "done", `${cmd}\n${lastBlock(text)}`);
  }
  text = await run("c2.md", "/debug-config");
  assert.match(lastBlock(text), /model_providers/);
  assert.doesNotMatch(lastBlock(text), /127\.0\.0\.1/); // names only, no values
  text = await run("c2.md", "/usage"); // needs a ChatGPT sign-in, which the test has not
  assert.equal(lastState(text), "error");
  text = await run("c2.md", "/usage hourly");
  assert.equal(lastState(text), "error");
  assert.equal(requests().length, n); // none of these calls the model
});

test("/model with flags, /reasoning, /fast store their choice in the note", { skip }, async () => {
  let text = await run("c3.md", "/model gpt-6.2-sol --reasoning=high --speed=fast");
  assert.equal(lastState(text), "done", lastBlock(text));
  assert.match(text, /^cxnote-model: gpt-6\.2-sol$/m);
  assert.match(text, /^cxnote-effort: high$/m);
  assert.match(text, /^cxnote-tier: priority$/m); // the tier's ID, which is what Codex accepts
  text = await run("c3.md", "/fast off");
  assert.doesNotMatch(text, /^cxnote-tier:/m);
  text = await run("c3.md", "/fast");
  assert.match(text, /^cxnote-tier: priority$/m);
  text = await run("c3.md", "/reasoning low");
  assert.match(text, /^cxnote-effort: low$/m);
  for (const bad of ["/model gpt-6.2-sol --reasoning=bogus", "/model --speed=warp", "/model --nosuch=1", "/fast maybe", "/reasoning bogus"]) {
    text = await run("c3.md", bad);
    assert.equal(lastState(text), "error", bad);
  }
  assert.match(text, /^cxnote-effort: low$/m); // rejected values change nothing
  // the tier is sent with the turn
  text = await run("c3.md", "hello tier");
  assert.equal(lastState(text), "done");
  assert.equal(requests().pop().service_tier, "priority");
});

test("/permissions is kept on this device, per note, and changes what needs a card", { skip }, async () => {
  let text = await run("c4.md", "/permissions");
  assert.match(lastBlock(text), /`read-only`/);
  assert.match(lastBlock(text), /`:workspace`/); // Codex's own profiles are listed
  text = await run("c4.md", "/permissions workspace --approval-policy=never");
  assert.match(lastBlock(text), /`workspace`[\s\S]*`never`/);
  assert.doesNotMatch(text, /permissions:/); // nothing in the note's properties
  text = await run("c4.md", "PATCHUPD:upd.md"); // no card: the working folder is trusted for this note
  assert.equal(read("upd.md"), "line1\nLINE2 changed\nline3\n");
  writeFileSync(join(vault, "upd.md"), "line1\nline2\nline3\n");
  for (const bad of ["/permissions :danger-full-access", "/permissions --reviewer=auto_review", "/permissions --approval-policy=untrusted", "/permissions --x=1"]) {
    text = await run("c4.md", bad);
    assert.equal(lastState(text), "error", bad);
  }
  text = await run("c4.md", "/permissions default --approval-policy=on-request");
  assert.match(lastBlock(text), /`read-only`[\s\S]*`on-request`/);
  // another note is not affected
  text = await run("c4b.md", "/permissions");
  assert.match(lastBlock(text), /`read-only`/);
});

test("thread commands: /goal /rename /resume /archive /delete", { skip }, async () => {
  let text = await run("c5.md", "/goal ship it");
  assert.equal(lastState(text), "error"); // no session yet
  text = await run("c5.md", "hello thread");
  const id = threadOf(text);
  text = await run("c5.md", "/goal ship the release\nby Friday");
  assert.match(lastBlock(text), /ship the release[\s\S]*`active`/);
  text = await run("c5.md", "/goal pause");
  assert.match(lastBlock(text), /`paused`/);
  text = await run("c5.md", "/goal");
  assert.match(lastBlock(text), /ship the release/);
  text = await run("c5.md", "/goal clear");
  text = await run("c5.md", "/goal");
  assert.match(lastBlock(text), /Nothing to show/);
  text = await run("c5.md", "/rename Release work");
  assert.equal(lastState(text), "done", lastBlock(text));
  text = await run("c5.md", "/rename");
  assert.equal(lastState(text), "error");
  text = await run("c5.md", "/resume");
  assert.ok(lastBlock(text).includes(id), lastBlock(text));
  assert.match(lastBlock(text), /Release work/);
  text = await run("c5.md", `/resume ${id}`);
  const link = /\[\[(fork-\d+)\]\]/.exec(lastBlock(text));
  assert.ok(link && threadOf(read(`${link[1]}.md`)) === id);
  text = await run("c5.md", "/resume 00000000-0000-0000-0000-000000000000");
  assert.equal(lastState(text), "error");
  text = await run("c5.md", "/archive");
  assert.ok(lastBlock(text).includes(`/codex unarchive ${id}`));
  text = await run("c5.md", `/codex unarchive ${id}`);
  assert.match(lastBlock(text), /exit code 0|Exit code: 0|0/i);
  modalAnswers.push(false);
  text = await run("c5.md", "/delete"); // cancelled
  assert.match(text, /^cxnote-thread:/m);
  text = await run("c5.md", "/delete");
  assert.doesNotMatch(text, /^cxnote-thread:/m);
  text = await run("c5.md", "hello again"); // a new thread starts
  assert.notEqual(threadOf(text), id);
});

test("note commands: /new /clear /export /copy /recap /fork /diff", { skip }, async () => {
  let text = await run("c6.md", "hello export");
  text = await run("c6.md", "/copy");
  assert.match(clipboard, /^Hello from mock\./);
  text = await run("c6.md", "/export My export");
  const exported = read("My export.md");
  assert.match(exported, /## Turn 1[\s\S]*hello export[\s\S]*Hello from mock\./);
  assert.doesNotMatch(exported, /cxcli:turn=|\[!cxcli-out\]/);
  text = await run("c6.md", "/new Fresh start");
  assert.match(read("Fresh start.md"), /cxnote: session/);
  assert.match(lastBlock(text), /\[\[Fresh start\]\]/);
  text = await run("c6.md", "/clear");
  assert.equal(lastState(text), "done");
  text = await run("c6.md", "/recap");
  assert.match(text, /^cxnote-summary: .+$/m);
  text = await run("c6.md", "/fork 1");
  assert.match(lastBlock(text), /\[\[fork-\d+\]\]/);
  text = await run("c6.md", "/fork zero");
  assert.equal(lastState(text), "error");
  text = await run("c6.md", "/diff");
  assert.equal(lastState(text), "done");
});

test("turn commands: /init /plan /mention run on the thread; /side does not", { skip }, async () => {
  let text = await run("c7.md", "/init");
  assert.equal(lastState(text), "done");
  assert.match(JSON.stringify(requests().pop().input), /AGENTS\.md/);
  text = await run("c7.md", "/plan add a login page\nwith tests");
  assert.match(JSON.stringify(requests().pop().input), /Plan only\.[\s\S]*add a login page/);
  assert.match(lastBlock(text), /Plan only/);
  text = await run("c7.md", "/plan");
  assert.equal(lastState(text), "error");
  text = await run("c7.md", "/mention upd.md what is in it?");
  assert.equal(lastState(text), "done", lastBlock(text));
  const sent = JSON.stringify(requests().pop().input);
  assert.ok(sent.includes(join(vault, "upd.md")) && sent.includes("what is in it?"));
  text = await run("c7.md", "/mention Private/s.md read it");
  assert.equal(lastState(text), "error"); // blocked like a link
  text = await run("c7.md", "/mention nosuch.md read it");
  assert.equal(lastState(text), "error");
  text = await run("c7.md", "/mention upd.md");
  assert.equal(lastState(text), "error");
  // a side question sees the history but leaves none
  const tidBefore = markers(text).filter((m) => m.tid !== "-").pop()!.tid;
  text = await run("c7.md", "/btw what did I ask first?");
  assert.equal(lastState(text), "done", lastBlock(text));
  assert.equal(markers(text).pop()!.tid, "-");
  assert.match(JSON.stringify(requests().pop().input), /AGENTS\.md[\s\S]*what did I ask first\?/); // the copy has the history
  text = await run("c7.md", "hello after side");
  const after = JSON.stringify(requests().pop().input);
  assert.doesNotMatch(after, /what did I ask first/);
  assert.notEqual(markers(text).pop()!.tid, tidBefore);
});

test("/codex runs the CLI: plain commands, terminal-only ones, and exec under this note's protections", { skip }, async () => {
  let text = await run("c8.md", "/codex --version");
  assert.match(lastBlock(text), /codex-cli 0\.172\.0/);
  text = await run("c8.md", "/codex mcp list");
  assert.equal(lastState(text), "done");
  text = await run("c8.md", "/codex features list");
  assert.match(lastBlock(text), /stable|experimental/);
  // the full-screen ones go to the interactive screen (screen.test.ts); without one they say so
  for (const cmd of ["/codex", "/codex resume --last", "/codex fork", "/codex agents", "/codex -m gpt-x"]) {
    text = await run("c8.md", cmd);
    assert.equal(lastState(text), "error", cmd);
    assert.match(lastBlock(text), /interactive screen cannot be opened here/, cmd);
  }
  text = await run("c8.md", "/codex login --with-api-key");
  assert.match(lastBlock(text), /standard input/);
  text = await run("c8.md", '/codex exec "unclosed');
  assert.match(lastBlock(text), /quotation mark/);
  // exec: the profile of this note is passed along, so the blocked folder stays unreadable
  text = await run("c8.md", '/codex exec --skip-git-repo-check -m gpt-5.5-codex "RUN:cat Private/s.md; cat ref.md"');
  assert.equal(lastState(text), "done", lastBlock(text));
  assert.match(lastBlock(text), /REFERENCE-BODY/);
  assert.doesNotMatch(lastBlock(text), /SECRET-FOLDER/);
  // with its own sandbox the user is asked first; "no" runs nothing
  const before = modalLog.length;
  const blocks = markers(text).length;
  modalAnswers.push(false);
  text = await run("c8.md", '/codex exec --skip-git-repo-check -s read-only -m gpt-5.5-codex "RUN:cat ref.md"');
  assert.equal(modalLog.length, before + 1);
  assert.match(modalLog[modalLog.length - 1], /without this note's protections/);
  assert.equal(markers(text).length, blocks);
  text = await run("c8.md", '/codex exec --skip-git-repo-check -s read-only -m gpt-5.5-codex "RUN:cat ref.md"'); // confirmed
  assert.match(lastBlock(text), /REFERENCE-BODY/);
  // "/mcp login" hands over to the CLI
  text = await run("c8.md", "/mcp login nosuch");
  assert.match(lastBlock(text), /nosuch/);
  // "!codex" is an ordinary shell line
  text = await run("c8.md", "!codex --version");
  assert.match(lastBlock(text), /codex-cli 0\.172\.0|not found/);
});

test("/logout asks first", { skip }, async () => {
  modalAnswers.push(false);
  let text = await run("c9.md", "/logout");
  assert.deepEqual(markers(text), []);
  text = await run("c9.md", "/logout");
  assert.equal(markers(text).length, 1, text);
});

test("/exit (/quit) and /raw act on the note's view: nothing is recorded and the input block is emptied", { skip }, async () => {
  let text = await run("k1.md", "hello keys");
  const before = markers(text).length;
  const calls: string[] = [];
  controller.closeNote = (f: TFile) => calls.push(`close ${f.path}`);
  controller.toggleRaw = (f: TFile, mode?: string) => calls.push(`raw ${f.path}${mode ? " " + mode : ""}`);
  const n = requests().length;
  for (const cmd of ["/exit", "/quit", "/raw", "/raw on", "/raw OFF"]) {
    text = await run("k1.md", cmd);
    assert.equal(markers(text).length, before, cmd);
    assert.match(text, /```cxcli\n\n```\n$/, cmd);
    assert.equal(controller.authored.get("k1.md"), "", cmd);
  }
  assert.deepEqual(calls, ["close k1.md", "close k1.md", "raw k1.md", "raw k1.md on", "raw k1.md off"]);
  assert.equal(requests().length, n);
});

test("Ctrl+O: the last finished reply goes to the clipboard; false when there is none", { skip }, async () => {
  clipboard = "";
  writeFileSync(join(vault, "k2.md"), "---\ncxnote: session\n---\n\n```cxcli\n\n```\n");
  assert.equal(await controller.copyLastReply(fileOf("k2.md")), false);
  assert.equal(clipboard, "");
  await run("k2.md", "hello copy");
  assert.equal(await controller.copyLastReply(fileOf("k2.md")), true);
  assert.match(clipboard, /^Hello from mock\./);
  assert.doesNotMatch(clipboard, /cxcli:turn=|^>/m);
});

test("Enter while Codex is working: the text joins the running turn and is recorded in its block", { skip }, async () => {
  assert.match(String(await controller.steer("k3.md", "too early")), /no turn/); // nothing is running
  let steerResult: string | null = "unset";
  let lateResult: string | null = "unset";
  const text = await run("k3.md", "SLOW", {
    during: async () => {
      await new Promise((r) => setTimeout(r, 2500));
      steerResult = await controller.steer("k3.md", "STEERED-INSTRUCTION\nsecond line");
    },
  });
  lateResult = await controller.steer("k3.md", "after the end");
  assert.equal(steerResult, null);
  assert.match(String(lateResult), /no turn/);
  const ms = markers(text);
  assert.deepEqual(ms.map((m) => m.state), ["done"]);
  assert.match(lastBlock(text), /Added during the turn: STEERED-INSTRUCTION second line/);
  // Codex really passed it to the model, within the same turn
  assert.ok(requests().some((r: any) => userTexts(r).some((x: string) => x.includes("STEERED-INSTRUCTION"))));
  assert.doesNotMatch(text, /after the end|too early/);
});

test("Tab while Codex is working: inputs wait per note, in order; the note going idle is announced once per run", { skip }, async () => {
  const idle: string[] = [];
  controller.onIdle = (f: TFile) => idle.push(f.path);
  try {
    controller.queue("k4.md", "first");
    controller.queue("k4.md", "second");
    controller.queue("other.md", "elsewhere");
    assert.equal(controller.queuedCount("k4.md"), 2);
    await run("k4.md", "hello queue", { during: async () => assert.deepEqual(idle, []) });
    assert.deepEqual(idle, ["k4.md"]);
    assert.equal(controller.takeQueued("k4.md"), "first");
    controller.requeue("k4.md", "first"); // the turn failed: it goes back to the front
    assert.equal(controller.takeQueued("k4.md"), "first");
    assert.equal(controller.takeQueued("k4.md"), "second");
    assert.equal(controller.takeQueued("k4.md"), null);
    assert.equal(controller.queuedCount("k4.md"), 0);
    // a renamed note keeps its queue, a deleted one loses it
    controller.onRename({ path: "moved.md" } as TFile, "other.md");
    assert.equal(controller.queuedCount("other.md"), 0);
    assert.equal(controller.queuedCount("moved.md"), 1);
    controller.onDelete("moved.md");
    assert.equal(controller.queuedCount("moved.md"), 0);
    // inputs that were sent are remembered for Up/Down in other notes, without repeating
    assert.equal(controller.sentInputs[controller.sentInputs.length - 1], "hello queue");
    await run("k4.md", "hello queue");
    assert.notDeepEqual(controller.sentInputs.slice(-2), ["hello queue", "hello queue"]);
  } finally {
    controller.onIdle = null;
  }
});

test("Esc Esc: the previous message opens in a new note, on a fork from just before it", { skip }, async () => {
  const made: Array<{ fm: string[]; prefix: string[]; draft?: string }> = [];
  const original = controller.createForkNote;
  controller.createForkNote = async (fm: string[], prefix: string[], draft?: string) => {
    made.push({ fm, prefix, draft });
    return app.vault.create(`edit-${made.length}-${Date.now()}.md`, [...fm, "", ...prefix, "", "```cxcli", draft ?? "", "```", ""].join("\n"));
  };
  try {
    writeFileSync(join(vault, "k5.md"), "---\ncxnote: session\n---\n\n```cxcli\n\n```\n");
    assert.match(String(await controller.editPrevious(fileOf("k5.md"))), /no earlier message/);
    let text = await run("k5.md", "first message");
    const thread = threadOf(text);
    // one message so far: nothing of the thread precedes it, so the new note starts a fresh session
    assert.equal(await controller.editPrevious(fileOf("k5.md")), null);
    assert.equal(made.length, 1);
    assert.equal(made[0].draft, "first message");
    assert.ok(!made[0].fm.some((l) => l.startsWith("cxnote-thread:")));
    assert.ok(made[0].fm.some((l) => l.startsWith("cxnote-parent:") && l.includes("k5")));
    assert.deepEqual(made[0].prefix, []);
    text = await run("k5.md", "second message\nwith two lines");
    text = await run("k5.md", "/pwd"); // a command is not a message
    const n = requests().length;
    assert.equal(await controller.editPrevious(fileOf("k5.md")), null);
    assert.equal(made.length, 2);
    assert.equal(made[1].draft, "second message\nwith two lines");
    const forked = made[1].fm.find((l) => l.startsWith("cxnote-thread:"))!.replace(/^cxnote-thread:\s*/, "").replace(/^"|"$/g, "");
    assert.ok(forked && forked !== thread);
    // the folded-in part ends with turn 1: the message being edited is not in it
    const inherited = made[1].prefix.join("\n");
    assert.match(inherited, /first message/);
    assert.doesNotMatch(inherited, /second message/);
    // forking asked the model nothing, and this note is as it was
    assert.equal(requests().length, n);
    assert.equal(read("k5.md"), text);
    assert.equal(threadOf(read("k5.md")), thread);
    // the fork holds the first exchange only: a turn on it sends "first message" but not the second
    const child = made[1];
    writeFileSync(join(vault, "k5-child.md"), [...child.fm, "", "```cxcli", "edited second", "```", ""].join("\n"));
    controller.authored.set("k5-child.md", "edited second");
    await controller.runFile(fileOf("k5-child.md"));
    const sent = userTexts(requests().pop()).join("\n");
    assert.match(sent, /first message/);
    assert.match(sent, /edited second/);
    assert.doesNotMatch(sent, /second message/);
  } finally {
    controller.createForkNote = original;
  }
});

test("'@': files of the working folder, hidden folders left out", { skip }, async () => {
  mkdirSync(join(vault, "sub", "deep"), { recursive: true });
  mkdirSync(join(vault, "node_modules", "x"), { recursive: true });
  writeFileSync(join(vault, "sub", "deep", "leaf.txt"), "x");
  writeFileSync(join(vault, "node_modules", "x", "index.js"), "x");
  writeFileSync(join(vault, "at.md"), "---\ncxnote: session\n---\n\n```cxcli\n\n```\n");
  controller.fileListCache.clear();
  const list: string[] = await controller.filesForFile(fileOf("at.md"));
  assert.ok(list.includes("sub/deep/leaf.txt"));
  assert.ok(list.includes("ref.md"));
  assert.ok(!list.some((p) => p.startsWith(".obsidian") || p.startsWith("node_modules") || p.includes("\\")));
  assert.equal(await controller.filesForFile(fileOf("at.md")), list); // cached
});

test("an input that starts with '--': --version stays in the note; text that only looks similar is an ordinary turn", { skip }, async () => {
  let text = await run("d1.md", "--version");
  assert.equal(lastState(text), "done");
  assert.match(lastBlock(text), /codex-cli 0\.172\.0/);
  // flags with a prompt go to the interactive screen (screen.test.ts); without one they say so, and nothing is sent
  const n = requests().length;
  text = await run("d1.md", "--model gpt-5.5-codex hello");
  assert.equal(lastState(text), "error");
  assert.match(lastBlock(text), /interactive screen cannot be opened here/);
  assert.equal(requests().length, n);
  for (const input of ["--- three dashes are text", "\\--model is a flag of codex"]) {
    text = await run("d2.md", input);
    assert.equal(lastState(text), "done", input);
    assert.match(lastBlock(text), /Hello from mock/, input);
  }
  assert.match(text, /^cxnote-thread: /m);
  assert.ok(userTexts(requests().pop()).some((x: string) => x.includes("--model is a flag of codex") && !x.includes("\\--")));
});


test("the automatic summary is part of the run: done when the run ends, not steerable, and Esc stops it without touching the turn", { skip }, async () => {
  conf.autoSummary = true;
  conf.autoSummaryEvery = 1;
  try {
    // written by the time the run is over (it used to be made in the background afterwards)
    let text = await run("as1.md", "hello summary");
    assert.equal(lastState(text), "done");
    assert.match(text, /^cxnote-summary: .+$/m);
    assert.match(text, /^cxnote-summary-turn: "?1"?$/m);
    assert.equal(controller.isBusy("as1.md"), false);
    // a slow summary (the note's text, which the summary reads, makes the mock answer slowly)
    let whileSummarising: { busy: boolean; steer: string | null; state: string } | null = null;
    const started = Date.now();
    text = await run("as2.md", "SLOW", {
      during: async () => {
        const end = Date.now() + 30000;
        while (Date.now() < end && !/state=done/.test(read("as2.md"))) await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 1500)); // the summary's turn is under way
        whileSummarising = { busy: controller.isBusy("as2.md"), steer: await controller.steer("as2.md", "not for the summary"), state: String(lastState(read("as2.md"))) };
        await controller.abort("as2.md");
      },
    });
    assert.deepEqual({ busy: whileSummarising!.busy, state: whileSummarising!.state }, { busy: true, state: "done" });
    assert.match(String(whileSummarising!.steer), /no turn/);
    // stopped: the turn's block is as it was, no summary was written, and the run ended promptly
    assert.deepEqual(markers(text).map((m) => m.state), ["done"]);
    assert.doesNotMatch(text, /^cxnote-summary:/m);
    assert.doesNotMatch(text, /not for the summary/);
    assert.ok(!requests().some((r: any) => userTexts(r).some((x: string) => x.includes("not for the summary"))));
    assert.equal(controller.isBusy("as2.md"), false);
    assert.ok(Date.now() - started < 25000, "the summary was not stopped");
  } finally {
    conf.autoSummary = false;
    conf.autoSummaryEvery = 10;
  }
});

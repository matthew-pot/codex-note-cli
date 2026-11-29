/**
 * The interactive screen end to end (spec 13): the real `codex` screen in the plugin's pseudo-terminal
 * (Python helper), the mock Responses API, and the controller. What the screen shows is read through
 * @xterm/headless, the same parser the tab uses.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createServer } from "node:net";
import { Terminal } from "@xterm/headless";
import { makeApp, modalAnswers, modalLog, notices, TFile } from "../fakes/obsidian";
import { TermSession, TermEnd } from "../../src/term/session";

const CODEX = process.env.CODEX_BIN ?? (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "codex")).find((p) => existsSync(p)) ?? "codex";
const FIXTURES = join(process.cwd(), "test", "integration", "fixtures");
const skip = !existsSync(CODEX) ? "codex missing" : spawnSync("python3", ["-c", "import pty"]).status !== 0 ? "python3 with pty missing" : false;

const pad = (n: number) => String(n).padStart(2, "0");
(globalThis as any).document = { createElement: () => ({}), body: {}, activeElement: null, querySelector: () => null };
(globalThis as any).createEl = () => ({});
(globalThis as any).window = { setTimeout, clearTimeout, setInterval, clearInterval, moment: () => { const d = new Date(); const m: any = { locale: () => m, format: (f: string) => f.replace("YYYY", String(d.getFullYear())).replace("MM", pad(d.getMonth() + 1)).replace("DD", pad(d.getDate())).replace("HH", pad(d.getHours())).replace("mm", pad(d.getMinutes())).replace("ss", pad(d.getSeconds())) }; return m; } };

/** TermHost without a DOM: sessions drawn into headless terminals. */
class Headless {
  readonly screens = new Map<string, { session: TermSession; term: Terminal; ended: TermEnd | null }>();
  /** When false, ending does not report back (a crash of Obsidian, for the catch-up test). */
  report = true;
  async open(o: any): Promise<boolean> {
    const term = new Terminal({ rows: 40, cols: 140, allowProposedApi: true });
    const entry: any = { term, ended: null };
    const session = new TermSession(
      (chunk) => term.write(chunk),
      (e) => {
        entry.ended = e;
        if (this.report) o.onEnd(session.screenTail(), e, o.key);
      },
    );
    entry.session = session;
    this.screens.set(o.key, entry);
    session.start({ ...o.start, rows: 40, cols: 140 });
    if (o.typeWhenReady) void session.ready().then((ok) => ok && session.typeLine(o.typeWhenReady));
    return true;
  }
  isOpen(key: string) { return !!this.screens.get(key)?.session.running; }
  reveal() {}
  typeInto(key: string, text: string) { const s = this.screens.get(key)?.session; if (!s?.running) return false; s.typeLine(text); return true; }
  rename() {}
  async closeAll() { await Promise.all([...this.screens.values()].map((x) => x.session.running && x.session.close())); }
  /** The visible screen and the scrollback as text. */
  text(key: string): string {
    const t = this.screens.get(key)!.term;
    const b = t.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? "");
    return out.join("\n");
  }
  async waitFor(key: string, re: RegExp, ms = 30000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.screens.has(key) && re.test(this.text(key))) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }
  async type(key: string, text: string): Promise<void> {
    const s = this.screens.get(key)!.session;
    s.write(text);
    await new Promise((r) => setTimeout(r, 250));
    s.write("\r");
  }
}

let mock: ChildProcess | null = null;
let root = "", vault = "", home = "", codexHome = "", mockLog = "";
let app: any, controller: any, conf: any, host: Headless;

async function freePort(): Promise<number> {
  return new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
}

before(async () => {
  if (skip) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "cxscr-")));
  vault = join(root, "vault"); home = join(root, "home"); codexHome = join(home, ".codex"); mockLog = join(root, "mock.jsonl");
  for (const d of [vault, join(vault, "Private"), join(vault, ".obsidian"), codexHome]) mkdirSync(d, { recursive: true });
  writeFileSync(join(vault, "Private", "s.md"), "SECRET-FOLDER\n");
  writeFileSync(join(vault, "ref.md"), "REFERENCE-BODY\n");
  const port = await freePort();
  writeFileSync(join(codexHome, "config.toml"), `model = "gpt-5.5-codex"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n`);
  mock = spawn("python3", [join(FIXTURES, "mock_responses.py"), String(port)], { stdio: "ignore", env: { ...process.env, MOCK_LOG: mockLog } });
  for (let i = 0; i < 50; i++) { if (spawnSync("python3", ["-c", `import socket;s=socket.socket();s.connect(("127.0.0.1",${port}))`]).status === 0) break; await new Promise((r) => setTimeout(r, 100)); }
  process.env.HOME = home;
  const C = await import("../../src/run/controller");
  const { resolveLaunch } = await import("../../src/run/proc");
  app = makeApp(vault);
  conf = { ...C.DEFAULTS, blockedFolders: "Private" };
  const detected = { launch: resolveLaunch(CODEX), env: { ...process.env, HOME: home, CODEX_HOME: codexHome, MOCK_KEY: "k" }, version: "0.172.0" };
  controller = new C.Controller(app, () => conf, async () => detected, () => void 0, () => void 0, "0.4.0");
  host = new Headless();
  controller.term = host;
  // the folder is trusted, so no dialog asks
  app.saveLocalStorage("codex-note-cli-trusted", [vault]);
});

after(async () => {
  await host?.closeAll();
  mock?.kill();
  // no background server may be left behind (spec 13.4)
  if (root) {
    const left = spawnSync("sh", ["-c", `ps -eo args | grep -F "${root}" | grep -v grep | grep app-server || true`]).stdout.toString().trim();
    rmSync(root, { recursive: true, force: true });
    assert.equal(left, "", "a Codex process outlived the screen");
  }
});

const read = (name: string) => readFileSync(join(vault, name), "utf8");
const fileOf = (name: string): TFile => app.vault.getAbstractFileByPath(name);
const markers = (text: string) => [...text.matchAll(/cxcli:turn=(\d+) state=(\w+) tid=(\S+) hash=(\S+)/g)].map((m) => ({ turn: Number(m[1]), state: m[2], tid: m[3] }));
const threadOf = (text: string) => /^cxnote-thread: "?([^"\s]+)"?$/m.exec(text)?.[1] ?? null;
const requests = () => (existsSync(mockLog) ? readFileSync(mockLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).req) : []);
const userTexts = (req: any) => (req.input ?? []).filter((i: any) => i.type === "message" && i.role === "user").flatMap((i: any) => i.content.map((c: any) => c.text ?? ""));

async function runInput(name: string, input: string): Promise<void> {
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
  await controller.runFile(fileOf(name));
}

/** Close the screen like the tab does, then wait for the note to have been updated. */
async function closeScreen(key: string, path: string): Promise<void> {
  await host.screens.get(key)!.session.close();
  const end = Date.now() + 20000;
  while (controller.attached.has(path) || controller.pendingSyncs()[path]) {
    if (Date.now() > end) throw new Error("not written back");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("Python can run the screen", { skip }, async () => {
  const r = await controller.python(process.env, true);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("the note's thread opens in the real screen, under the note's protections, and its turns come back into the note", { skip }, async () => {
  await runInput("n1.md", "hello from the note");
  let text = read("n1.md");
  const thread = threadOf(text)!;
  assert.ok(thread);
  assert.equal(await controller.openInteractive(fileOf("n1.md"), { flags: [], prompt: "" }), null);
  const key = "note:n1.md";
  assert.ok(await host.waitFor(key, /Ask Codex|›/), host.text(key));
  // the note waits while its thread is in the screen
  notices.length = 0;
  await runInput("n1.md", "should not run");
  assert.match(notices.join("\n"), /open in the interactive screen/);
  // a turn in the screen: the blocked folder stays unreadable there too
  await host.type(key, "RUN:cat Private/s.md; cat ref.md");
  assert.ok(await host.waitFor(key, /Done\. Output was/), host.text(key));
  const shown = host.text(key);
  assert.match(shown, /REFERENCE-BODY/);
  assert.doesNotMatch(shown, /SECRET-FOLDER/);
  assert.match(shown, /Permission denied/);
  // a screen-only command works in the screen
  await host.type(key, "/status");
  assert.ok(await host.waitFor(key, /Profile cxnote/), host.text(key));
  await closeScreen(key, "n1.md");
  text = read("n1.md");
  // same thread; turn 1 from the note, turn 2 from the screen; the draft block emptied by runInput is still last
  assert.equal(threadOf(text), thread);
  const ms = markers(text);
  assert.deepEqual(ms.map((m) => [m.turn, m.state]), [[1, "done"], [2, "done"]]);
  assert.match(text, /```cxcli\nRUN:cat Private\/s\.md; cat ref\.md\n```/);
  assert.match(text, /interactive screen/);
  assert.match(text, /```cxcli\nshould not run\n```\n?$/);
  // the note continues the same thread, and Codex has the screen's turn in its history
  controller.authored.set("n1.md", "and from the note again");
  writeFileSync(join(vault, "n1.md"), text.replace(/```cxcli\nshould not run\n```/, "```cxcli\nand from the note again\n```"));
  await controller.runFile(fileOf("n1.md"));
  text = read("n1.md");
  assert.deepEqual(markers(text).map((m) => m.turn), [1, 2, 3]);
  const last = userTexts(requests().pop());
  assert.ok(last.some((x: string) => x.includes("RUN:cat Private/s.md")) && last.some((x: string) => x.includes("and from the note again")));
});

test("'--flags prompt' in a note without a thread: a new session in the screen, linked to the note when it ends", { skip }, async () => {
  await runInput("n2.md", "--model gpt-5.5-codex --search hello from flags\nsecond line");
  const key = "note:n2.md";
  assert.ok(controller.attached.has("n2.md"));
  assert.ok(await host.waitFor(key, /Hello from mock/), host.text(key));
  // the input went to the screen: the block is empty, nothing was written yet
  let text = read("n2.md");
  assert.equal(markers(text).length, 0);
  assert.match(text, /```cxcli\n\n```/);
  await closeScreen(key, "n2.md");
  text = read("n2.md");
  assert.ok(threadOf(text));
  assert.deepEqual(markers(text).map((m) => [m.turn, m.state]), [[1, "done"]]);
  assert.match(text, /```cxcli\nhello from flags\nsecond line\n```/);
  assert.ok(requests().some((r: any) => userTexts(r).some((x: string) => x === "hello from flags\nsecond line")));
  // "--version" stays in the note
  await runInput("n2.md", "--version");
  assert.match(read("n2.md"), /codex-cli 0\.172\.0/);
});

test("a screen command opens the screen and is typed into it; the IDE's own ones only explain", { skip }, async () => {
  await runInput("n3.md", "hello three");
  await runInput("n3.md", "/theme");
  const key = "note:n3.md";
  assert.ok(await host.waitFor(key, /catppuccin|enter select/i, 30000), host.text(key));
  assert.equal(markers(read("n3.md")).length, 1); // nothing written for /theme
  // another screen command goes into the same, open screen
  host.screens.get(key)!.session.write("\x1b");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await controller.openInteractive(fileOf("n3.md"), { flags: [], prompt: "", typeWhenReady: "/status" }), null);
  assert.ok(await host.waitFor(key, /Profile cxnote/), host.text(key));
  await closeScreen(key, "n3.md");
  assert.deepEqual(markers(read("n3.md")).map((m) => m.turn), [1]); // no new turn
  await runInput("n3.md", "/ide-context");
  assert.match(read("n3.md"), /belongs to Codex's own screen/);
  assert.equal(controller.attached.size, 0);
});

test("choosing the sandbox oneself asks first; 'no' opens nothing", { skip }, async () => {
  const asked = modalLog.length;
  modalAnswers.push(false);
  await runInput("n4.md", "--sandbox danger-full-access hello");
  assert.equal(modalLog.length, asked + 1);
  assert.match(modalLog[modalLog.length - 1], /without this note's protections/);
  assert.ok(!host.screens.has("note:n4.md"));
  assert.equal(controller.attached.has("n4.md"), false);
});

test("'/codex resume <id>' opens a screen Codex chooses, not linked to the note", { skip }, async () => {
  await runInput("n5.md", "hello five");
  const thread = threadOf(read("n5.md"))!;
  await runInput("n5.md", `/codex resume ${thread}`);
  assert.equal(controller.attached.has("n5.md"), false);
  const key = [...host.screens.keys()].find((k) => k.startsWith("plain:n5.md"))!;
  assert.ok(key);
  assert.ok(await host.waitFor(key, /hello five/), host.text(key));
  await host.screens.get(key)!.session.close();
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(markers(read("n5.md")).map((m) => m.turn), [1]);
});

test("a screen that ended without reporting (Obsidian quit) is written in before the next run", { skip }, async () => {
  await runInput("n6.md", "hello six");
  assert.equal(await controller.openInteractive(fileOf("n6.md"), { flags: [], prompt: "" }), null);
  const key = "note:n6.md";
  assert.ok(await host.waitFor(key, /Ask Codex|›/));
  await host.type(key, "made while Obsidian was open");
  assert.ok(await host.waitFor(key, /Hello from mock[\s\S]*Hello from mock/));
  host.report = false;
  try {
    await host.screens.get(key)!.session.close();
  } finally {
    host.report = true;
  }
  // what a restart leaves: the record on this device, no screen
  controller.attached.delete("n6.md");
  assert.ok(controller.pendingSyncs()["n6.md"]);
  await runInput("n6.md", "after the restart");
  const text = read("n6.md");
  assert.deepEqual(markers(text).map((m) => m.turn), [1, 2, 3]);
  assert.match(text, /made while Obsidian was open[\s\S]*after the restart/);
  assert.equal(controller.pendingSyncs()["n6.md"], undefined);
});

// ---------------------------------------------------------------------------
// The pseudo-terminal helper on its own

function plain(argv: string[], onData: (s: string) => void = () => void 0): TermSession {
  const s = new TermSession((c) => onData(Buffer.from(c).toString("latin1")));
  s.start({ python: "python3", argv, cwd: tmpdir(), env: process.env, rows: 24, cols: 80 });
  return s;
}

test("a paste larger than the terminal's buffer arrives whole while the program is printing", { skip }, async () => {
  const n = 300000;
  let out = "";
  // prints 400 KB, then reads the paste: with blocking writes the helper and the program waited on each other
  const s = plain(["python3", "-c", `import os,tty,time\ntty.setraw(0)\nos.write(1,b'READY')\ntime.sleep(0.5)\nos.write(1,b'x'*400000)\nd=0\nwhile d<${n}:\n    c=os.read(0,65536)\n    if not c: break\n    d+=len(c)\nos.write(1,('GOT %d' % d).encode())`], (x) => (out += x));
  const end = Date.now() + 5000;
  while (!out.includes("READY") && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  s.write("y".repeat(n));
  const e = await s.waitEnd(20000);
  assert.ok(e, "the program did not end: " + out.slice(-80));
  assert.match(out, new RegExp(`GOT ${n}$`));
  assert.equal(e!.code, 0);
});

test("the helper reports the program's exit code, passes signals and sizes, and keeps its control pipe to itself", { skip }, async () => {
  let out = "";
  let s = plain(["python3", "-c", "import sys; sys.exit(7)"]);
  assert.equal((await s.waitEnd(10000))!.code, 7);
  s = plain(["no-such-program-xyz"], (x) => (out += x));
  assert.equal((await s.waitEnd(10000))!.code, 127);
  assert.match(out, /cannot start no-such-program-xyz/);
  // size at start and after a resize; descriptor 3 (the control pipe) is not open in the program
  out = "";
  s = plain(["python3", "-c", "import os,sys,time,shutil\nprint(shutil.get_terminal_size())\ntry:\n    os.fstat(3); print('FD3 open')\nexcept OSError:\n    print('FD3 closed')\nsys.stdout.flush()\ntime.sleep(1)\nprint(shutil.get_terminal_size()); sys.stdout.flush(); time.sleep(30)"], (x) => (out += x));
  await new Promise((r) => setTimeout(r, 500));
  s.resize(50, 132);
  const end = Date.now() + 5000;
  while (!/columns=132, lines=50/.test(out) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /columns=80, lines=24/);
  assert.match(out, /FD3 closed/);
  assert.match(out, /columns=132, lines=50/);
  s.signal("TERM");
  const e = await s.waitEnd(5000);
  assert.ok(e && e.code !== 0, JSON.stringify(e));
  // close(): a program that ignores Ctrl+C is ended all the same
  s = plain(["python3", "-c", "import signal,time,tty\ntty.setraw(0)\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\ntime.sleep(60)"]);
  await new Promise((r) => setTimeout(r, 500));
  const t0 = Date.now();
  const closed = await s.close();
  assert.ok(closed.code !== 0 && Date.now() - t0 < 9000, JSON.stringify(closed));
});

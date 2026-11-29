import { test } from "node:test";
import assert from "node:assert/strict";
import { choosesSandbox, interactiveArgs, linkedCliArgs, MAX_CONFIG_CHARS, plainArgs } from "../../src/term/launch";
import { endedThread, stripTerminal } from "../../src/term/session";
import { insertTurns, newTurns, noteTids, turnBlocks, turnInput } from "../../src/term/sync";
import { findExecutableInput, findOutputBlocks, inputText, parseFrontmatter } from "../../src/core/session";
import { parseInput } from "../../src/core/input";
import { SLASH } from "../../src/core/commands";

const profile = { default_permissions: "cxnote", "permissions.cxnote": { extends: ":workspace", filesystem: { "/v/Private": "deny", '/v/a "b"': "deny" } } };

test("the interactive screen's command line: resume the note's thread, the profile, no background server", () => {
  const r = interactiveArgs({ thread: "T-1", flags: ["--model", "gpt-5.5", "--search"], prompt: "look at this", config: profile, approvalPolicy: "on-request" });
  assert.deepEqual(r.args, [
    "resume",
    "--no-daemon",
    "-c", 'default_permissions="cxnote"',
    "-c", 'permissions.cxnote={ "extends" = ":workspace", "filesystem" = { "/v/Private" = "deny", "/v/a \\"b\\"" = "deny" } }',
    "-c", 'approval_policy="on-request"',
    "--model", "gpt-5.5", "--search",
    "--", "T-1", "look at this",
  ]);
  assert.ok(r.configChars > 50 && r.configChars < MAX_CONFIG_CHARS);
  // no thread yet: a new session, the prompt after "--" so that "-x" or "exec" stays a prompt
  assert.deepEqual(interactiveArgs({ thread: null, flags: [], prompt: "-starts with a dash", config: null, approvalPolicy: "on-request" }).args, ["--no-daemon", "--", "-starts with a dash"]);
  assert.deepEqual(interactiveArgs({ thread: null, flags: [], prompt: "", config: null, approvalPolicy: "on-request" }).args, ["--no-daemon"]);
  assert.deepEqual(interactiveArgs({ thread: "T", flags: [], prompt: "", config: null, approvalPolicy: "never" }).args, ["resume", "--no-daemon", "--", "T"]);
  // the user's own approval flag wins; --remote and --no-daemon are not doubled
  const own = interactiveArgs({ thread: null, flags: ["-a", "never", "--remote", "ws://x"], prompt: "", config: profile, approvalPolicy: "on-request" }).args;
  assert.ok(!own.includes("--no-daemon"));
  assert.ok(!own.some((a) => a.startsWith("approval_policy=")));
  assert.equal(interactiveArgs({ thread: null, flags: ["--no-daemon"], prompt: "", config: null, approvalPolicy: "on-request" }).args.filter((a) => a === "--no-daemon").length, 1);
});

test("flags that choose the sandbox themselves are recognised", () => {
  for (const f of [["--sandbox", "read-only"], ["-s", "workspace-write"], ["--yolo"], ["--dangerously-bypass-approvals-and-sandbox"], ["-p", "x"], ["--oss"], ["-c", "sandbox_mode=x"], ["--approve-for-me"]]) assert.ok(choosesSandbox(f), f.join(" "));
  for (const f of [[], ["--model", "x"], ["--search"], ["-a", "on-request"], ["-c", "model=x"]]) assert.ok(!choosesSandbox(f), f.join(" "));
});

test("which '/codex' lines open the note's own screen", () => {
  assert.deepEqual(linkedCliArgs([]), { flags: [], prompt: "" });
  assert.deepEqual(linkedCliArgs(["-m", "gpt-5.5", "fix", "it"]), { flags: ["-m", "gpt-5.5"], prompt: "fix it" });
  assert.deepEqual(linkedCliArgs(["--search", "--", "-x"]), { flags: ["--search"], prompt: "-x" });
  for (const argv of [["resume", "--last"], ["fork"], ["agents"], ["cloud"], ["exec", "x"], ["doctor"], ["--version"]]) assert.equal(linkedCliArgs(argv), null, argv.join(" "));
});

test("the screen's last words name the session to resume", () => {
  const screen = "\x1b[2mToken usage: total=240\x1b[0m\r\nTo continue this session, run:\r\n  codex resume 01a22874-ded7-7aa2-8312-01ce4f551cee\r\n";
  assert.equal(endedThread(stripTerminal(screen)), "01a22874-ded7-7aa2-8312-01ce4f551cee");
  assert.equal(endedThread("codex resume 01a22874-0000-7aa2-8312-01ce4f551cee then codex resume 01a22874-1111-7aa2-8312-01ce4f551cee"), "01a22874-1111-7aa2-8312-01ce4f551cee");
  assert.equal(endedThread("codex resume --last"), null);
  assert.equal(stripTerminal("a\x1b]0;title\x07b\x1b[31mc\x1b[0m\r\nd"), "abc\nd");
});

test("screen commands go to the screen; the IDE's own ones explain themselves", () => {
  const ide = Object.entries(SLASH).filter(([, s]) => s.ideOnly).map(([n]) => n).sort();
  assert.deepEqual(ide, ["cloud", "cloud-environment", "ide-context", "local", "project"]);
  for (const n of ide) assert.equal(SLASH[n].kind, "screen");
  assert.equal(SLASH.exit.kind, "local");
  assert.equal(SLASH.theme.kind, "screen");
  assert.equal(parseInput("/theme").kind, "slash");
});

// ---------------------------------------------------------------------------
// Taking the screen's turns into the note

const turn = (id: string, user: string | null, reply: string, status = "completed", extra: any[] = []) => ({
  id,
  status,
  startedAt: 1795975051,
  completedAt: 1795975060,
  items: [...(user !== null ? [{ type: "userMessage", content: [{ type: "text", text: user, text_elements: [] }] }] : []), ...extra, { type: "agentMessage", text: reply }],
});
const opts = {
  cwd: "/v",
  footerTail: "interactive screen",
  sanitize: (x: string) => x.split("\n").map((l) => `> ${l}`).join("\n"),
  stateLabel: (s: "done" | "aborted") => (s === "done" ? "Done" : "Stopped"),
  stamp: (sec: number | null) => ({ heading: sec ? `S${sec}` : "now", time: sec ? `T${sec}` : "now" }),
  toolLimit: 2000,
  toolsOpen: false,
};
const note = (body: string[]) => ["---", "cxnote: session", "cxnote-thread: T", "---", "", ...body];

test("only the turns after the note's last one are new", () => {
  const turns = [turn("a", "1", "r1"), turn("b", "2", "r2"), turn("c", "3", "r3")];
  assert.deepEqual(newTurns(turns, new Set()).map((x) => x.id), ["a", "b", "c"]);
  assert.deepEqual(newTurns(turns, new Set(["a"])).map((x) => x.id), ["b", "c"]);
  assert.deepEqual(newTurns(turns, new Set(["a", "c"])).map((x) => x.id), []);
  assert.deepEqual(newTurns(turns, new Set(["b", "zzz"])).map((x) => x.id), ["c"]);
});

test("what was typed: the message, a shell line, images", () => {
  assert.equal(turnInput(turn("a", "hello\nthere", "r")), "hello\nthere");
  assert.equal(turnInput({ items: [{ type: "commandExecution", source: "userShell", command: "/bin/bash -lc 'ls -la'" }] }), "!ls -la");
  assert.equal(turnInput({ items: [{ type: "userMessage", content: [{ type: "text", text: "see" }, { type: "localImage", path: "/a.png" }] }] }), "see\n[image: /a.png]");
  assert.equal(turnInput({ items: [] }), "");
});

test("imported turns: an input block and an output block each, before the trailing draft; the thread is set when missing", () => {
  const base = note(["```cxcli", "first", "```", "", "> [!cxcli-out] Turn 1 · x", "> <!-- cxcli:turn=1 state=done tid=a hash=h -->", "> r1", "", "```cxcli", "a draft", "```", ""]);
  const turns = [turn("a", "first", "r1"), turn("b", "from the screen\n```js\nx\n```", "r2", "completed", [{ type: "commandExecution", command: "ls", aggregatedOutput: "f\n", exitCode: 0, status: "completed" }]), turn("c", "stopped one", "partial", "interrupted")];
  const fresh = newTurns(turns, noteTids(base));
  const out = insertTurns(base, fresh, opts, null)!;
  const blocks = findOutputBlocks(out);
  assert.deepEqual(blocks.map((b) => [b.marker!.turn, b.marker!.state, b.marker!.tid]), [[1, "done", "a"], [2, "done", "b"], [3, "aborted", "c"]]);
  const text = out.join("\n");
  assert.match(text, /````cxcli\nfrom the screen\n```js\nx\n```\n````/); // the fence grew around the one in the message
  assert.match(text, /> \[!cxcli-out\] Turn 2 · S1795975051/);
  assert.match(text, /Done T1795975060 · interactive screen/);
  assert.match(text, /Stopped T1795975060 · interactive screen/);
  assert.match(text, /exec/); // the command is in the tool record
  // the draft is still the last, executable block
  const exec = findExecutableInput(out)!;
  assert.equal(inputText(out, exec), "a draft");
  assert.equal(parseFrontmatter(out)["cxnote-thread"], "T");
  // nothing new: nothing to do
  assert.equal(insertTurns(out, newTurns(turns, noteTids(out)), opts, null), null);
  // a note without a thread gets it, and an empty block stays at the end
  const bare = ["---", "cxnote: session", "---", "", "```cxcli", "", "```", ""];
  const set = insertTurns(bare, [turn("x", "hi", "yo")], opts, "NEW-THREAD")!;
  assert.equal(parseFrontmatter(set)["cxnote-thread"], "NEW-THREAD");
  assert.equal(inputText(set, findExecutableInput(set)!), "");
  assert.deepEqual(findOutputBlocks(set).map((b) => b.marker!.tid), ["x"]);
  // the imported blocks are not touched by the edit check
  assert.equal(findOutputBlocks(set).length, 1);
});

test("an imported output block is a finished block of this plugin's own format", () => {
  const lines = turnBlocks(turn("q", "ask", "answer"), 7, opts);
  assert.equal(lines[0], "```cxcli");
  assert.equal(lines[1], "ask");
  const doc = [...lines, ""];
  const b = findOutputBlocks(doc)[0];
  assert.deepEqual([b.marker!.turn, b.marker!.state, b.marker!.tid], [7, "done", "q"]);
});

test("'/codex resume' and '/codex fork' get --no-daemon; 'agents' and 'cloud' stay as typed", () => {
  assert.deepEqual(plainArgs(["resume", "T"]), ["resume", "T", "--no-daemon"]);
  assert.deepEqual(plainArgs(["fork", "--last"]), ["fork", "--last", "--no-daemon"]);
  assert.deepEqual(plainArgs(["-m", "x", "resume", "--", "T", "-p"]), ["-m", "x", "resume", "--no-daemon", "--", "T", "-p"]);
  assert.deepEqual(plainArgs(["resume", "--remote", "ws://h", "T"]), ["resume", "--remote", "ws://h", "T"]);
  assert.deepEqual(plainArgs(["resume", "--no-daemon"]), ["resume", "--no-daemon"]);
  assert.deepEqual(plainArgs(["agents"]), ["agents"]);
  assert.deepEqual(plainArgs(["cloud"]), ["cloud"]);
});

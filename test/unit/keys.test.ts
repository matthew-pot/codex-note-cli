import { test } from "node:test";
import assert from "node:assert/strict";
import { HistoryPos, KeyEventLike, KeyState, historyEntries, historyStep, inputBlockEdit, isBrowsing, isTerminalEditor, keyAction, queuedFate } from "../../src/core/keys";
import { findExecutableInput, inputText } from "../../src/core/session";

const key = (k: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({ key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
const ctrl = (k: string) => key(k, { ctrlKey: true });
const idle: KeyState = { inExec: true, running: false, empty: true, selectionEmpty: true, firstLine: true, lastLine: true, browsing: false, escArmed: false };
const st = (over: Partial<KeyState>): KeyState => ({ ...idle, ...over });

test("Up and Down walk the earlier inputs only from an empty block or a recalled one", () => {
  assert.equal(keyAction(key("ArrowUp"), idle), "historyPrev");
  assert.equal(keyAction(key("ArrowUp"), st({ empty: false })), null); // text the user typed: the cursor moves
  assert.equal(keyAction(key("ArrowUp"), st({ empty: false, browsing: true })), "historyPrev");
  assert.equal(keyAction(key("ArrowUp"), st({ empty: false, browsing: true, firstLine: false })), null); // inside a recalled multi-line input
  assert.equal(keyAction(key("ArrowUp"), st({ inExec: false })), null);
  assert.equal(keyAction(key("ArrowUp"), st({ selectionEmpty: false })), null);
  assert.equal(keyAction(key("ArrowDown"), idle), null); // nothing recalled: Down leaves the block as usual
  assert.equal(keyAction(key("ArrowDown"), st({ empty: false, browsing: true })), "historyNext");
  assert.equal(keyAction(key("ArrowDown"), st({ empty: false, browsing: true, lastLine: false })), null);
  for (const mods of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) assert.equal(keyAction(key("ArrowUp", mods), idle), null);
});

test("Ctrl shortcuts act inside the input block, and leave other places alone", () => {
  assert.equal(keyAction(ctrl("r"), st({ empty: false })), "historySearch");
  assert.equal(keyAction(ctrl("o"), st({ empty: false })), "copyReply");
  assert.equal(keyAction(ctrl("g"), st({ empty: false })), "externalEditor");
  assert.equal(keyAction(ctrl("l"), st({ empty: false })), "clearView");
  for (const k of ["r", "g", "l"]) assert.equal(keyAction(ctrl(k), st({ inExec: false })), null, k);
  assert.equal(keyAction(ctrl("o"), st({ inExec: false })), null);
  assert.equal(keyAction(ctrl("o"), st({ inExec: false, running: true })), "copyReply");
  assert.equal(keyAction(ctrl("l"), st({ running: true })), null); // unavailable while a task is running
  // Caps Lock and layouts: the physical key decides
  assert.equal(keyAction({ key: "R", code: "KeyR", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, idle), "historySearch");
  // Cmd, AltGr (Ctrl+Alt) and Shift combinations are other shortcuts
  for (const mods of [{ metaKey: true }, { altKey: true }, { shiftKey: true }]) assert.equal(keyAction(key("r", { ctrlKey: true, ...mods }), idle), null);
  for (const k of ["a", "v", "x", "z", "f", "s", "p", "k"]) assert.equal(keyAction(ctrl(k), idle), null, k);
});

test("Ctrl+C: stop a run, close an idle note with an empty block, never take a copy away", () => {
  assert.equal(keyAction(ctrl("c"), st({ running: true, inExec: false })), "interrupt");
  assert.equal(keyAction(ctrl("c"), idle), "closeNote");
  assert.equal(keyAction(ctrl("c"), st({ empty: false })), null); // text in the block: the usual Ctrl+C
  assert.equal(keyAction(ctrl("c"), st({ inExec: false })), null);
  assert.equal(keyAction(ctrl("c"), st({ selectionEmpty: false })), null);
  assert.equal(keyAction(ctrl("c"), st({ selectionEmpty: false, running: true })), null);
});

test("Alt+R switches the view; on macOS Alt+R arrives as another character", () => {
  assert.equal(keyAction(key("r", { altKey: true }), idle), "toggleRaw");
  assert.equal(keyAction({ key: "®", code: "KeyR", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false }, idle), "toggleRaw");
  assert.equal(keyAction(key("r", { altKey: true }), st({ inExec: false })), null);
  assert.equal(keyAction(key("r", { altKey: true }), st({ inExec: false, running: true })), "toggleRaw");
  assert.equal(keyAction(key("e", { altKey: true }), idle), null);
});

test("Esc twice on an empty input block edits the previous message", () => {
  assert.equal(keyAction(key("Escape"), idle), "armEscape");
  assert.equal(keyAction(key("Escape"), st({ escArmed: true })), "editPrevious");
  assert.equal(keyAction(key("Escape"), st({ empty: false })), null);
  assert.equal(keyAction(key("Escape"), st({ empty: false, escArmed: true })), null); // typed in between
  assert.equal(keyAction(key("Escape"), st({ inExec: false, escArmed: true })), null);
  assert.equal(keyAction(key("Escape"), st({ running: true, escArmed: true })), null); // Esc stops the run there
});

test("history: oldest first, blanks dropped, a repeated input kept once at its latest place", () => {
  assert.deepEqual(historyEntries(["a", "b\n", "", "  ", "a"], ["x", "b"]), ["x", "b", "a"]);
  assert.deepEqual(historyEntries([], []), []);
  assert.deepEqual(historyEntries(["one\ntwo"], ["one\ntwo  "]), ["one\ntwo"]);
});

test("editors that need a terminal are recognised by name, with or without a path", () => {
  for (const cmd of [["vim"], ["/usr/bin/nvim"], ["nano", "-w"], ["emacs", "-nw"], ["emacsclient", "-t"], ["C:\\tools\\vim.exe"], ["hx"]]) assert.ok(isTerminalEditor(cmd), cmd.join(" "));
  for (const cmd of [["code", "--wait"], ["emacs"], ["emacsclient", "-c"], ["subl", "-w"], ["gedit"], ["open", "-W", "-a", "TextEdit"], ["notepad.exe"], []]) assert.ok(!isTerminalEditor(cmd), cmd.join(" "));
});

/** Apply an edit the way the editor does, and say where the cursor lands (line, column). */
function apply(lines: string[], text: string, cursor: "start" | "end") {
  const e = inputBlockEdit(lines, text, cursor)!;
  const head = lines.slice(0, e.fromLine).join("\n");
  const offset = (e.fromLine > 0 ? head.length + 1 : 0) + e.anchor;
  const next = [...lines.slice(0, e.fromLine), ...e.insert.split("\n"), ...lines.slice(e.toLine + 1)];
  const upTo = next.join("\n").slice(0, offset).split("\n");
  return { next, line: upTo.length - 1, ch: upTo[upTo.length - 1].length };
}

test("recalled text replaces the input block exactly; the fence grows around a fence in the text", () => {
  const note = ["---", "cxnote: session", "---", "", "```cxcli", "old first", "```", "", "> [!cxcli-out] Turn 1 · x", "> <!-- cxcli:turn=1 state=done tid=t1 hash=h -->", "> reply", "", "```cxcli", "", "```", ""];
  for (const text of ["one line", "two\nlines", "has a fence\n```js\nx\n```\nafter", "````\ndeep\n````", "trailing  "]) {
    for (const cursor of ["start", "end"] as const) {
      const r = apply(note, text, cursor);
      const exec = findExecutableInput(r.next)!;
      assert.equal(inputText(r.next, exec), text.replace(/\s+$/, ""), text);
      // everything before the block is untouched
      assert.deepEqual(r.next.slice(0, 12), note.slice(0, 12));
      assert.equal(r.next[r.next.length - 1], "");
      assert.equal(r.line, cursor === "start" ? exec.contentStart : exec.contentEnd, `${text} ${cursor}`);
      assert.equal(r.ch, cursor === "start" ? 0 : r.next[exec.contentEnd].length, `${text} ${cursor}`);
    }
  }
  // back to an empty block
  const filled = apply(note, "something", "end").next;
  const emptied = apply(filled, "", "end");
  assert.deepEqual(emptied.next, note);
  assert.equal(emptied.line, 13);
  assert.equal(emptied.ch, 0);
  // no executable block (a turn is running, or the note has none)
  assert.equal(inputBlockEdit(["just text"], "x", "end"), null);
  assert.equal(inputBlockEdit([...note.slice(0, 9), "> <!-- cxcli:turn=1 state=running tid=- hash=h -->"], "x", "end"), null);
});

test("walking the history: newest first on Up, back down to an empty block, never past the oldest", () => {
  const list = ["oldest", "middle", "newest"];
  let calls = 0;
  const fresh = () => (calls++, list);
  let s = historyStep(null, fresh, -1)!;
  assert.deepEqual([s.text, s.pos!.index], ["newest", 2]);
  s = historyStep(s.pos, fresh, -1)!;
  s = historyStep(s.pos, fresh, -1)!;
  assert.deepEqual([s.text, s.pos!.index], ["oldest", 0]);
  assert.equal(historyStep(s.pos, fresh, -1), null); // nothing older: the block stays
  s = historyStep(s.pos, fresh, 1)!;
  assert.equal(s.text, "middle");
  s = historyStep(s.pos, fresh, 1)!;
  s = historyStep(s.pos, fresh, 1)!;
  assert.deepEqual([s.text, s.pos], ["", null]); // past the newest: empty again, the walk is over
  assert.equal(calls, 1); // the list is read once per walk, so it does not shift under the user
  assert.equal(historyStep(null, () => [], -1), null);
  assert.equal(historyStep(null, fresh, 1), null); // Down with nothing recalled
});

test("the walk continues only while the block still shows the recalled entry", () => {
  const pos: HistoryPos = { entries: ["a", "b\nc"], index: 1 };
  const doc = (body: string[]) => ["```cxcli", ...body, "```"];
  assert.ok(isBrowsing(pos, doc(["b", "c"])));
  assert.ok(isBrowsing(pos, doc(["b", "c", ""]))); // a trailing blank line is not an edit
  assert.ok(!isBrowsing(pos, doc(["b", "c!"])));
  assert.ok(!isBrowsing(pos, doc([""])));
  assert.ok(!isBrowsing(null, doc(["b", "c"])));
  assert.ok(!isBrowsing(pos, ["no block"]));
});

test("queued input: sent after a finished turn, held after a failed one, put back after a stopped one", () => {
  assert.equal(queuedFate("done", true), "send");
  assert.equal(queuedFate(undefined, true), "send"); // the run wrote no block (/exit, a command that only showed a notice)
  assert.equal(queuedFate("error", true), "hold");
  assert.equal(queuedFate("aborted", true), "restore");
  assert.equal(queuedFate("done", false), "hold"); // nowhere to put it
  assert.equal(queuedFate("aborted", false), "hold");
});

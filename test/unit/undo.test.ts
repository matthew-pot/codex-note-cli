import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, promises as fsp, writeFileSync, readFileSync, existsSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_TURNS, TurnRecorder, UndoStore, planUndo, reverseApply } from "../../src/run/undo";
import { rng } from "./_util";

const tmp = () => mkdtempSync(join(tmpdir(), "cxundo-"));

function unified(a: string, b: string, ctx: number): string {
  const d = tmp();
  writeFileSync(join(d, "a"), a);
  writeFileSync(join(d, "b"), b);
  return spawnSync("diff", [`-U${ctx}`, join(d, "a"), join(d, "b")], { encoding: "utf8" }).stdout;
}

test("reverseApply undoes real unified diffs exactly (random edits, 0–3 context lines, LF/CRLF, with and without a final newline)", () => {
  if (spawnSync("diff", ["--version"]).status !== 0) return;
  let checked = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    const r = rng(seed);
    const pool = ["a", "b", "c", "", "same", "x y", "  indented", "@@ -1 +1 @@", "\\ not a marker", "-dash", "+plus"];
    const nl = r.chance(0.25) ? "\r\n" : "\n";
    const old = Array.from({ length: r.int(15) }, () => r.pick(pool));
    const neu = [...old];
    for (let k = 1 + r.int(4); k > 0; k--) {
      const at = r.int(neu.length + 1);
      const op = r.int(3);
      if (op === 0) neu.splice(at, 0, r.pick(pool) + "!");
      else if (op === 1 && neu.length > 0) neu.splice(Math.min(at, neu.length - 1), 1);
      else if (neu.length > 0) neu[Math.min(at, neu.length - 1)] = "changed" + k;
    }
    const a = old.join(nl) + (old.length > 0 && r.chance(0.7) ? nl : "");
    const b = neu.join(nl) + (neu.length > 0 && r.chance(0.7) ? nl : "");
    if (a === b) continue;
    const diff = unified(a, b, r.int(4));
    assert.equal(reverseApply(b, diff), a, `seed ${seed}\n${JSON.stringify({ a, b })}\n${diff}`);
    checked++;
  }
  assert.ok(checked > 2500);
});

test("reverseApply: the forms Codex 0.172.0 sends (captured from the app-server)", () => {
  // blank context lines are " "
  assert.equal(reverseApply("a\n\nLINE2 changed\n\nline3\n", "@@ -2,3 +2,3 @@\n \n-line2\n+LINE2 changed\n \n"), "a\n\nline2\n\nline3\n");
  // CRLF files: the diff lines carry the \r
  assert.equal(reverseApply("a\r\n\r\nLINE2 changed\r\n\r\nz\r\n", "@@ -2,3 +2,3 @@\n \r\n-line2\r\n+LINE2 changed\r\n \r\n"), "a\r\n\r\nline2\r\n\r\nz\r\n");
  // apply_patch added a final newline; undo takes it away again
  assert.equal(reverseApply("line1\nLINE2 changed\n", "@@ -1,2 +1,2 @@\n line1\n-line2\n\\ No newline at end of file\n+LINE2 changed\n"), "line1\nline2");
  assert.equal(reverseApply("LINE2 changed\n", "@@ -1 +1 @@\n-line2\n+LINE2 changed\n"), "line2\n");
});

test("reverseApply: tolerance and failure", () => {
  const a = "1\n2\n3\n4\n5\n";
  const b = "1\n2\nTHREE\n4\n5\n";
  const diff = unified(a, b, 1);
  assert.equal(reverseApply("new top\n" + b, diff), "new top\n" + a); // shifted content still matches
  assert.equal(reverseApply("1\n2\nthree\n4\n5\n", diff), null); // a changed hunk fails
  assert.equal(reverseApply(b, "not a diff"), null);
  assert.equal(reverseApply(b, "@@ -1 +1 @@\n?bad line"), null);
  // context lines whose single space was stripped by a tool are still context
  assert.equal(reverseApply("a\n\nX\n\nz\n", "@@ -1,5 +1,5 @@\n a\n\n-x\n+X\n\n z\n"), "a\n\nx\n\nz\n");
  // mixed line endings: untouched lines keep theirs
  assert.equal(reverseApply("a\r\nB\nc\r\n", "@@ -1,3 +1,3 @@\n a\r\n-b\n+B\n c\r\n"), "a\r\nb\nc\r\n");
  // pure insertion at the top and at the end; pure deletion; everything deleted
  assert.equal(reverseApply("x\n1\n", "@@ -0,0 +1 @@\n+x\n"), "1\n");
  assert.equal(reverseApply("1\nx\n", "@@ -1,0 +2 @@\n+x\n"), "1\n");
  assert.equal(reverseApply("1\n3\n", "@@ -2 +1,0 @@\n-2\n"), "1\n2\n3\n");
  assert.equal(reverseApply("", "@@ -1,2 +0,0 @@\n-a\n-b\n"), "a\nb\n");
});

test("TurnRecorder: approved changes restore from the snapshot", async () => {
  const d = tmp();
  const f = join(d, "n.md");
  writeFileSync(f, "before");
  const rec = new TurnRecorder("th", "tu", d);
  const ch = [{ path: "n.md", kind: "update" as const, movePath: null, diff: "" }];
  await rec.beforeAccept("i1", ch);
  writeFileSync(f, "after");
  await rec.onCompleted("i1", "completed", ch);
  const created = join(d, "new.md");
  const ch2 = [{ path: created, kind: "add" as const, movePath: null, diff: "x" }];
  await rec.beforeAccept("i2", ch2);
  writeFileSync(created, "x");
  await rec.onCompleted("i2", "completed", ch2);
  const m = rec.manifest()!;
  assert.equal(m.entries.length, 2);
  const plan = await planUndo(m);
  assert.deepEqual(plan.cannot, []);
  assert.deepEqual(plan.items.map((i) => [i.path, i.action, i.content?.toString()]), [[f, "write", "before"], [created, "delete", undefined]]);
  // the user edited the file after the turn → refused
  writeFileSync(f, "edited by hand");
  assert.deepEqual((await planUndo(m)).cannot, [{ path: f, reason: "changed" }]);
});

test("TurnRecorder: declined and failed-without-write leave no record; the first snapshot wins", async () => {
  const d = tmp();
  const f = join(d, "n.md");
  writeFileSync(f, "v0");
  const rec = new TurnRecorder("th", "tu", d);
  const ch = [{ path: f, kind: "update" as const, movePath: null, diff: "" }];
  await rec.beforeAccept("a", ch);
  await rec.onCompleted("a", "declined", ch);
  assert.equal(rec.manifest(), null);
  await rec.beforeAccept("b", ch);
  await rec.onCompleted("b", "failed", ch); // nothing written
  assert.equal(rec.manifest(), null);
  await rec.beforeAccept("c", ch);
  writeFileSync(f, "v1");
  await rec.onCompleted("c", "completed", ch);
  await rec.beforeAccept("d", ch); // second change in the same turn
  writeFileSync(f, "v2");
  await rec.onCompleted("d", "completed", ch);
  const plan = await planUndo(rec.manifest()!);
  assert.equal(plan.items[0].content!.toString(), "v0");
  await rec.onCompleted("zz", "inProgress", ch); // ignored
});

test("TurnRecorder: unapproved changes are kept as diffs", async () => {
  const d = tmp();
  const rec = new TurnRecorder("th", "tu", d);
  const added = join(d, "added.md");
  writeFileSync(added, "hello\n");
  const upd = join(d, "upd.md");
  writeFileSync(upd, "1\nTWO\n3\n");
  const del = join(d, "gone.md");
  await rec.onCompleted("i", "completed", [
    { path: added, kind: "add", movePath: null, diff: "hello\n" },
    { path: upd, kind: "update", movePath: null, diff: "@@ -1,3 +1,3 @@\n 1\n-2\n+TWO\n 3\n" },
    { path: del, kind: "delete", movePath: null, diff: "old content\n" },
  ]);
  const plan = await planUndo(rec.manifest()!);
  assert.deepEqual(plan.cannot, []);
  const byPath = new Map(plan.items.map((i) => [i.path, i]));
  assert.equal(byPath.get(added)!.action, "delete");
  assert.equal(byPath.get(upd)!.content!.toString(), "1\n2\n3\n");
  assert.equal(byPath.get(del)!.content!.toString(), "old content\n");
});

test("a move known only as a diff is refused on both sides (the target is not deleted)", async () => {
  const d = tmp();
  const rec = new TurnRecorder("th", "tu", d);
  const to = join(d, "to.md");
  writeFileSync(to, "moved\n");
  await rec.onCompleted("i", "completed", [{ path: join(d, "from.md"), kind: "update", movePath: to, diff: "" }]);
  const plan = await planUndo(rec.manifest()!);
  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.cannot.map((c) => c.reason), ["patch", "patch"]);
});

test("files above the size limit are not snapshotted", async () => {
  const d = tmp();
  const big = join(d, "big.bin");
  await fsp.writeFile(big, Buffer.alloc(MAX_FILE_BYTES + 1));
  const rec = new TurnRecorder("th", "tu", d);
  const ch = [{ path: big, kind: "update" as const, movePath: null, diff: "" }];
  await rec.beforeAccept("i", ch);
  await rec.onCompleted("i", "completed", ch);
  assert.deepEqual((await planUndo(rec.manifest()!)).cannot, [{ path: big, reason: "tooLarge" }]);
  // exactly at the limit is fine
  const edge = join(d, "edge.bin");
  await fsp.writeFile(edge, Buffer.alloc(MAX_FILE_BYTES));
  const rec2 = new TurnRecorder("th", "tu", d);
  const ch2 = [{ path: edge, kind: "update" as const, movePath: null, diff: "" }];
  await rec2.beforeAccept("i", ch2);
  await fsp.writeFile(edge, "small");
  await rec2.onCompleted("i", "completed", ch2);
  assert.equal((await planUndo(rec2.manifest()!)).items[0].content!.length, MAX_FILE_BYTES);
});

test("UndoStore: save/load/markUndone, unsafe IDs, pruning to the newest turns", async () => {
  const root = tmp();
  const store = new UndoStore(root);
  const m = (turn: string) => ({ version: 1 as const, threadId: "../th/../x", turnId: turn, createdAt: 0, entries: [{ path: "/x", type: "diff" as const, afterHash: "absent", kind: "add" as const }] });
  for (let i = 0; i < MAX_TURNS + 5; i++) {
    await store.save(m(`t${i}`));
    const f = join(root, "___th____x", `t${i}.json`);
    assert.ok(existsSync(f));
    const when = new Date(Date.now() - (MAX_TURNS + 5 - i) * 1000);
    utimesSync(f, when, when);
  }
  await store.prune();
  assert.equal(await store.load("../th/../x", "t0"), null);
  assert.ok(await store.load("../th/../x", `t${MAX_TURNS + 4}`));
  const kept = (await fsp.readdir(join(root, "___th____x"))).length;
  assert.equal(kept, MAX_TURNS);
  const last = (await store.load("../th/../x", `t${MAX_TURNS + 4}`))!;
  await store.markUndone(last);
  assert.equal((await store.load("../th/../x", `t${MAX_TURNS + 4}`))!.undone, true);
  writeFileSync(join(root, "___th____x", "bad.json"), "{not json");
  assert.equal(await store.load("../th/../x", "bad"), null);
  assert.equal(JSON.parse(readFileSync(join(root, "___th____x", `t${MAX_TURNS + 4}.json`), "utf8")).turnId, `t${MAX_TURNS + 4}`);
});

const upd = (path: string, diff: string) => ({ path, kind: "update" as const, movePath: null, diff });

test("several unapproved changes to one file in a turn are undone together, newest first", async () => {
  const d = tmp();
  const f = join(d, "n.md");
  const rec = new TurnRecorder("th", "tu", d);
  writeFileSync(f, "1\nTWO\n3\n");
  await rec.onCompleted("i1", "completed", [upd(f, "@@ -1,3 +1,3 @@\n 1\n-2\n+TWO\n 3\n")]);
  writeFileSync(f, "1\nTWO\nTHREE\n");
  await rec.onCompleted("i2", "completed", [upd(f, "@@ -1,3 +1,3 @@\n 1\n TWO\n-3\n+THREE\n")]);
  const m = rec.manifest()!;
  assert.equal(m.entries.length, 1);
  assert.deepEqual(m.entries[0].diffs?.length, 2);
  const plan = await planUndo(JSON.parse(JSON.stringify(m)));
  assert.deepEqual(plan.cannot, []);
  assert.equal(plan.items[0].content!.toString(), "1\n2\n3\n");
});

test("combined records: add+update, add+delete, update+delete, delete+add", async () => {
  const d = tmp();
  const rec = new TurnRecorder("th", "tu", d);
  // created, then edited → undo deletes it
  const a = join(d, "a.md");
  writeFileSync(a, "x\n");
  await rec.onCompleted("1", "completed", [{ path: a, kind: "add", movePath: null, diff: "x\n" }]);
  writeFileSync(a, "y\n");
  await rec.onCompleted("2", "completed", [upd(a, "@@ -1 +1 @@\n-x\n+y\n")]);
  // created, then removed → nothing to undo
  const b = join(d, "b.md");
  writeFileSync(b, "x\n");
  await rec.onCompleted("3", "completed", [{ path: b, kind: "add", movePath: null, diff: "x\n" }]);
  rmSync(b);
  await rec.onCompleted("4", "completed", [{ path: b, kind: "delete", movePath: null, diff: "x\n" }]);
  // edited, then removed → undo writes the content from before the turn
  const c = join(d, "c.md");
  writeFileSync(c, "1\nTWO\n");
  await rec.onCompleted("5", "completed", [upd(c, "@@ -1,2 +1,2 @@\n 1\n-2\n+TWO\n")]);
  rmSync(c);
  await rec.onCompleted("6", "completed", [{ path: c, kind: "delete", movePath: null, diff: "1\nTWO\n" }]);
  // removed, then created again with other content → undo writes the original
  const e = join(d, "e.md");
  await rec.onCompleted("7", "completed", [{ path: e, kind: "delete", movePath: null, diff: "original\n" }]);
  writeFileSync(e, "new\n");
  await rec.onCompleted("8", "completed", [{ path: e, kind: "add", movePath: null, diff: "new\n" }]);
  const m = rec.manifest()!;
  assert.deepEqual(m.entries.map((x) => [x.path, x.kind]).sort(), [[a, "add"], [c, "delete"], [e, "delete"]].sort());
  const plan = await planUndo(m);
  assert.deepEqual(plan.cannot, []);
  const by = new Map(plan.items.map((i) => [i.path, i]));
  assert.equal(by.get(a)!.action, "delete");
  assert.equal(by.get(c)!.content!.toString(), "1\n2\n");
  assert.equal(by.get(e)!.content!.toString(), "original\n");
});

test("records that cannot be combined, failed changes and non-UTF-8 files are refused, not guessed", async () => {
  const d = tmp();
  const rec = new TurnRecorder("th", "tu", d);
  // an update, then an "add" over it: something else removed the file in between
  const f = join(d, "f.md");
  writeFileSync(f, "TWO\n");
  await rec.onCompleted("1", "completed", [upd(f, "@@ -1 +1 @@\n-2\n+TWO\n")]);
  await rec.onCompleted("2", "completed", [{ path: f, kind: "add", movePath: null, diff: "TWO\n" }]);
  // a failed second change that altered the file: the record keeps the hash of the first
  const g = join(d, "g.md");
  writeFileSync(g, "TWO\n");
  await rec.onCompleted("3", "completed", [upd(g, "@@ -1 +1 @@\n-2\n+TWO\n")]);
  writeFileSync(g, "half written\n");
  await rec.onCompleted("4", "failed", [upd(g, "@@ -1 +1 @@\n-TWO\n+3\n")]);
  // bytes that are not UTF-8
  const h = join(d, "h.bin");
  writeFileSync(h, Buffer.from([0x41, 0xff, 0x0a]));
  await rec.onCompleted("5", "completed", [upd(h, "@@ -1 +1 @@\n-B\n+A\n")]);
  const plan = await planUndo(rec.manifest()!);
  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.cannot.map((x) => [x.path, x.reason]).sort(), [[f, "patch"], [g, "changed"], [h, "patch"]].sort());
});

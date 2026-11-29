import { test } from "node:test";
import assert from "node:assert/strict";
import * as S from "../../src/core/session";
import { formatMarkerLine, hashBody, hashBodyCached, parseMarkerLine } from "../../src/core/marker";
import { oracle, rng, Rng, toNcli } from "./_util";

const STATES = ["running", "done", "aborted", "error"] as const;

function marker(r: Rng, turn: number): string {
  const kind = r.int(10);
  if (kind === 0) return "> <!-- cxcli:turn=0 state=done tid=- hash=- -->"; // invalid turn
  if (kind === 1) return `> <!-- cxcli:turn=${turn} state=weird tid=- hash=- -->`; // invalid state
  if (kind === 2) return "> plain second line";
  const state = r.pick(STATES);
  const tid = r.chance(0.5) ? "t" + r.int(1000) : null;
  const hash = state === "running" || r.chance(0.3) ? null : "abc" + r.int(10);
  const m = formatMarkerLine({ turn, state, tid, hash });
  return r.chance(0.15) ? "   " + m : m;
}

function block(r: Rng, out: string[], turnRef: { n: number }) {
  const k = r.int(16);
  const fenceChars = r.pick(["```", "````", "~~~", "~~~~"]);
  switch (k) {
    case 0:
    case 1:
    case 2: {
      // input block
      const lang = r.pick(["cxcli", "cxcli", "cxcli extra", "CXCLI", "cxcli2"]);
      const indent = r.pick(["", "", " ", "   ", "    "]);
      out.push(indent + fenceChars + lang);
      for (let i = r.int(3); i > 0; i--) out.push(r.pick(["hello", "", "/compact", "> quoted", "```", "~~~", fenceChars + "x"]));
      if (!r.chance(0.12)) out.push(r.chance(0.8) ? fenceChars : fenceChars + "`" ); // unclosed sometimes
      break;
    }
    case 3:
    case 4: {
      // other fence (may hide an output block)
      out.push(fenceChars + r.pick(["", "js", "md"]));
      for (let i = r.int(4); i > 0; i--) out.push(r.pick(["code", "> [!cxcli-out] Turn 9", "> <!-- cxcli:turn=9 state=done tid=- hash=- -->", "```cxcli", ""]));
      if (!r.chance(0.08)) out.push(fenceChars);
      break;
    }
    case 5:
    case 6:
    case 7:
    case 8: {
      // output block
      const header = r.pick(["> [!cxcli-out] Turn", "> [!cxcli-out]+ Turn", ">[!cxcli-out]- x", "   > [!cxcli-out]", "> [!cxcli-out]x", "    > [!cxcli-out] Turn", "> [!CXCLI-OUT] x"]);
      if (r.chance(0.1) && out.length > 0) out.push("> glued to a previous quote");
      out.push(header);
      turnRef.n += r.int(3);
      if (!r.chance(0.08)) out.push(marker(r, Math.max(1, turnRef.n)));
      for (let i = r.int(4); i > 0; i--) out.push(r.pick(["> body", ">", "> > [!cxcli-tool]- tools", "> > tool line", " > indented quote", "> ```", "> [!cxcli-out] nested"]));
      break;
    }
    case 9:
      out.push("");
      break;
    case 10:
      out.push(r.pick(["text", "# Heading", "- item", "  ", "> plain quote", "\t"]));
      break;
    case 11:
      out.push("---", "cxnote: true", "---");
      break;
    default:
      out.push("");
  }
}

function randomDoc(r: Rng): string[] {
  const out: string[] = [];
  const turn = { n: 1 };
  for (let i = r.int(18); i > 0; i--) block(r, out, turn);
  return out;
}

const markerOf = (m: any) => (m ? { turn: m.turn, state: m.state, hash: m.hash, tid: m.tid ?? m.aid ?? null } : null);
const outNorm = (o: any) => (o ? { headerLine: o.headerLine, markerLine: o.markerLine, endLine: o.endLine, marker: markerOf(o.marker) } : null);
const inNorm = (b: any) => (b ? { startLine: b.startLine, endLine: b.endLine, closed: b.closed, contentStart: b.contentStart, contentEnd: b.contentEnd } : null);

test("index queries match Claude Note CLI 0.5.1 on random notes", () => {
  const N = 6000;
  for (let seed = 1; seed <= N; seed++) {
    const r = rng(seed);
    const lines = randomDoc(r);
    const old = toNcli(lines);
    const ctx = `seed ${seed}:\n${lines.join("\n")}`;
    assert.deepEqual(S.findOutputBlocks(lines).map(outNorm), oracle.findOutputBlocks(old).map(outNorm), ctx);
    assert.deepEqual(S.findInputBlocks(lines).map(inNorm), oracle.findInputBlocks(old).map(inNorm), ctx);
    assert.equal(S.hasRunningTurn(lines), oracle.hasRunningTurn(old), ctx);
    assert.equal(S.findFinalBoundary(lines), oracle.findFinalBoundary(old), ctx);
    assert.deepEqual(inNorm(S.findExecutableInput(lines)), inNorm(oracle.findExecutableInput(old)), ctx);
    assert.deepEqual(inNorm(S.pendingInputBlock(lines)), inNorm(oracle.pendingInputBlock(old)), ctx);
    assert.equal(S.nextTurnNumber(lines), oracle.nextTurnNumber(old), ctx);
    for (let c = -1; c <= lines.length; c++) {
      const a = S.classifyCursor(lines, c) as any;
      const b = oracle.classifyCursor(old, c);
      assert.equal(a.kind, b.kind, `${ctx}\ncursor ${c}`);
      assert.deepEqual(inNorm(a.block), inNorm(b.block), `${ctx}\ncursor ${c}`);
    }
    for (const ib of S.findInputBlocks(lines)) {
      const ob = oracle.findInputBlocks(old).find((x: any) => x.startLine === ib.startLine);
      assert.deepEqual(outNorm(S.outputBlockAfter(lines, ib)), outNorm(oracle.outputBlockAfter(old, ob)), ctx);
      const blk = S.buildOutputBlock({ turn: 3, state: "running", startedAt: "now", body: "" });
      assert.deepEqual(toNcli(S.insertRunningBlock(lines, ib, blk)), oracle.insertRunningBlock(old, ob, toNcli(blk)), ctx);
    }
    assert.deepEqual(toNcli(S.ensureTrailingInput(lines)), oracle.ensureTrailingInput(old), ctx);
    const rec = S.recoverStaleRunning(lines, "stopped");
    const orec = oracle.recoverStaleRunning(old, "stopped");
    assert.deepEqual(rec.recovered, orec.recovered, ctx);
    // hashes differ only through the marker translation, so compare structure line by line
    assert.equal(rec.lines.length, orec.lines.length, ctx);
    assert.deepEqual(S.findOutputBlocks(rec.lines).map((o) => o.marker?.state ?? null), oracle.findOutputBlocks(orec.lines).map((o: any) => o.marker?.state ?? null), ctx);
  }
});

test("inFenceAt agrees with a linear scan, including boundaries", () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const lines = randomDoc(rng(seed));
    const fences = S.indexDoc(lines).fences;
    for (let l = -2; l <= lines.length + 1; l++) {
      const want = fences.some((f) => l >= f.startLine && l <= f.endLine);
      assert.equal(S.inFenceAt(lines, l), want, `seed ${seed} line ${l}`);
    }
  }
});

test("index cache: same array hits, new arrays and mutated lengths rebuild", () => {
  const lines = ["```cxcli", "hi", "```"];
  const a = S.indexDoc(lines);
  assert.equal(S.indexDoc(lines), a);
  assert.notEqual(S.indexDoc([...lines]), a);
  const grown = [...lines];
  S.indexDoc(grown);
  grown.push("```cxcli");
  assert.equal(S.indexDoc(grown).inputs.length, 2);
});

test("empty and degenerate notes", () => {
  for (const lines of [[], [""], ["```cxcli"], ["```"], ["> [!cxcli-out]"], ["```cxcli", "```"]]) {
    const old = toNcli(lines);
    assert.deepEqual(inNorm(S.findExecutableInput(lines)), inNorm(oracle.findExecutableInput(old)));
    assert.deepEqual(toNcli(S.ensureTrailingInput(lines)), oracle.ensureTrailingInput(old));
    assert.equal(S.nextTurnNumber(lines), oracle.nextTurnNumber(old));
  }
  assert.deepEqual(S.ensureTrailingInput([]), ["", "```cxcli", "", "```", ""]);
  assert.equal(S.inputText(["```cxcli", "```"], S.findInputBlocks(["```cxcli", "```"])[0]), "");
});

test("replaceRunningBlock targets only the running block of that turn", () => {
  const run = S.buildOutputBlock({ turn: 2, state: "running", startedAt: "t", body: "x" });
  const done = S.buildOutputBlock({ turn: 1, state: "done", startedAt: "t", body: "y" });
  const lines = ["```cxcli", "a", "```", "", ...done, "", "```cxcli", "b", "```", "", ...run];
  assert.equal(S.replaceRunningBlock(lines, 1, ["X"]), null);
  assert.equal(S.replaceRunningBlock(lines, 3, ["X"]), null);
  const next = S.replaceRunningBlock(lines, 2, ["X"])!;
  assert.deepEqual(next.slice(-1), ["X"]);
  assert.equal(next.length, lines.length - run.length + 1);
});

test("markers: round trip, unsafe tokens, invalid fields", () => {
  const m = { turn: 7, state: "done" as const, tid: "019a-ff", hash: "0123456789ab" };
  assert.deepEqual(parseMarkerLine(formatMarkerLine(m)), m);
  assert.deepEqual(parseMarkerLine(formatMarkerLine({ ...m, tid: "a b-->" })), { ...m, tid: null });
  assert.equal(parseMarkerLine(formatMarkerLine({ ...m, tid: "x".repeat(81) }))!.tid, null);
  assert.equal(parseMarkerLine(formatMarkerLine({ ...m, tid: "x".repeat(80) }))!.tid, "x".repeat(80));
  for (const bad of ["> <!-- cxcli:turn=1.5 state=done -->", "> <!-- cxcli:turn=-1 state=done -->", "> <!-- cxcli:state=done -->", "> <!-- ncli:turn=1 state=done -->", "    > <!-- cxcli:turn=1 state=done -->"]) {
    assert.equal(parseMarkerLine(bad), null, bad);
  }
  assert.ok(parseMarkerLine("   > <!-- cxcli:turn=1 state=done -->  "));
  assert.ok(parseMarkerLine("><!-- cxcli:turn=1 state=done garbage =x -->"));
});

test("hash: trailing blank quote lines and CR are ignored; cache equals direct hash", () => {
  assert.equal(hashBody(["> a", ">", "> ", ""]), hashBody(["> a"]));
  assert.equal(hashBody(["> a\r"]), hashBody(["> a"]));
  assert.notEqual(hashBody(["> a", "> b"]), hashBody(["> a b"]));
  const r = rng(5);
  for (let i = 0; i < 2000; i++) {
    const body = Array.from({ length: r.int(5) }, () => r.pick(["> a", ">", "> b\r", "", "> c"]));
    assert.equal(hashBodyCached(body), hashBody(body));
  }
  // beyond the cache size: still correct
  for (let i = 0; i < 1200; i++) assert.equal(hashBodyCached([`> ${i}`]), hashBody([`> ${i}`]));
});

test("tamper check: edited body is detected, cached and uncached agree", () => {
  const blk = S.buildOutputBlock({ turn: 1, state: "done", startedAt: "t", body: "answer", footer: "tokens" });
  const lines = ["```cxcli", "q", "```", "", ...blk];
  const o = S.findOutputBlocks(lines)[0];
  assert.equal(S.isOutputTampered(lines, o), false);
  const edited = [...lines];
  edited[edited.length - 3] = "> changed";
  const o2 = S.findOutputBlocks(edited)[0];
  assert.equal(S.isOutputTampered(edited, o2), true);
  assert.equal(S.isOutputTampered(edited, o2, true), true);
  // trailing blank quote line does not count as tampering
  const padded = [...lines, ">"];
  assert.equal(S.isOutputTampered(padded, S.findOutputBlocks(padded)[0]), false);
});

test("frontmatter helpers", () => {
  const lines = ["---", "a: 1", 'b: "x y"', "---", "body"];
  assert.deepEqual(S.parseFrontmatter(lines).b, "x y");
  assert.deepEqual(S.setFrontmatterKey(lines, "c", "true"), ["---", "a: 1", 'b: "x y"', 'c: "true"', "---", "body"]);
  assert.deepEqual(S.setFrontmatterKey(["body"], "k", "v"), ["---", "k: v", "---", "body"]);
  assert.deepEqual(S.deleteFrontmatterKey(lines, "a"), ["---", 'b: "x y"', "---", "body"]);
  assert.deepEqual(S.stripFrontmatterLines(lines), ["body"]);
  assert.deepEqual(S.stripFrontmatterLines(["---", "unterminated"]), ["---", "unterminated"]);
  for (const v of ["", "true", "No", "~", "-1", "+2", "1e3", "a: b", "#x", "ok/path.md", "a-b"]) {
    const y = S.yamlScalar(v);
    if (/^[A-Za-z_/.][\w/.+-]*$/.test(v) && !/^(true|false|null|yes|no|on|off)$/i.test(v)) assert.equal(y, v);
    else assert.equal(JSON.parse(y), v);
  }
});

test("replyLines: the reply without marker, tool record and footer", () => {
  const mk = (spec: Partial<Parameters<typeof S.buildOutputBlock>[0]>) => {
    const blk = S.buildOutputBlock({ turn: 1, state: "done", startedAt: "t", body: "", ...spec });
    const lines = ["```cxcli", "q", "```", "", ...blk];
    return S.replyLines(lines, S.findOutputBlocks(lines)[0]);
  };
  const footer = "Done 12:34 · tokens";
  assert.deepEqual(mk({ body: "para one\n\nlast line", footer }), ["para one", "", "last line"]);
  assert.deepEqual(mk({ body: "para one\n\nlast line", footer, toolLines: ["- `exec` ls"], toolCount: 1 }), ["para one", "", "last line"]);
  // no footer (edited away): the last paragraph is kept
  assert.deepEqual(mk({ body: "para one\n\nlast line" }), ["para one", "", "last line"]);
  assert.deepEqual(mk({ body: "only" , footer }), ["only"]);
  assert.deepEqual(mk({ body: "", footer }), []);
  assert.deepEqual(mk({ body: "", footer, toolLines: ["- x"], toolCount: 1 }), []);
  assert.deepEqual(mk({ body: "> quoted reply\n\n```\ncode\n```", footer }), ["> quoted reply", "", "```", "code", "```"]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSkills, inputLinkRanges, parseInput, relinkInputContent } from "../../src/core/input";
import { oracle, rng } from "./_util";

const pick = (p: any) => (p.kind === "prompt" ? { kind: p.kind, shellLines: p.shellLines, text: p.text, links: p.links, fullEmbeds: p.fullEmbeds, warnings: p.warnings.length } : p);

test("prompts parse as in Claude Note CLI 0.5.1 (no slash or $ lines)", () => {
  const r = rng(31);
  const pool = ["hello", "", "  ", "!ls", "!", "! ", "![[img.png]]", "![alt](x.png)", ":full [[A]]", ":full nothing", ":cwd ../x", ":summary", ":fork 2", ":undo", ":nope", "\\!not shell", "\\:full x", "see [[Note#Head|alias]]", "`[[code]]`", "```", "~~~", "```js", "[[A#^blk]]", "> quote [[Q]]", "text :full [[x]]", "\\/x"];
  for (let i = 0; i < 6000; i++) {
    const content = Array.from({ length: r.int(6) }, () => r.pick(pool)).join(r.chance(0.1) ? "\r\n" : "\n");
    const a = pick(parseInput(content));
    const b = pick(oracle.parseInput(content));
    assert.deepEqual(a, b, JSON.stringify(content));
  }
});

test("colon commands must stand alone", () => {
  assert.deepEqual(parseInput(":cwd ~/x"), { kind: "command", command: { name: "cwd", arg: "~/x" } });
  assert.deepEqual(parseInput("\n  \n:undo\n"), { kind: "command", command: { name: "undo" } });
  assert.deepEqual(parseInput(":fork"), { kind: "command", command: { name: "fork", turn: null } });
  assert.deepEqual(parseInput(":fork 3"), { kind: "command", command: { name: "fork", turn: 3 } });
  for (const bad of [":fork 0", ":fork -1", ":fork 1.5", ":fork x", ":cwd", ":summary now", ":undo 2", ":undo\nmore"]) assert.equal(parseInput(bad).kind, "misplacedCommand", bad);
  assert.equal(parseInput("```\n:undo\n```").kind, "prompt");
  assert.equal(parseInput(":unknown").kind, "prompt");
});

test("slash commands", () => {
  assert.deepEqual(parseInput("/compact"), { kind: "slash", name: "compact", arg: "" });
  assert.deepEqual(parseInput("\n/model gpt-5.4 "), { kind: "slash", name: "model", arg: "gpt-5.4" });
  assert.deepEqual(parseInput("/effort\thigh"), { kind: "slash", name: "effort", arg: "high" });
  assert.deepEqual(parseInput("/review focus on tests\nand docs"), { kind: "slash", name: "review", arg: "focus on tests\nand docs" });
  assert.deepEqual(parseInput("/review\n\nbase main"), { kind: "slash", name: "review", arg: "base main" });
  assert.deepEqual(parseInput("/review"), { kind: "slash", name: "review", arg: "" });
  assert.deepEqual(parseInput("/compact now"), { kind: "misplacedSlash", name: "compact" });
  assert.deepEqual(parseInput("/model x\nmore"), { kind: "misplacedSlash", name: "model" });
  assert.deepEqual(parseInput("/clear"), { kind: "slash", name: "clear", arg: "" });
  assert.deepEqual(parseInput("/nosuch arg"), { kind: "unknownSlash", name: "nosuch" });
  assert.deepEqual(parseInput("/Compact"), { kind: "unknownSlash", name: "Compact" });
  // not commands
  assert.equal(parseInput("//comment").kind, "prompt");
  assert.equal(parseInput("/ space").kind, "prompt");
  assert.equal(parseInput(" /compact").kind, "prompt");
  assert.equal(parseInput("hi\n/compact").kind, "prompt");
  assert.equal(parseInput("```\n/compact\n```").kind, "prompt");
  const esc = parseInput("\\/compact");
  assert.equal(esc.kind === "prompt" && esc.text, "/compact");
  assert.equal(parseInput("/usr/bin/env is a path").kind, "unknownSlash"); // first word "usr/bin/env"? no: "/" then non-space
});

test("skills ($name)", () => {
  const p = parseInput("use $pdf and $doc-writer.\nalso ($x:y) but not a$b, `$code`,\n\\$escaped\n```\n$fenced\n```\n!echo $HOME");
  assert.equal(p.kind, "prompt");
  if (p.kind !== "prompt") return;
  assert.deepEqual(p.skills, ["pdf", "doc-writer", "x:y"]);
  assert.ok(p.text.includes("$escaped") && !p.text.includes("\\$"));
  assert.deepEqual(extractSkills("$a $a $9b $-c"), ["a", "9b"]);
});

test("links: ranges skip code and shell lines; relinking keeps headings and aliases", () => {
  const content = "see [[Old#H|al]] and ![[Old]]\n`[[Old]]`\n!cat [[Old]]\n```\n[[Old]]\n```";
  const ranges = inputLinkRanges(content);
  assert.equal(ranges.length, 2);
  assert.equal(content.slice(ranges[0].from, ranges[0].to), "[[Old#H|al]]");
  const out = relinkInputContent(content, (l) => (l.target === "Old" ? "New" : null));
  assert.equal(out, "see [[New#H|al]] and ![[New]]\n`[[Old]]`\n!cat [[Old]]\n```\n[[Old]]\n```");
  assert.equal(relinkInputContent(content, () => null), null);
  assert.equal(relinkInputContent("[[#OnlyHeading]]", () => "X"), null);
});

test("empty inputs", () => {
  for (const c of ["", "\n\n", "   ", "!", "! \n", "\r\n"]) assert.equal(parseInput(c).kind, "empty", JSON.stringify(c));
  assert.equal(parseInput("\\").kind, "prompt"); // a lone backslash escapes nothing
  assert.equal(parseInput(":full").kind, "empty");
});

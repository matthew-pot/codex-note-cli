import { test } from "node:test";
import assert from "node:assert/strict";
import { blockedByPath, extractBlock, extractHeadingSection, normFolder, parseList, stripFrontmatter } from "../../src/core/context";
import { defaultPathEnv } from "../../src/core/paths";
import { oracle, rng } from "./_util";

const LINUX = defaultPathEnv("linux");

function doc(r: ReturnType<typeof rng>) {
  const names = ["A", "B", "a", "C", " b ", "B  x"];
  let text = "";
  const headings: any[] = [];
  for (let i = r.int(12); i > 0; i--) {
    if (r.chance(0.6)) {
      const level = 1 + r.int(4);
      const heading = r.pick(names);
      headings.push({ heading, level, position: { start: { offset: text.length } } });
      text += "#".repeat(level) + " " + heading + "\n";
    }
    text += r.pick(["body\n", "\n", "more text  \n", ""]);
  }
  return { text, headings };
}

test("extractHeadingSection equals Claude Note CLI 0.5.1 (O(H²)) on random outlines", () => {
  const paths = ["A", "B", "A#B", "A#C#B", "a#b", "#A", "A##B", "", "#", "C#A", "B x", "A#B#C", "Z", "A#A"];
  for (let seed = 1; seed <= 5000; seed++) {
    const r = rng(seed);
    const { text, headings } = doc(r);
    for (const p of paths) assert.equal(extractHeadingSection(text, headings, p), oracle.extractHeadingSection(text, headings, p), `seed ${seed} path ${p}\n${text}`);
  }
  assert.equal(extractHeadingSection("x", null, "A"), null);
  assert.equal(extractHeadingSection("x", [], "A"), null);
});

test("extractHeadingSection is linear on deep repeated outlines", () => {
  // 0.5.1 walked back over every earlier heading for every candidate; with 40k repeats that is ~10⁹ steps
  const headings: any[] = [];
  let text = "";
  for (let i = 0; i < 40000; i++) {
    headings.push({ heading: "X", level: 2, position: { start: { offset: text.length } } });
    text += "## X\n";
  }
  const t0 = process.hrtime.bigint();
  assert.equal(extractHeadingSection(text, headings, "Y#X"), null);
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500);
});

test("extractBlock, stripFrontmatter, lists, folders", () => {
  const text = "para one ^abc\n\nother ^Def\n";
  const blocks = { abc: { position: { start: { offset: 0 }, end: { offset: 13 } } }, def: { position: { start: { offset: 15 }, end: { offset: 26 } } } };
  assert.equal(extractBlock(text, blocks, "abc"), "para one");
  assert.equal(extractBlock(text, blocks, "Def"), "other");
  assert.equal(extractBlock(text, blocks, "nope"), null);
  assert.equal(extractBlock(text, null, "abc"), null);
  assert.equal(stripFrontmatter("---\na: 1\n---\nbody"), "body");
  assert.equal(stripFrontmatter("---\r\na: 1\r\n---\r\nbody"), "body");
  assert.equal(stripFrontmatter("--- \na\n---"), "");
  assert.equal(stripFrontmatter("no fm\n---\nx\n---"), "no fm\n---\nx\n---");
  assert.equal(stripFrontmatter("---\nx\n---\n\nbody", { frontmatterPosition: { end: { offset: 9 } } }), "\nbody");
  assert.deepEqual(parseList(" a \r\n\n b\n"), ["a", "b"]);
  assert.equal(normFolder(" /a\\b/ "), "a/b");
});

test("blockedByPath: folder boundaries and patterns", () => {
  const cfg = { folders: ["Private", "/Deep/x/", "", "  "], tags: [], patterns: ["*.secret", "/top.md"] };
  assert.ok(blockedByPath("Private/n.md", cfg, LINUX));
  assert.ok(blockedByPath("Private", cfg, LINUX));
  assert.equal(blockedByPath("PrivateNotes/n.md", cfg, LINUX), null);
  assert.ok(blockedByPath("Deep/x/y.md", cfg, LINUX));
  assert.ok(blockedByPath("/Deep/./x/y.md", cfg, LINUX));
  assert.ok(blockedByPath("a/b.secret", cfg, LINUX));
  assert.ok(blockedByPath("top.md", cfg, LINUX));
  assert.equal(blockedByPath("sub/top.md", cfg, LINUX), null);
  assert.equal(blockedByPath("ok.md", { folders: [], tags: [], patterns: [] }, LINUX), null);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { commandAllowed, commandKind, commandRules, editRules, editsAllowed, hasUnsafeShellSyntax, splitShell, splitShellRaw } from "../../src/core/allowRules";
import { defaultPathEnv } from "../../src/core/paths";
import { unwrapShell } from "../../src/run/backend";
import { oracle, rng } from "./_util";

const LINUX = defaultPathEnv("linux");
const MAC = defaultPathEnv("darwin");

const WORDS = ["git", "status", "log", "ls", "-la", "npm", "test", "rm", "-rf", "x", "cat", "a.txt", "echo", "'hi there'", '"q"', "FOO=1", "make", "build", "go", "run"];
const OPS = [" ", " ", " ", " && ", " || ", " ; ", " | ", " > /dev/null", " 2>&1", " > out.txt", " $(x)", " `x`", " # c", " <<EOF", " &", "\n", " <(x)", " '", " \;"];

function randomCommand(r: ReturnType<typeof rng>): string {
  let s = r.pick(WORDS);
  for (let i = r.int(6); i > 0; i--) s += r.pick(OPS).replace(/^ (?=[^ ])/, " ") + r.pick(WORDS);
  return s;
}

test("shell splitting and unsafe syntax agree with Claude Note CLI 0.5.1", () => {
  const r = rng(17);
  for (let i = 0; i < 6000; i++) {
    const c = randomCommand(r);
    assert.deepEqual(splitShellRaw(c), oracle.splitShellRaw(c), c);
    assert.equal(hasUnsafeShellSyntax(c), oracle.hasUnsafeShellSyntax(c), c);
  }
});

test("commandAllowed agrees with allowedByRules of 0.5.1 for remembered kinds", () => {
  const r = rng(23);
  for (let i = 0; i < 6000; i++) {
    const remembered = randomCommand(r);
    const rules = commandRules(remembered);
    assert.deepEqual(rules, oracle.makeAlwaysRules("Bash", { command: remembered }, "/w", LINUX), remembered);
    const c = randomCommand(r);
    if (/\s{2,}|\t/.test(c)) continue; // 0.5.1 compared raw text; word splitting here is what the shell does
    const want = oracle.allowedByRules(rules, "Bash", { command: c }, "/w", "/home/u", LINUX);
    assert.equal(commandAllowed(rules, c, LINUX), want, `${JSON.stringify(rules)} ⊢ ${c}`);
  }
});

test("commandAllowed boundaries", () => {
  const rules = ["Bash(git status:*)", "Bash(ls:*)"];
  assert.ok(commandAllowed(rules, "git status", LINUX));
  assert.ok(commandAllowed(rules, "git status -s && ls -la", LINUX));
  assert.ok(commandAllowed(rules, "git  status", LINUX));
  assert.ok(!commandAllowed(rules, "git statusx", LINUX));
  assert.ok(!commandAllowed(rules, "git push", LINUX));
  assert.ok(!commandAllowed(rules, "lsof", LINUX));
  assert.ok(!commandAllowed(rules, "ls $(rm -rf /)", LINUX));
  assert.ok(!commandAllowed(rules, "ls > out", LINUX));
  assert.ok(commandAllowed(rules, "ls > /dev/null 2>&1", LINUX));
  assert.ok(!commandAllowed(rules, "FOO=1 ls", LINUX));
  assert.ok(!commandAllowed(rules, "ls 'unclosed", LINUX));
  assert.ok(!commandAllowed(rules, "", LINUX));
  assert.ok(!commandAllowed(rules, "   ", LINUX));
  assert.ok(!commandAllowed([], "ls", LINUX));
  assert.ok(!commandAllowed(["Garbage", "Bash(ls)"], "ls", LINUX)); // only the ":*" form is a rule
  assert.ok(commandAllowed(["Bash"], "anything $(at all)", LINUX)); // a bare Bash rule allows all (only if a user wrote one)
  assert.deepEqual(commandRules("git status && npm test | cat"), ["Bash(git status:*)", "Bash(npm test:*)", "Bash(cat:*)"]);
  assert.deepEqual(commandRules("$(x)"), []);
  assert.equal(commandKind("git -C x status"), "git");
  assert.deepEqual(splitShell("a ; b"), ["a", "b"]);
});

test("editsAllowed: every path needs its own rule; case follows the file system", () => {
  const rules = editRules(["/v/a.md", "/v/./b.md", "/v/a.md"], LINUX);
  assert.deepEqual(rules, ["Edit(/v/a.md)", "Edit(/v/b.md)"]);
  assert.ok(editsAllowed(rules, ["/v/a.md", "/v//b.md"], LINUX));
  assert.ok(!editsAllowed(rules, ["/v/a.md", "/v/c.md"], LINUX));
  assert.ok(!editsAllowed(rules, [], LINUX));
  assert.ok(!editsAllowed(rules, ["/V/A.md"], LINUX));
  assert.ok(editsAllowed(editRules(["/v/a.md"], MAC), ["/V/A.md"], MAC));
});

test("unwrapShell: only exact single-word shell wrappers are unwrapped", () => {
  const cases: Array<[string, string]> = [
    ["/bin/bash -lc 'git status'", "git status"],
    ["bash -lc 'echo '\\''hi'\\'''", "echo 'hi'"],
    ["zsh -c \"ls \\\"a b\\\"\"", 'ls "a b"'],
    ["sh -c ls", "ls"],
    ["bash -lc 'a' ; rm x", "bash -lc 'a' ; rm x"],
    ['bash -lc "a" ; rm "b"', 'bash -lc "a" ; rm "b"'],
    ["bash -lc 'unterminated", "bash -lc 'unterminated"],
    ["bash -lc 'a'x'", "bash -lc 'a'x'"],
    ["fish -c 'ls'", "fish -c 'ls'"],
    ["git status", "git status"],
    ["bash script.sh", "bash script.sh"],
  ];
  for (const [i, o] of cases) assert.equal(unwrapShell(i), o, i);
});

test("parseShellTimeout: Codex's time-limit error is recognised and the printed text recovered", async () => {
  const { parseShellTimeout } = await import("../../src/run/backend");
  const real =
    'execution error: Sandbox(Timeout { output: ExecToolCallOutput { exit_code: 124, stdout: StreamOutput { text: "before\\n", truncated_after_lines: None }, stderr: StreamOutput { text: "", truncated_after_lines: None }, aggregated_output: StreamOutput { text: "before\\n", truncated_after_lines: None }, duration: 1.503435737s, timed_out: true } })';
  assert.deepEqual(parseShellTimeout("failed", real), { output: "before\n" });
  // Rust debug escapes: quotes, backslashes, \u{…}, \'
  const tricky = real.replace(/aggregated_output: StreamOutput \{ text: "before\\n"/, 'aggregated_output: StreamOutput { text: "say \\"hi\\" \\\\ \\u{1f600} it\\\'s } })"');
  assert.deepEqual(parseShellTimeout("failed", tricky), { output: 'say "hi" \\ \u{1f600} it\'s } })' });
  const literal = real.replace(/aggregated_output: StreamOutput \{ text: "before\\n"/, 'aggregated_output: StreamOutput { text: "a\\\\u{41}b"');
  assert.deepEqual(parseShellTimeout("failed", literal), { output: "a\\u{41}b" });
  // not a time limit
  assert.equal(parseShellTimeout("failed", "plain failure output"), null);
  assert.equal(parseShellTimeout("completed", real), null);
  assert.equal(parseShellTimeout("failed", "the tool said: execution error: Sandbox(Timeout"), null);
  // a form this build does not know: reported as a time limit, text shown as it came
  assert.deepEqual(parseShellTimeout("failed", "execution error: Sandbox(Timeout { something new })"), { output: "execution error: Sandbox(Timeout { something new })" });
});

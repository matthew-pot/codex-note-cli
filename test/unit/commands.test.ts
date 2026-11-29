import { test } from "node:test";
import assert from "node:assert/strict";
import { DASH_FLAGS, dashArgv, dashCompletion, SLASH, cliCompletion, cliKey, cliPath, commandKeys, planCli, resolveSlash, slashFlagCompletion, slashNames, splitArgs, splitSlashFlags, toToml } from "../../src/core/commands";
import { CLI_FLAGS, CLI_TABLE } from "../../src/core/cliTable";
import { CATALOGS } from "../../src/i18n/catalogs";
import { LANGS } from "../../src/i18n";
import { parseInput } from "../../src/core/input";
import { completionQuery, fileSuggestions, filterSuggestions, lineSuggestions, slashAndCli, slashSuggestions } from "../../src/ui/suggest";

/** The "/" commands of OpenAI's "Developer commands" reference (CLI list, aliases, IDE list), read 2026-11-30. */
const REFERENCE_SLASH =
  "permissions ide config keymap vim setup-default-sandbox agents subagents apps plugins hooks clear rename archive delete compact copy diff exit experimental approve memories skills import feedback init logout mcp mention model presets fast daybreak voice plan goal ps stop fork app side raw resume new quit review status usage debug-config statusline title theme pets tui export recap cd pwd worktree daemon warnings clean pet cwd btw cloud cloud-environment ide-context local project reasoning".split(" ");
/** Its CLI commands. */
const REFERENCE_CLI =
  "|agents|app|app-server|apply|archive|cloud|cloud exec|cloud list|completion|debug app-server send-message-v2|debug models|debug prompt-input|delete|doctor|exec|exec resume|exec fork|execpolicy|execpolicy check|features|features enable|features disable|features list|fork|login|login status|logout|mcp|mcp add|mcp get|mcp list|mcp login|mcp logout|mcp remove|plugin|plugin add|plugin list|plugin remove|plugin marketplace|plugin marketplace add|plugin marketplace list|plugin marketplace remove|plugin marketplace upgrade|queue|remote-control|resume|review|sandbox|sandbox uninstall|unarchive|update".split("|");
/** Its flags (global, exec, and the per-command ones it names). */
const REFERENCE_FLAGS =
  "add-dir approve-for-me not-so-yolo ask-for-approval cd config dangerously-bypass-approvals-and-sandbox yolo dangerously-bypass-hook-trust disable enable image local-provider model no-alt-screen no-daemon oss profile remote remote-auth-token-env sandbox search strict-config worktree base commit title trust uncommitted force attempts env cursor json limit all ascii network-only no-color summary color cyber-access-program ephemeral ignore-rules ignore-user-config experimental-json output-last-message output-schema skip-git-repo-check thread-source last include-non-interactive pretty rules device-auth with-access-token with-api-key bearer-token-env-var oauth-client-id oauth-resource url scopes no-browser oauth-client-registration marketplace available ref sparse allow-unix-socket include-managed-config log-denials permission-profile".split(" ");

/** The table's commands: the reference's, plus the two groups it only names as part of a longer command ("debug", "debug app-server"). */
const TABLE_CLI = Object.keys(CLI_TABLE);

test("every '/' command of the reference is accepted and offered", () => {
  const offered = new Set(slashSuggestions().map((s) => s.name));
  for (const name of REFERENCE_SLASH) {
    assert.ok(resolveSlash(name), `/${name} is not known`);
    assert.ok(offered.has(name), `/${name} is not in the completion list`);
    const p = parseInput(`/${name}`);
    assert.ok(p.kind === "slash" || p.kind === "misplacedSlash", `/${name} → ${p.kind}`);
  }
  assert.equal(resolveSlash("quit"), "exit");
  assert.equal(resolveSlash("btw"), "side");
  assert.equal(resolveSlash("nosuch"), null);
  assert.equal(resolveSlash("constructor"), null);
  assert.equal(resolveSlash("__proto__"), null);
  // aliases come right after their command and share its description
  const names = slashNames().map((x) => x.name);
  assert.equal(names[names.indexOf("exit") + 1], "quit");
  assert.equal(slashSuggestions().find((s) => s.name === "btw")!.description, slashSuggestions().find((s) => s.name === "side")!.description);
});

test("every CLI command and flag of the reference is in the table", () => {
  for (const p of REFERENCE_CLI) assert.ok(CLI_TABLE[p], `codex ${p}`);
  for (const f of REFERENCE_FLAGS) assert.ok(CLI_FLAGS[f], `--${f}`);
  // each sub-command listed by a node exists; each flag listed by a node is described
  for (const [p, n] of Object.entries(CLI_TABLE)) {
    for (const s of n.subs) assert.ok(CLI_TABLE[p ? `${p} ${s}` : s], `${p} ${s}`);
    for (const f of n.flags) assert.ok(CLI_FLAGS[f], `${p}: --${f}`);
  }
});

test("every command, flag and '/' command has a description in every language", () => {
  const keys = commandKeys();
  assert.ok(keys.length > 200);
  for (const l of LANGS) {
    const cat = CATALOGS[l] as Record<string, string>;
    for (const k of keys) assert.ok(typeof cat[k] === "string" && cat[k].trim().length > 0, `${l}.${k}`);
  }
  assert.equal(cliKey(""), "cli_root");
  assert.equal(cliKey("plugin marketplace add"), "cli_plugin_marketplace_add");
});

test("descriptions are translated, not copies of the English text", () => {
  const en = CATALOGS.en as Record<string, string>;
  const keys = commandKeys();
  for (const l of LANGS) {
    if (l === "en") continue;
    const cat = CATALOGS[l] as Record<string, string>;
    const same = keys.filter((k) => cat[k] === en[k]);
    assert.ok(same.length <= 3, `${l}: ${same.length} descriptions equal the English ones, e.g. ${same.slice(0, 5).join(", ")}`);
  }
});

test("argument modes of '/' commands", () => {
  assert.deepEqual(parseInput("/plan do this\nand that"), { kind: "slash", name: "plan", arg: "do this\nand that" });
  assert.deepEqual(parseInput("/btw quick question"), { kind: "slash", name: "side", arg: "quick question" });
  assert.deepEqual(parseInput("/quit"), { kind: "slash", name: "exit", arg: "" });
  assert.deepEqual(parseInput("/quit now"), { kind: "misplacedSlash", name: "exit" });
  assert.deepEqual(parseInput("/usage weekly"), { kind: "slash", name: "usage", arg: "weekly" });
  assert.deepEqual(parseInput("/usage weekly\nmore"), { kind: "misplacedSlash", name: "usage" });
  assert.deepEqual(parseInput("/codex exec --json\n  \"two lines\""), { kind: "slash", name: "codex", arg: 'exec --json\n"two lines"' });
  assert.deepEqual(parseInput("/model gpt-x --reasoning=high"), { kind: "slash", name: "model", arg: "gpt-x --reasoning=high" });
  for (const [name, spec] of Object.entries(SLASH)) if (spec.flags) assert.ok(spec.args !== "none", name);
});

test("splitArgs: words, quotes, escapes, open quotes", () => {
  assert.deepEqual(splitArgs(`exec --json "two words" 'it''s' a\\ b ""`), ["exec", "--json", "two words", "its", "a b", ""]);
  assert.deepEqual(splitArgs(`-c 'model="o3"' "a \\"q\\" $x \\n"`), ["-c", 'model="o3"', 'a "q" $x \\n']);
  assert.deepEqual(splitArgs("   "), []);
  assert.deepEqual(splitArgs(""), []);
  assert.equal(splitArgs(`exec "open`), null);
  assert.equal(splitArgs(`exec 'open`), null);
  assert.deepEqual(splitArgs("a\tb\nc"), ["a", "b", "c"]);
  assert.deepEqual(splitSlashFlags("gpt-x --reasoning=high --clear extra"), { flags: { reasoning: "high", clear: "" }, rest: "gpt-x extra" });
});

test("cliPath: the deepest known command, flags and their values skipped, aliases resolved", () => {
  const cases: Array<[string, string]> = [
    ["", ""],
    ["exec", "exec"],
    ["e resume --last", "exec resume"],
    ["-m gpt exec resume", "exec resume"],
    ["--model=gpt exec", "exec"],
    ["exec -m exec", "exec"], // "exec" after -m is a value
    ["plugin marketplace add src", "plugin marketplace add"],
    ["mcp add name -- exec resume", "mcp add"],
    ["exec fix the resume bug", "exec"], // prompt words are not sub-commands…
    ["exec resume the work", "exec resume"], // …unless they are the next word
    ["nosuch exec", ""],
    ["cloud-tasks list", "cloud list"],
    ["--yolo exec", "exec"],
  ];
  for (const [line, want] of cases) assert.equal(cliPath(splitArgs(line)!), want, line);
});

test("planCli: terminal-only, agent, sandbox choices, standard input", () => {
  const p = (line: string) => planCli(splitArgs(line)!);
  for (const c of ["", "resume", "resume --last", "fork", "agents", "cloud", "-m gpt"]) assert.equal(p(c).needsTerminal, true, c);
  for (const c of ["exec hi", "cloud list", "mcp list", "--help", "resume --help", "doctor", "--version"]) assert.equal(p(c).needsTerminal, false, c);
  for (const c of ["exec hi", "e hi", "review", "exec resume --last", "exec fork id"]) assert.deepEqual([p(c).runsAgent, p(c).ownSandbox], [true, false], c);
  for (const c of ["mcp list", "doctor", "apply", "exec --help"]) assert.equal(p(c).runsAgent, false, c);
  for (const c of ["exec -s read-only hi", "exec --sandbox=workspace-write hi", "exec -sread-only hi", "exec --yolo hi", "exec --approve-for-me hi", "exec -p work hi", "exec --oss hi", "exec -c sandbox_mode=\"read-only\" hi", "exec --config=default_permissions=x hi", "exec -c permissions.x={} hi"]) {
    assert.equal(p(c).ownSandbox, true, c);
  }
  assert.equal(p("exec -c model=\"x\" hi").ownSandbox, false);
  for (const c of ["exec --yolo hi", "exec --dangerously-bypass-approvals-and-sandbox hi", "exec -s danger-full-access hi", "exec --sandbox=danger-full-access hi"]) assert.equal(p(c).unsandboxed, true, c);
  assert.equal(p("exec -s read-only hi").unsandboxed, false);
  for (const c of ["exec -", "login --with-api-key", "login --with-access-token"]) assert.equal(p(c).readsStdin, true, c);
  assert.equal(p("exec hi").readsStdin, false);
});

test("toToml writes values Codex's -c accepts", () => {
  assert.equal(toToml("a\"b\\c\n"), '"a\\"b\\\\c\\n"');
  assert.equal(toToml({ extends: ":read-only", filesystem: { "/v/Notes [old]": "deny", "/v": { "**/*.env": "deny" } }, network: { enabled: true } }), '{ "extends" = ":read-only", "filesystem" = { "/v/Notes [old]" = "deny", "/v" = { "**/*.env" = "deny" } }, "network" = { "enabled" = true } }');
  assert.equal(toToml(["a", 1, false]), '["a", 1, false]');
  assert.throws(() => toToml(null));
});

test("'--' completion: flags of the command being typed, with descriptions", () => {
  const f = (before: string) => lineSuggestions(before);
  const exec = f("/codex exec --")!;
  assert.equal(exec.kind, "flag");
  assert.equal(exec.query, "");
  const names = exec.items.map((i) => i.name);
  for (const n of ["json", "sandbox", "model", "output-last-message", "skip-git-repo-check", "yolo", "ephemeral"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("device-auth")); // a flag of "login", not of "exec"
  for (const i of exec.items) assert.ok(i.description.length > 0 && !i.description.startsWith("flag_"), i.name);
  assert.equal(exec.items.find((i) => i.name === "model")!.hint, "<MODEL> (-m)");
  assert.equal(exec.items.find((i) => i.name === "yolo")!.description, exec.items.find((i) => i.name === "dangerously-bypass-approvals-and-sandbox")!.description);
  // query, position, other commands, "!codex"
  const q = f("/codex mcp add name --bear")!;
  assert.deepEqual([q.query, q.start, filterSuggestions(q.items, q.query)[0].name], ["bear", "/codex mcp add name --".length, "bearer-token-env-var"]);
  assert.ok(f("!codex login --")!.items.some((i) => i.name === "device-auth"));
  assert.ok(f("! codex exec --js")!.items.some((i) => i.name === "json"));
  assert.ok(f("/codex --")!.items.some((i) => i.name === "search")); // global flags before a command
  assert.ok(f("/codex exec -m gpt --")!.items.some((i) => i.name === "json"));
  // not a flag position
  assert.equal(f("/codex exec --model=gp"), null);
  assert.equal(f('/codex exec "a --'), null);
  assert.equal(f("!echo --"), null);
  assert.equal(f("hello --"), null);
  assert.equal(f("/codexx --"), null);
  // flags of "/" commands
  const m = f("/model gpt-x --")!;
  assert.deepEqual(m.items.map((i) => [i.name, i.after]), [["reasoning", "="], ["speed", "="]]);
  assert.deepEqual(f("/permissions --app")!.items.map((i) => i.name), ["approval-policy", "reviewer"]);
  assert.deepEqual(f("/statusline --")!.items.map((i) => [i.name, i.after]), [["clear", " "]]);
  assert.equal(f("/status --"), null);
  assert.equal(slashFlagCompletion("/nosuch --"), null);
});

test("every Codex CLI command is offered after 'codex', with a one-sentence description", () => {
  const all = (before: string) => {
    const ls = lineSuggestions(before)!;
    assert.equal(ls.kind, "cmd", before);
    return ls;
  };
  // "/codex " and "!codex ": every command of the reference below the bare "codex"
  for (const before of ["/codex ", "!codex ", "! codex "]) {
    const top = all(before);
    assert.deepEqual(top.items.map((i) => i.name).sort(), TABLE_CLI.filter((p) => p !== "").sort());
    for (const p of REFERENCE_CLI) if (p !== "") assert.ok(top.items.some((i) => i.name === p), p);
    assert.equal(top.start, before.length);
    for (const i of top.items) {
      assert.ok(i.description.length > 0 && !i.description.startsWith("cli_"), i.name);
      assert.equal(i.insert, `${i.name} `);
    }
  }
  // the words typed so far narrow the list, across levels
  const narrowed = (before: string) => {
    const ls = all(before);
    return filterSuggestions(ls.items, ls.query).map((i) => i.name);
  };
  assert.deepEqual(narrowed("/codex mcp "), ["mcp add", "mcp get", "mcp list", "mcp login", "mcp logout", "mcp remove"]);
  assert.deepEqual(narrowed("/codex mcp"), ["mcp", "mcp add", "mcp get", "mcp list", "mcp login", "mcp logout", "mcp remove"]);
  assert.deepEqual(narrowed("!codex plugin mar"), ["plugin marketplace", "plugin marketplace add", "plugin marketplace list", "plugin marketplace remove", "plugin marketplace upgrade"]);
  assert.deepEqual(narrowed("/codex exec re"), ["exec resume"]);
  // "codex" typed without "/" at the start of the block: the choice becomes a "/codex" line
  const bare = all("codex");
  assert.equal(bare.start, 0);
  assert.deepEqual(bare.items.map((i) => i.name).sort(), [...TABLE_CLI].sort());
  assert.equal(bare.items.find((i) => i.name === "")!.insert, "/codex ");
  assert.equal(bare.items.find((i) => i.name === "exec resume")!.insert, "/codex exec resume ");
  assert.deepEqual(narrowed("codex feat"), ["features", "features enable", "features disable", "features list"]);
  assert.equal(lineSuggestions("codex is a tool"), null); // ordinary text that happens to start with the word
  assert.equal(lineSuggestions("codexes"), null);
  assert.equal(lineSuggestions("codex exec", false), null); // only at the start of the block
  // once a flag has been typed, the next command word is completed on its own
  const sub = lineSuggestions("/codex -m gpt ex")!;
  assert.equal(sub.kind, "sub");
  assert.equal(sub.query, "ex");
  assert.equal(lineSuggestions("/codex -m "), null); // a value is expected
  assert.equal(lineSuggestions("/codex exec some prompt "), null); // a prompt has begun
  assert.equal(lineSuggestions("/codex doctor "), null);
  assert.equal(lineSuggestions("/codex"), null); // still the "/" command name
  assert.equal(cliCompletion("codex exec --"), null);
  // one sentence each, in every language
  for (const l of LANGS) {
    const cat = CATALOGS[l] as Record<string, string>;
    for (const p of TABLE_CLI) {
      const d = cat[cliKey(p)];
      assert.ok(d && d.length <= 120, `${l} ${p}: ${d}`);
      assert.ok(!/[.。!?]\s+\S/.test(d.replace(/\(.*?\)|（.*?）/g, "")), `${l} ${p} is more than one sentence: ${d}`);
    }
  }
});

test("'/codex' typed in full lists the '/' command and then every Codex CLI command", () => {
  assert.deepEqual(slashAndCli("code").map((s) => s.name), ["codex"]);
  const list = slashAndCli("codex");
  assert.equal(list[0].kind, "slash");
  assert.deepEqual(list.slice(1).map((s) => s.name).sort(), TABLE_CLI.filter((p) => p !== "").sort());
  assert.ok(list.slice(1).every((s) => s.kind === "cmd" && s.insert === `codex ${s.name} `));
});

test("'@' offers files of the working folder; the '@' is replaced by the path", () => {
  const files = ["README.md", "src/main.ts", "src/core/keys.ts", "docs/my notes.md", "test/main.test.ts"];
  assert.deepEqual(fileSuggestions(files, "").map((s) => s.name), files);
  assert.deepEqual(fileSuggestions(files, "main").map((s) => s.name), ["src/main.ts", "test/main.test.ts"]);
  assert.deepEqual(fileSuggestions(files, "core").map((s) => s.name), ["src/core/keys.ts"]);
  assert.equal(fileSuggestions(files, "my")[0].insert, '"docs/my notes.md" ');
  assert.equal(fileSuggestions(files, "READ")[0].insert, "README.md ");
  assert.equal(fileSuggestions(Array.from({ length: 80 }, (_, i) => `f${i}.md`), "f").length, 50);
  const doc = (line: string) => ["```cxcli", line, "```"];
  assert.deepEqual(completionQuery(doc("look at @src/ma"), 1, 15), { kind: "file", query: "src/ma", start: 8 });
  assert.deepEqual(completionQuery(doc("@"), 1, 1), { kind: "file", query: "", start: 0 });
  assert.equal(completionQuery(doc("mail me@example"), 1, 15), null); // not at the start of a word
  assert.equal(completionQuery(doc("`code @x"), 1, 8), null); // inside inline code
  assert.equal(completionQuery(["@x"], 0, 2), null); // outside an input block
});

test("completionQuery routes '/', '--', commands and sub-commands inside the executable block only", () => {
  const doc = (line: string, extra: string[] = []) => ["```cxcli", ...extra, line, "```"];
  let lines = doc("/co");
  assert.deepEqual(completionQuery(lines, 1, 3), { kind: "slash", query: "co", start: 1 });
  lines = doc("/codex exec --js");
  assert.equal(completionQuery(lines, 1, lines[1].length)!.kind, "flag");
  lines = doc("!codex mcp ", ["some text"]);
  assert.equal(completionQuery(lines, 2, lines[2].length)!.kind, "cmd"); // "!" lines can be anywhere in the block
  lines = doc("!codex -m x mcp ", ["some text"]);
  assert.equal(completionQuery(lines, 2, lines[2].length)!.kind, "sub");
  lines = doc("/codex exec --js", ["some text"]);
  assert.equal(completionQuery(lines, 2, lines[2].length), null); // a "/" command must be the first line
  lines = doc("codex ex");
  assert.equal(completionQuery(lines, 1, 8)!.kind, "cmd");
  lines = doc("codex ex", ["some text"]);
  assert.equal(completionQuery(lines, 2, 8), null); // "codex" without "/" only at the start of the block
  assert.equal(completionQuery(["/codex exec --"], 0, 14), null); // outside an input block
});

test("an input that starts with '--': every global flag is offered, with a description in every language", () => {
  const top = lineSuggestions("--")!;
  assert.equal(top.kind, "flag");
  assert.equal(top.start, 2);
  assert.deepEqual(top.items.map((i) => i.name), [...DASH_FLAGS]);
  // the reference's global flags, and those of exec
  for (const f of "add-dir ask-for-approval cd config dangerously-bypass-approvals-and-sandbox disable enable image model no-alt-screen oss profile remote sandbox search strict-config yolo json ephemeral output-schema skip-git-repo-check".split(" ")) assert.ok(top.items.some((i) => i.name === f), f);
  for (const l of LANGS) {
    const cat = CATALOGS[l] as Record<string, string>;
    for (const f of DASH_FLAGS) assert.ok(cat[`flag_${CLI_FLAGS[f].aliasOf ?? f}`]?.length > 0, `${l} ${f}`);
  }
  assert.deepEqual(filterSuggestions(top.items, "mo").map((i) => i.name)[0], "model");
  assert.equal(lineSuggestions("--model gpt-5.5 --se")!.query, "se");
  assert.equal(lineSuggestions("--search --")!.start, 11);
  assert.equal(lineSuggestions("--model --"), null); // the value of --model is being typed
  assert.equal(lineSuggestions("--model gpt-5.5 explain --"), null); // the prompt has begun
  assert.equal(lineSuggestions("--model=x"), null);
  assert.equal(lineSuggestions("--", false), null); // only at the start of the block
  assert.equal(dashCompletion("text --"), null);
  const doc = (line: string, extra: string[] = []) => ["```cxcli", ...extra, line, "```"];
  assert.equal(completionQuery(doc("--"), 1, 2)!.kind, "flag");
  assert.equal(completionQuery(doc("--", ["earlier line"]), 2, 2), null);
  assert.equal(completionQuery(["--"], 0, 2), null);
});

test("an input that starts with a known '--flag' is a Codex command line; anything else stays text", () => {
  assert.deepEqual(dashArgv("--model gpt-5.5 Explain this folder")!.argv, ["exec", "--model", "gpt-5.5", "--", "Explain this folder"]);
  // flags only the top-level command takes go before "exec"
  assert.deepEqual(dashArgv("--search --model=gpt-5.5 --json what changed?")!.argv, ["--search", "exec", "--model=gpt-5.5", "--json", "--", "what changed?"]);
  assert.deepEqual(dashArgv("--ask-for-approval never --sandbox read-only look")!.argv, ["--ask-for-approval", "never", "exec", "--sandbox", "read-only", "--", "look"]);
  // quoted values; the prompt keeps its lines and is one argument, even when it looks like a flag
  assert.deepEqual(dashArgv('--cd "my folder" --config \'a.b="c d"\' first line\nsecond --line\n\nlast')!.argv, ["exec", "--cd", "my folder", "--config", 'a.b="c d"', "--", "first line\nsecond --line\n\nlast"]);
  assert.deepEqual(dashArgv("--model x\n--not-a-flag here")!.argv, ["exec", "--model", "x", "--", "--not-a-flag here"]);
  // a later unknown flag is passed on, for Codex to refuse
  assert.deepEqual(dashArgv("--model x --bogus do it")!.argv, ["exec", "--model", "x", "--bogus", "--", "do it"]);
  // no prompt
  assert.deepEqual(dashArgv("--model x"), { argv: ["exec", "--model", "x"], flags: ["--model", "x"], prompt: "", info: false });
  assert.deepEqual(dashArgv("--version"), { argv: ["--version"], flags: ["--version"], prompt: "", info: true });
  assert.deepEqual(dashArgv("--help"), { argv: ["--help"], flags: ["--help"], prompt: "", info: true });
  // the flags and the prompt as the interactive screen gets them (spec 13.4): every flag, in the order typed
  assert.deepEqual(dashArgv("--search --model=gpt-5.5 --json what changed?")!.flags, ["--search", "--model=gpt-5.5", "--json"]);
  // not commands
  for (const text of ["--- a rule", "-- note to self", "--unknown-flag x", "--Model x", "-m x", "text --model x", "--", "--modelx"]) assert.equal(dashArgv(text), null, text);
  // the parser: a "/codex" command with ready arguments; "\--" sends the text as it is
  const p = parseInput("--model gpt-5.5 hello\nworld") as any;
  assert.deepEqual([p.kind, p.name, p.dash.flags, p.dash.prompt, p.dash.info], ["slash", "codex", ["--model", "gpt-5.5"], "hello\nworld", false]);
  assert.equal((parseInput("--model gpt-5.5") as any).dash.prompt, "");
  assert.equal((parseInput("--version") as any).dash.info, true);
  assert.equal(parseInput("--- not a command").kind, "prompt");
  const esc = parseInput("\\--model is a flag of codex") as any;
  assert.equal(esc.kind, "prompt");
  assert.equal(parseInput("first\n--model x").kind, "prompt"); // only at the start
  // what such a run is: an agent run, under the note's protections unless a sandbox is chosen
  const plan = planCli(dashArgv("--search --model x go")!.argv);
  assert.deepEqual([plan.path, plan.runsAgent, plan.needsTerminal, plan.ownSandbox], ["exec", true, false, false]);
  assert.equal(planCli(dashArgv("--sandbox danger-full-access go")!.argv).unsandboxed, true);
  assert.equal(planCli(dashArgv("--yolo go")!.argv).ownSandbox, true);
  assert.equal(planCli(dashArgv("--version")!.argv).needsTerminal, false);
});

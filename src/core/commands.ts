/**
 * Every "/" command of Codex (OpenAI's "Developer commands" reference: the CLI list and the IDE
 * list) and the Codex CLI's own commands and flags, as data. The input parser, the completion and
 * the controller all read from here, so a command cannot be accepted by one and unknown to another.
 *
 * What a command does in a note:
 *   turn   – runs as a Codex turn on this note's thread
 *   info   – asks the app-server something (or changes a setting of the session); no model turn
 *   local  – done by the plugin itself, Codex is not started
 *   screen – belongs to Codex's terminal or IDE screen; in a note it only explains itself
 */
import { CLI_ALIASES, CLI_FLAGS, CLI_TABLE, CliNode } from "./cliTable";

export type SlashKind = "turn" | "info" | "local" | "screen";
/** none: no argument; line: one line; text: everything after the name, later lines included. */
export type ArgMode = "none" | "line" | "text";

export interface SlashSpec {
  kind: SlashKind;
  args: ArgMode;
  /** Shown after the name in the completion list. Not translated: these are literal forms. */
  hint?: string;
  /** "--name" flags the command takes (described by flag keys `sflag_<command>_<name>`). */
  flags?: string[];
  /** Only Codex's IDE extension has it: the interactive screen does not know it either (spec 13.4). */
  ideOnly?: boolean;
  aliases?: string[];
}

const S = (kind: SlashKind, args: ArgMode = "none", extra: Omit<SlashSpec, "kind" | "args"> = {}): SlashSpec => ({ kind, args, ...extra });

export const SLASH: Record<string, SlashSpec> = {
  // --- session and model
  model: S("info", "line", { hint: "[model] [--reasoning=<level>] [--speed=<tier>]", flags: ["reasoning", "speed"] }),
  effort: S("info", "line", { hint: "[level]" }),
  reasoning: S("info", "line", { hint: "[level]" }),
  fast: S("info", "line", { hint: "[on|off]" }),
  permissions: S("info", "line", { hint: "[read-only|workspace] [--approval-policy=on-request|never] [--reviewer=user]", flags: ["approval-policy", "reviewer"] }),
  status: S("info"),
  usage: S("info", "line", { hint: "[daily|weekly|cumulative]" }),
  "debug-config": S("info"),
  warnings: S("info"),
  goal: S("info", "text", { hint: "[<objective>|pause|resume|clear]" }),
  rename: S("info", "line", { hint: "<name>" }),
  archive: S("info"),
  delete: S("info"),
  resume: S("info", "line", { hint: "[thread-id]" }),
  logout: S("info"),
  // --- what is installed
  mcp: S("info", "line", { hint: "[verbose|login <name>]" }),
  skills: S("info"),
  plugins: S("info"),
  apps: S("info"),
  hooks: S("info"),
  experimental: S("info"),
  memories: S("info"),
  import: S("info"),
  // --- turns
  compact: S("turn"),
  review: S("turn", "text", { hint: "[base <branch>|commit <sha>|<instructions>]" }),
  init: S("turn"),
  plan: S("turn", "text", { hint: "[prompt]" }),
  side: S("turn", "text", { hint: "<prompt>", aliases: ["btw"] }),
  mention: S("turn", "text", { hint: "<path> [instruction]" }),
  // --- done by the plugin
  diff: S("local"),
  copy: S("local"),
  export: S("local", "line", { hint: "[name]" }),
  recap: S("local"),
  new: S("local", "line", { hint: "[name]" }),
  clear: S("local", "line", { hint: "[name]" }),
  fork: S("local", "line", { hint: "[turn]" }),
  cd: S("local", "line", { hint: "[path]" }),
  pwd: S("local", "none", { aliases: ["cwd"] }),
  app: S("local"),
  codex: S("local", "text", { hint: "<command> [options]" }),
  // --- Codex's terminal or IDE screen
  ide: S("screen", "text"),
  "setup-default-sandbox": S("screen"),
  config: S("screen"),
  keymap: S("screen"),
  vim: S("screen"),
  agents: S("screen"),
  subagents: S("screen"),
  exit: S("local", "none", { aliases: ["quit"] }),
  approve: S("screen"),
  feedback: S("screen"),
  presets: S("screen"),
  daybreak: S("screen"),
  voice: S("screen", "line", { hint: "[mute|stop|settings]" }),
  ps: S("screen"),
  stop: S("screen", "none", { aliases: ["clean"] }),
  raw: S("local", "line", { hint: "[on|off]" }),
  statusline: S("screen", "line", { hint: "[items] [--clear]", flags: ["clear"] }),
  title: S("screen", "line", { hint: "[items] [--clear]", flags: ["clear"] }),
  theme: S("screen"),
  pets: S("screen", "line", { hint: "[off]", aliases: ["pet"] }),
  tui: S("screen"),
  worktree: S("screen"),
  daemon: S("screen"),
  cloud: S("screen", "none", { ideOnly: true }),
  "cloud-environment": S("screen", "none", { ideOnly: true }),
  "ide-context": S("screen", "none", { ideOnly: true }),
  local: S("screen", "none", { ideOnly: true }),
  project: S("screen", "none", { ideOnly: true }),
};

export type SlashName = Extract<keyof typeof SLASH, string>;
export const SLASH_COMMANDS: readonly string[] = Object.keys(SLASH);

const ALIAS: Map<string, string> = new Map();
for (const [name, spec] of Object.entries(SLASH)) for (const a of spec.aliases ?? []) ALIAS.set(a, name);

/** The canonical name of a "/" command or alias, or null. */
export function resolveSlash(name: string): string | null {
  if (Object.prototype.hasOwnProperty.call(SLASH, name)) return name;
  return ALIAS.get(name) ?? null;
}

/** Every name a user can type, with the command it stands for (aliases after their command). */
export function slashNames(): Array<{ name: string; canonical: string; spec: SlashSpec }> {
  const out: Array<{ name: string; canonical: string; spec: SlashSpec }> = [];
  for (const [name, spec] of Object.entries(SLASH)) {
    out.push({ name, canonical: name, spec });
    for (const a of spec.aliases ?? []) out.push({ name: a, canonical: name, spec });
  }
  return out;
}

/** Flags of the "/" commands: i18n key suffix → value hint. */
export const SLASH_FLAG_VALUES: Record<string, string> = {
  model_reasoning: "<level>",
  model_speed: "<tier>",
  "permissions_approval-policy": "on-request|never",
  permissions_reviewer: "user",
  statusline_clear: "",
  title_clear: "",
};

// ---------------------------------------------------------------------------
// Argument lists

/**
 * Split a command line into arguments the way a POSIX shell would for plain words and quotes
 * (no expansion of variables, globs or substitutions: the text is passed as written).
 * Returns null when a quote is left open.
 */
export function splitArgs(line: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let q: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === "\\" && i + 1 < line.length && /["\\$`]/.test(line[i + 1])) cur += line[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else cur += c;
  }
  if (q) return null;
  if (has || cur) out.push(cur);
  return out;
}

/** "--name=value words" → flags and the remaining words (for the "/" commands' own flags). */
export function splitSlashFlags(arg: string): { flags: Record<string, string>; rest: string } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (const w of arg.split(/\s+/).filter(Boolean)) {
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(w);
    if (m) flags[m[1]] = m[2] ?? "";
    else rest.push(w);
  }
  return { flags, rest: rest.join(" ") };
}

// ---------------------------------------------------------------------------
// The Codex CLI

const SHORT: Map<string, string> = new Map();
for (const [name, f] of Object.entries(CLI_FLAGS)) if (f.short) SHORT.set(`${f.short}`, name);

export function cliNode(path: string): CliNode | null {
  return CLI_TABLE[path] ?? null;
}

/** Whether a flag takes a value (so the next word is not a sub-command). Unknown flags: no. */
function takesValue(word: string): boolean {
  if (word.includes("=")) return false;
  const long = word.startsWith("--") ? word.slice(2) : SHORT.get(word) ?? null;
  if (!long) return false;
  const f = CLI_FLAGS[long];
  const real = f?.aliasOf ? CLI_FLAGS[f.aliasOf] : f;
  return !!real && real.value !== "";
}

/**
 * The sub-command an argument list names: the deepest known path, flags skipped
 * ("-m gpt exec resume --last" → "exec resume"). Aliases (e, a, cloud-tasks) are resolved.
 */
export function cliPath(argv: readonly string[]): string {
  let path = "";
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i];
    if (w === "--") break;
    if (w.startsWith("-")) {
      if (takesValue(w)) i++;
      continue;
    }
    const name = path === "" ? CLI_ALIASES[w] ?? w : w;
    const next = path ? `${path} ${name}` : name;
    if (!CLI_TABLE[next]) break;
    path = next;
  }
  return path;
}

/** Commands that open Codex's full-screen interface and cannot run without a terminal. */
const NEEDS_TERMINAL = new Set(["", "agents", "resume", "fork", "cloud"]);
/** Commands that start an agent: the note's protections matter for these. */
const RUNS_AGENT = new Set(["exec", "exec resume", "exec fork", "review"]);
/** Flags that choose a sandbox or approvals themselves; the note's profile cannot be combined with them. */
const OWN_SANDBOX = ["sandbox", "dangerously-bypass-approvals-and-sandbox", "yolo", "approve-for-me", "not-so-yolo", "profile", "oss"];
const NO_SANDBOX = ["dangerously-bypass-approvals-and-sandbox", "yolo"];

export interface CliPlan {
  path: string;
  /** Opens the full-screen interface: not started. */
  needsTerminal: boolean;
  runsAgent: boolean;
  /** The user chose the sandbox: the note's protections are not applied. */
  ownSandbox: boolean;
  /** No sandbox at all, or full access. */
  unsandboxed: boolean;
  /** The command reads the prompt or a token from standard input, which a note cannot supply. */
  readsStdin: boolean;
}

export function planCli(argv: readonly string[]): CliPlan {
  const path = cliPath(argv);
  const has = (names: readonly string[]) =>
    argv.some((w) => {
      if (!w.startsWith("-")) return false;
      const key = w.startsWith("--") ? w.slice(2).split("=")[0] : SHORT.get(w.slice(0, 2)) ?? "";
      return names.includes(key);
    });
  const sandboxValue = (() => {
    for (let i = 0; i < argv.length; i++) {
      const w = argv[i];
      if (w === "--sandbox" || w === "-s") return argv[i + 1] ?? "";
      if (w.startsWith("--sandbox=")) return w.slice(10);
      if (/^-s./.test(w)) return w.slice(2);
    }
    return null;
  })();
  const help = argv.includes("--help") || argv.includes("-h") || argv.includes("--version") || argv.includes("-V");
  const configSandbox = argv.some((w, i) => (w === "-c" || w === "--config" ? /^(sandbox_mode|default_permissions|permissions\.|approval_policy)/.test(argv[i + 1] ?? "") : /^(?:--config=|-c)(sandbox_mode|default_permissions|permissions\.|approval_policy)/.test(w)));
  return {
    path,
    needsTerminal: !help && NEEDS_TERMINAL.has(path),
    runsAgent: !help && RUNS_AGENT.has(path),
    ownSandbox: has(OWN_SANDBOX) || configSandbox,
    unsandboxed: has(NO_SANDBOX) || sandboxValue === "danger-full-access",
    readsStdin: !help && (argv.includes("-") || has(["with-api-key", "with-access-token"])),
  };
}

// ---------------------------------------------------------------------------
// TOML for "-c key=value" (the permission profile is passed to `codex exec` this way)

export function toToml(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v).replace(/\u007f/g, "\\u007f");
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(toToml).join(", ")}]`;
  if (v && typeof v === "object") return `{ ${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${JSON.stringify(k)} = ${toToml(x)}`).join(", ")} }`;
  throw new Error("value cannot be written as TOML");
}

// ---------------------------------------------------------------------------
// Completion

export interface FlagCandidate {
  /** Without the leading dashes. */
  name: string;
  short: string | null;
  value: string;
  /** i18n key of the description. */
  key: string;
}

/**
 * What can be completed at the end of `before` (the line up to the cursor), for a line that starts
 * a Codex CLI command ("/codex …" or "!codex …") or a "/" command with flags.
 *   { kind: "flag", query, from }  – the word under the cursor starts with "--"
 *   { kind: "sub", query, from }   – a sub-command name is expected
 */
export function cliCompletion(before: string): { kind: "flag" | "sub"; query: string; from: number; path: string; candidates: FlagCandidate[]; subs: string[] } | null {
  const m = /^(?:\/codex|!\s*codex)(?:\s+|$)/.exec(before);
  if (!m) return null;
  const rest = before.slice(m[0].length);
  if (m[0].trim() === before.trim() && !/\s$/.test(before)) return null;
  const word = /(\S*)$/.exec(rest)![1];
  const from = before.length - word.length;
  // an open quote: the cursor is inside a value
  const done = splitArgs(rest.slice(0, rest.length - word.length));
  if (done === null || /["']/.test(word)) return null;
  const path = cliPath(done);
  const node = CLI_TABLE[path];
  if (!node) return null;
  if (word.startsWith("--") && !word.includes("=")) {
    return { kind: "flag", query: word.slice(2), from: from + 2, path, candidates: flagCandidates(node), subs: [] };
  }
  if (word.startsWith("-")) return null;
  // a value for the flag before the cursor is not a sub-command
  const prev = done[done.length - 1];
  if (prev && prev.startsWith("-") && takesValue(prev)) return null;
  if (node.subs.length === 0) return null;
  // only directly after the path: once another plain word follows, it is an argument
  if (plainWords(done).length !== path.split(" ").filter(Boolean).length) return null;
  return { kind: "sub", query: word, from, path, candidates: [], subs: node.subs };
}

/** Every command of the Codex CLI below the bare "codex", in the order of the reference ("exec", "exec resume", …). */
export const CLI_PATHS: readonly string[] = Object.keys(CLI_TABLE).filter((p) => p !== "");

/**
 * Completion of a whole Codex CLI command ("mcp add", "exec resume", …) while only command words
 * have been typed after "codex":
 *   "/codex …" and "!codex …"  – the words after "codex " are replaced by the chosen command
 *   "codex …" at the start of the block – the whole text becomes "/codex <command> "
 * The query is matched against every command, so "/codex " lists them all and "/codex exec " narrows
 * to the commands under exec. Once a flag or an argument has been typed this returns null (or matches
 * nothing) and cliCompletion takes over.
 */
export function cliPathCompletion(before: string, firstLine: boolean): { query: string; from: number; lead: string; paths: readonly string[] } | null {
  const words = "((?:[a-z][a-z0-9-]*)(?: [a-z0-9-]*)*)?";
  const lined = new RegExp(`^(\\/codex |! ?codex )${words}$`).exec(before);
  if (lined && (before.startsWith("!") || firstLine)) return { query: lined[2] ?? "", from: lined[1].length, lead: "", paths: CLI_PATHS };
  if (!firstLine) return null;
  const bare = new RegExp(`^codex(?: ${words})?$`).exec(before);
  if (bare) return { query: bare[1] ?? "", from: 0, lead: "/codex ", paths: before === "codex" ? ["", ...CLI_PATHS] : CLI_PATHS };
  return null;
}

// ---------------------------------------------------------------------------
// An input that starts with "--": Codex CLI's global flags, then the prompt
//
//   --model gpt-5.5 --search Explain this folder
//
// is what `codex [OPTIONS] [PROMPT]` is in a terminal. A note has no interactive screen, so it runs
// as `codex exec` (Codex's non-interactive mode) with those flags; flags only the top-level command
// takes (--search, --ask-for-approval, …) go before "exec". It is a run of its own, like
// "/codex exec …": this note's thread is not continued.

const ROOT_FLAGS: readonly string[] = CLI_TABLE[""]?.flags ?? [];
const EXEC_FLAGS: readonly string[] = CLI_TABLE["exec"]?.flags ?? [];
/** Flags an input may start with, in the order of the reference: the global ones, then those of exec. */
export const DASH_FLAGS: readonly string[] = [...ROOT_FLAGS, ...EXEC_FLAGS.filter((f) => !ROOT_FLAGS.includes(f))];

/**
 * The Codex CLI arguments for an input that starts with a known "--flag", or null when it does not
 * (then it is ordinary text). Flags are read from the first line; everything after them, later lines
 * included, is the prompt and is passed as one argument after "--", so it is never read as a flag.
 */
export function dashArgv(text: string): { argv: string[]; flags: string[]; prompt: string; info: boolean } | null {
  const nl = text.indexOf("\n");
  let head = nl < 0 ? text : text.slice(0, nl);
  const tail = nl < 0 ? "" : text.slice(nl + 1);
  const before: string[] = [];
  const after: string[] = [];
  const unquote = (v: string) => (/^"[^"]*"$|^'[^']*'$/.test(v) ? v.slice(1, -1) : v);
  let info = false;
  for (let n = 0; ; n++) {
    const m = /^\s*--([a-z][a-z0-9-]*)(?:=("[^"]*"|'[^']*'|\S*))?(?=\s|$)/.exec(head);
    if (!m) break;
    const name = m[1];
    const known = DASH_FLAGS.includes(name) || name === "help" || name === "version";
    // the first flag decides whether this is a command at all; later unknown ones are left to Codex to refuse
    if (n === 0 && !known) return null;
    head = head.slice(m[0].length);
    const words = [`--${name}${m[2] !== undefined ? `=${unquote(m[2])}` : ""}`];
    if (m[2] === undefined && takesValue(`--${name}`)) {
      const v = /^\s+("[^"]*"|'[^']*'|\S+)/.exec(head);
      if (v) {
        words.push(unquote(v[1]));
        head = head.slice(v[0].length);
      }
    }
    if (name === "help" || name === "version") info = true;
    (EXEC_FLAGS.includes(name) || !ROOT_FLAGS.includes(name) ? after : before).push(...words);
  }
  if (before.length + after.length === 0) return null;
  const prompt = [head.trim(), tail].filter((x) => x.trim() !== "").join("\n").trim();
  // --help and --version describe the top-level command itself
  if (info) return { argv: [...before, ...after], flags: [...before, ...after], prompt: "", info };
  return { argv: [...before, "exec", ...after, ...(prompt ? ["--", prompt] : [])], flags: [...before, ...after], prompt, info };
}

/** "--" completion for such an input: the first line holds flags only, and the cursor is in a flag name. */
export function dashCompletion(before: string): { query: string; from: number; candidates: FlagCandidate[] } | null {
  if (!/^--/.test(before)) return null;
  const word = /(\S*)$/.exec(before)![1];
  if (!word.startsWith("--") || word.includes("=")) return null;
  const done = before.slice(0, before.length - word.length);
  // every word before the cursor is a flag or the value of the flag before it
  const words = splitArgs(done);
  if (words === null) return null;
  for (let i = 0; i < words.length; i++) {
    if (!words[i].startsWith("--")) return null;
    if (takesValue(words[i])) {
      if (i + 1 >= words.length) return null; // the value is being typed
      i++;
    }
  }
  return {
    query: word.slice(2),
    from: before.length - word.length + 2,
    candidates: DASH_FLAGS.map((name) => {
      const f = CLI_FLAGS[name];
      const real = f.aliasOf ? CLI_FLAGS[f.aliasOf] : f;
      return { name, short: f.short, value: real?.value ?? "", key: `flag_${f.aliasOf ?? name}` };
    }),
  };
}

/** The words that are neither flags nor flag values (up to "--"). */
function plainWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i];
    if (w === "--") break;
    if (w.startsWith("-")) {
      if (takesValue(w)) i++;
      continue;
    }
    out.push(w);
  }
  return out;
}

function flagCandidates(node: CliNode): FlagCandidate[] {
  return node.flags.map((name) => {
    const f = CLI_FLAGS[name];
    const real = f.aliasOf ? CLI_FLAGS[f.aliasOf] : f;
    return { name, short: f.short, value: real?.value ?? "", key: `flag_${f.aliasOf ?? name}` };
  });
}

/** Flags of a "/" command at the end of `before` ("/model --re" → reasoning, speed). */
export function slashFlagCompletion(before: string): { query: string; from: number; candidates: FlagCandidate[] } | null {
  const m = /^\/([a-z][a-z-]*)\s+(?:.*\s)?--([a-z-]*)$/.exec(before);
  if (!m) return null;
  const name = resolveSlash(m[1]);
  const spec = name ? SLASH[name] : null;
  if (!name || !spec?.flags || name === "codex") return null;
  return {
    query: m[2],
    from: before.length - m[2].length,
    candidates: spec.flags.map((f) => ({ name: f, short: null, value: SLASH_FLAG_VALUES[`${name}_${f}`] ?? "", key: `sflag_${name}_${f}` })),
  };
}

export function cliKey(path: string): string {
  return `cli_${path === "" ? "root" : path.replace(/ /g, "_")}`;
}

/** Every i18n key the tables need (checked against the catalogues by the tests). */
export function commandKeys(): string[] {
  const keys = new Set<string>();
  for (const name of Object.keys(SLASH)) keys.add(`desc_${name}`);
  for (const k of Object.keys(SLASH_FLAG_VALUES)) keys.add(`sflag_${k}`);
  for (const p of Object.keys(CLI_TABLE)) keys.add(cliKey(p));
  for (const [name, f] of Object.entries(CLI_FLAGS)) keys.add(`flag_${f.aliasOf ?? name}`);
  return [...keys].sort();
}

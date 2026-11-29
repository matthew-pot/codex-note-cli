/**
 * "Always allow" rules (spec 7.1). Kept per working folder on this computer only.
 * The shell splitting and the unsafe-syntax check are carried over from Claude Note CLI 0.5.1.
 * Rules are "Bash(<kind>:*)" for commands and "Edit(<absolute path>)" for file changes.
 */
import { PathEnv, cmpKey, normalizePath } from "./paths";
const TWO_WORD = new Set(["git", "npm", "npx", "pnpm", "yarn", "bun", "docker", "kubectl", "cargo", "go", "gh", "brew", "pip", "pip3", "uv", "poetry", "make", "dotnet", "swift", "xcodebuild"]);
function splitShellRaw(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q4: string | null = null;
  for (let i2 = 0; i2 < command.length; i2++) {
    const c2 = command[i2];
    if (q4) {
      cur += c2;
      if (c2 === "\\" && q4 === '"' && i2 + 1 < command.length) cur += command[++i2];
      else if (c2 === q4) q4 = null;
      continue;
    }
    if (c2 === '"' || c2 === "'") {
      q4 = c2;
      cur += c2;
      continue;
    }
    if (c2 === "\\" && i2 + 1 < command.length) {
      cur += c2 + command[++i2];
      continue;
    }
    const two = command.slice(i2, i2 + 2);
    if (two === "&&" || two === "||") {
      out.push(cur);
      cur = "";
      i2++;
      continue;
    }
    if (c2 === ";" || c2 === "\n" || c2 === "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    if (c2 === "&" && command[i2 - 1] !== ">" && command[i2 + 1] !== ">" && command[i2 - 1] !== "<") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c2;
  }
  out.push(cur);
  return out.map((s2) => s2.trim()).filter((s2) => s2.length > 0);
}
function splitShell(command: string): string[] {
  return splitShellRaw(command).map((s2) => s2.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").trim()).filter((s2) => s2.length > 0);
}
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/**
 * 覚えた規則で承認を省いてよい形のコマンドか。コマンド置換・プロセス置換・ヒアドキュメント・コメント・
 * /dev/null と fd の複製以外へのリダイレクト・閉じていない引用符があれば true（＝承認カードに回す）
 */
function hasUnsafeShellSyntax(command: string): boolean {
  let q4: string | null = null;
  for (let i2 = 0; i2 < command.length; i2++) {
    const c2 = command[i2];
    if (q4 === "'") {
      if (c2 === "'") q4 = null;
      continue;
    }
    if (c2 === "\\") {
      i2++;
      continue;
    }
    if (c2 === "`" || c2 === "$" && (command[i2 + 1] === "(" || command[i2 + 1] === "{")) return true;
    if (q4 === '"') {
      if (c2 === '"') q4 = null;
      continue;
    }
    if (c2 === "'" || c2 === '"') {
      q4 = c2;
      continue;
    }
    if (c2 === "#") return true;
    if (c2 === "<") {
      if (command[i2 + 1] === "(" || command[i2 + 1] === "<") return true;
      continue;
    }
    if (c2 === ">") {
      let j4 = i2 + 1;
      if (command[j4] === "(") return true;
      if (command[j4] === ">") j4++;
      if (command[j4] === "|") j4++;
      let dup = false;
      if (command[j4] === "&") {
        dup = true;
        j4++;
      }
      while (command[j4] === " " || command[j4] === "\t") j4++;
      const word = /^[^\s;&|<>()]*/.exec(command.slice(j4))![0];
      if (!(word === "/dev/null" || dup && /^(?:\d+|-)$/.test(word))) return true;
      i2 = j4 + word.length - 1;
    }
  }
  return q4 !== null;
}
function commandKind(sub: string): string {
  const words = sub.split(/\s+/);
  const first = words[0] ?? "";
  if (TWO_WORD.has(first) && words[1] && !words[1].startsWith("-")) return `${first} ${words[1]}`;
  return first;
}

export { splitShellRaw, splitShell, hasUnsafeShellSyntax, commandKind };

/** Rules offered on a command card: one per kind of sub-command. */
export function commandRules(command: string): string[] {
  const kinds = [...new Set(splitShell(command).map(commandKind))].filter((k) => k && !/[()\\"'`$]/.test(k));
  return kinds.map((k) => `Bash(${k}:*)`);
}

/** Rules offered on a file-change card: one per file (the real path). */
export function editRules(paths: readonly string[], env: PathEnv): string[] {
  return [...new Set(paths.map((p) => `Edit(${normalizePath(p, env)})`))];
}

interface CompiledRules {
  bashAll: boolean;
  bash: Set<string>;
  edit: Set<string>;
}
const compiledCache = new Map<string, CompiledRules>();

function compile(rules: readonly string[], env: PathEnv): CompiledRules {
  const key = `${env.caseInsensitive ? "i" : "s"}\u0000${rules.join("\u0001")}`;
  const hit = compiledCache.get(key);
  if (hit) return hit;
  const out: CompiledRules = { bashAll: false, bash: new Set(), edit: new Set() };
  for (const r of rules) {
    const m = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/.exec(r);
    if (!m) continue;
    if (m[1] === "Bash") {
      if (m[2] === undefined) out.bashAll = true;
      else if (m[2].endsWith(":*")) out.bash.add(m[2].slice(0, -2).trim().split(/\s+/).join(" "));
    } else if (m[1] === "Edit" && m[2]) out.edit.add(cmpKey(normalizePath(m[2], env), env));
  }
  if (compiledCache.size > 64) compiledCache.clear();
  compiledCache.set(key, out);
  return out;
}

/**
 * Whether every sub-command is covered by a remembered rule. Commands with substitutions,
 * redirections other than to /dev/null, comments, here-documents, environment assignments or an
 * unclosed quote always go to the card. O(|command|) after the rules are compiled
 * (two set lookups per sub-command instead of a scan over every rule).
 */
export function commandAllowed(rules: readonly string[], command: string, env: PathEnv): boolean {
  if (rules.length === 0 || !command.trim()) return false;
  const c = compile(rules, env);
  if (c.bashAll) return true;
  if (c.bash.size === 0) return false;
  if (hasUnsafeShellSyntax(command)) return false;
  const subs = splitShellRaw(command);
  if (subs.length === 0) return false;
  for (const sub of subs) {
    if (ENV_ASSIGN_RE.test(sub)) return false;
    const words = sub.trim().split(/\s+/);
    if (!(c.bash.has(words[0]) || (words.length > 1 && c.bash.has(`${words[0]} ${words[1]}`)))) return false;
  }
  return true;
}

/** Whether every changed file has a remembered rule. O(files). */
export function editsAllowed(rules: readonly string[], paths: readonly string[], env: PathEnv): boolean {
  if (rules.length === 0 || paths.length === 0) return false;
  const c = compile(rules, env);
  return paths.every((p) => c.edit.has(cmpKey(normalizePath(p, env), env)));
}

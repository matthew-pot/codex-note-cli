/**
 * Input block grammar (spec 5). Differences from Claude Note CLI:
 * - "/name" runs one of the plugin's own commands (5.2); unknown names are not sent.
 * - "$name" mentions a Codex skill (resolved against skills/list later).
 */
import { innerFenceMask } from "./fence";
import { maskInlineCode } from "./inline";
import { t } from "../i18n";
import { SLASH, SLASH_COMMANDS, SlashName, dashArgv, resolveSlash } from "./commands";

export interface LinkRef {
  raw: string;
  target: string;
  heading: string | null;
  blockId: string | null;
  embed: boolean;
}

export type ColonCommand =
  | { name: "cwd"; arg: string }
  | { name: "summary" }
  | { name: "undo" }
  | { name: "fork"; turn: number | null };

/** The "/" commands (spec 5.2): every command of Codex's own list, see core/commands.ts. */
export { SLASH_COMMANDS };
export type { SlashName };

export type ParsedInput =
  | { kind: "empty" }
  | { kind: "misplacedCommand"; name: string }
  | { kind: "command"; command: ColonCommand }
  | { kind: "slash"; name: SlashName; arg: string; dash?: { flags: string[]; prompt: string; info: boolean; argv: string[] } }
  | { kind: "unknownSlash"; name: string }
  | { kind: "misplacedSlash"; name: SlashName }
  | {
      kind: "prompt";
      shellLines: string[];
      text: string;
      links: LinkRef[];
      fullEmbeds: LinkRef[];
      skills: string[];
      warnings: string[];
    };

const STANDALONE = new Set(["cwd", "summary", "fork", "undo"]);
const LINK_RE = /(!?)\[\[([^[\]\n]+?)\]\]/g;
/** "$name" at the start of a line or after white space; names as Codex skills use them. */
const SKILL_RE = /(^|[\s(])\$([A-Za-z0-9][A-Za-z0-9_.:-]*)/g;
const SHELL_LINE = (line: string) => line.startsWith("!") && !/^!\[\[|^!\[[^\]\n]*\]\(/.test(line);

export function parseLinkInner(inner: string, embed: boolean): LinkRef {
  const raw = inner.split("|")[0].trim();
  const hashAt = raw.indexOf("#");
  const target = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).trim();
  let heading: string | null = null;
  let blockId: string | null = null;
  if (hashAt >= 0) {
    const sub = raw.slice(hashAt + 1).trim();
    if (sub.startsWith("^")) blockId = sub.slice(1);
    else if (sub.length > 0) heading = sub;
  }
  return { raw, target, heading, blockId, embed };
}

export function extractLinks(maskedText: string): LinkRef[] {
  const links: LinkRef[] = [];
  for (const m of maskedText.matchAll(LINK_RE)) links.push(parseLinkInner(m[2], m[1] === "!"));
  return links;
}

export function extractSkills(maskedText: string): string[] {
  const out = new Set<string>();
  for (const m of maskedText.matchAll(SKILL_RE)) out.add(m[2].replace(/[.:-]+$/, ""));
  return [...out];
}

export function parseInput(content: string): ParsedInput {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const firstIdx = lines.findIndex((l) => l.trim() !== "");
  if (firstIdx < 0) return { kind: "empty" };
  const inFence = innerFenceMask(lines);
  const nonBlank: Array<{ l: string; i: number }> = [];
  for (let i = 0; i < lines.length; i++) if (lines[i].trim() !== "") nonBlank.push({ l: lines[i], i });

  // ":name" commands must be alone in the block
  for (const { l, i } of nonBlank) {
    if (inFence[i] || !/^:[a-z]+(\s|$)/.test(l)) continue;
    const name = /^:([a-z]+)/.exec(l)![1];
    if (!STANDALONE.has(name)) continue;
    if (nonBlank.length !== 1) return { kind: "misplacedCommand", name };
    const arg = l.slice(name.length + 1).trim();
    switch (name) {
      case "cwd":
        return arg.length === 0 ? { kind: "misplacedCommand", name } : { kind: "command", command: { name: "cwd", arg } };
      case "summary":
        return arg.length > 0 ? { kind: "misplacedCommand", name } : { kind: "command", command: { name: "summary" } };
      case "undo":
        return arg.length > 0 ? { kind: "misplacedCommand", name } : { kind: "command", command: { name: "undo" } };
      case "fork": {
        if (arg.length === 0) return { kind: "command", command: { name: "fork", turn: null } };
        const n = Number(arg);
        if (!Number.isInteger(n) || n < 1) return { kind: "misplacedCommand", name };
        return { kind: "command", command: { name: "fork", turn: n } };
      }
    }
  }

  // "/name" on the first non-blank line
  const first = lines[firstIdx];
  if (!inFence[firstIdx] && /^\/[^\s/]/.test(first)) {
    const m = /^\/(\S+)(?:[ \t]+(.*))?$/.exec(first)!;
    const slash = resolveSlash(m[1]);
    if (!slash) return { kind: "unknownSlash", name: m[1] };
    const spec = SLASH[slash];
    const rest = lines.slice(firstIdx + 1).join("\n").trim();
    const lineArg = (m[2] ?? "").trim();
    if (spec.args === "text") return { kind: "slash", name: slash, arg: [lineArg, rest].filter(Boolean).join("\n") };
    if (rest !== "" || (spec.args === "none" && lineArg !== "")) return { kind: "misplacedSlash", name: slash };
    return { kind: "slash", name: slash, arg: lineArg };
  }

  // "--flag … prompt": Codex CLI's global flags, run as `codex exec` (core/commands.ts)
  if (!inFence[firstIdx] && first.startsWith("--")) {
    const whole = lines.slice(firstIdx).join("\n").trim();
    const dash = dashArgv(whole);
    if (dash) return { kind: "slash", name: "codex", arg: whole, dash };
  }

  const shellLines: string[] = [];
  const fullEmbeds: LinkRef[] = [];
  const warnings: string[] = [];
  const kept: string[] = [];
  lines.forEach((line, i) => {
    if (inFence[i]) {
      kept.push(line);
      return;
    }
    if (SHELL_LINE(line)) {
      const cmd = line.slice(1).trim();
      if (cmd.length > 0) shellLines.push(cmd);
      else warnings.push(t("emptyBang"));
      return;
    }
    const full = /^:full(?:\s+(.*))?$/.exec(line);
    if (full) {
      const links = extractLinks(maskInlineCode(full[1] ?? ""));
      if (links.length === 0) warnings.push(t("fullNeedsLink"));
      for (const l of links) fullEmbeds.push({ ...l, embed: true });
      return;
    }
    if (/^\\[!:/$]/.test(line) || /^\\--/.test(line)) {
      kept.push(line.slice(1));
      return;
    }
    kept.push(line);
  });
  const keptFence = innerFenceMask(kept);
  const linkSource = maskInlineCode(kept.map((l, i) => (keptFence[i] ? "" : l)).join("\n"));
  const links = extractLinks(linkSource);
  // a line escaped as "\$name" has lost its backslash in `kept`; skills are looked up in the original lines
  const skillSource = maskInlineCode(lines.map((l, i) => (inFence[i] || SHELL_LINE(l) || /^\\\$/.test(l) ? "" : l)).join("\n"));
  const skills = extractSkills(skillSource);
  const text = kept.join("\n").replace(/^\n+|\n+$/g, "");
  if (text.trim() === "" && shellLines.length === 0 && fullEmbeds.length === 0) return { kind: "empty" };
  return { kind: "prompt", shellLines, text, links, fullEmbeds, skills, warnings };
}

/**
 * Positions (in the block content) of the [[ ]] and ![[ ]] that run as links; code and ! lines are excluded.
 */
export function inputLinkRanges(content: string): Array<LinkRef & { from: number; to: number }> {
  const lines = content.split("\n");
  const fence = innerFenceMask(lines);
  const source = lines.map((l, i) => (fence[i] || SHELL_LINE(l) ? " ".repeat(l.length) : l)).join("\n");
  const out: Array<LinkRef & { from: number; to: number }> = [];
  for (const m of maskInlineCode(source).matchAll(LINK_RE)) {
    out.push({ from: m.index!, to: m.index! + m[0].length, ...parseLinkInner(m[2], m[1] === "!") });
  }
  return out;
}

/** Rewrites the target of links for which rewrite() returns a new one (heading and alias kept). null if nothing changed. */
export function relinkInputContent(content: string, rewrite: (l: LinkRef) => string | null): string | null {
  let out = "";
  let pos = 0;
  let changed = false;
  for (const r of inputLinkRanges(content)) {
    const target = r.target ? rewrite(r) : null;
    if (!target) continue;
    const seg = content.slice(r.from, r.to);
    const open = seg.startsWith("!") ? 3 : 2;
    const inner = seg.slice(open, -2);
    const at = inner.indexOf(r.target);
    if (at < 0) continue;
    out += content.slice(pos, r.from) + seg.slice(0, open) + inner.slice(0, at) + target + inner.slice(at + r.target.length) + "]]";
    pos = r.to;
    changed = true;
  }
  return changed ? out + content.slice(pos) : null;
}

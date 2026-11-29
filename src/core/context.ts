/** Pure helpers for context assembly (spec 6). */
import { PathEnv, isUnder, matchesPattern, normalizePath, relativeTo } from "./paths";
import { t } from "../i18n";

const FM_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

export function stripFrontmatter(text: string, cache?: { frontmatterPosition?: { end: { offset: number } } } | null): string {
  const fp = cache?.frontmatterPosition;
  if (fp) return text.slice(fp.end.offset).replace(/^\r?\n/, "");
  return text.replace(FM_RE, "");
}

export function normHeading(h: string): string {
  return h.replace(/\s+/g, " ").trim().toLowerCase();
}

export interface HeadingLike {
  heading: string;
  level: number;
  position: { start: { offset: number } };
}

/**
 * The section under "A#B#C" (C, nested somewhere under B, under A). The ancestors given need not
 * be direct parents; the nearest matching ancestor is used. Same results as Claude Note CLI 0.5.1,
 * which walked back over all earlier headings for every candidate (O(H²) when a name repeats);
 * this keeps the current ancestor chain on a stack (at most 6 deep), so it is O(H).
 */
export function extractHeadingSection(text: string, headings: readonly HeadingLike[] | undefined | null, path: string): string | null {
  if (!headings || headings.length === 0) return null;
  const want = path.split("#").map(normHeading).filter((s) => s.length > 0);
  if (want.length === 0) return null;
  const last = want[want.length - 1];
  const stack: Array<{ level: number; norm: string }> = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) stack.pop();
    const norm = normHeading(h.heading);
    if (norm === last && ancestorsMatch(stack, want)) {
      let end = text.length;
      for (let j = i + 1; j < headings.length; j++) {
        if (headings[j].level <= h.level) {
          end = headings[j].position.start.offset;
          break;
        }
      }
      return text.slice(h.position.start.offset, end).replace(/\s+$/, "");
    }
    stack.push({ level: h.level, norm });
  }
  return null;
}

/**
 * Greedy match from the nearest ancestor outwards, as in 0.5.1: an ancestor is used when its
 * level is lower than the last one used (the stack holds strictly increasing levels, so every
 * entry qualifies).
 */
function ancestorsMatch(stack: ReadonlyArray<{ level: number; norm: string }>, want: readonly string[]): boolean {
  let need = want.length - 2;
  for (let k = stack.length - 1; k >= 0 && need >= 0; k--) if (stack[k].norm === want[need]) need--;
  return need < 0;
}

export function extractBlock(text: string, blocks: Record<string, { position: { start: { offset: number }; end: { offset: number } } }> | undefined | null, id: string): string | null {
  if (!blocks) return null;
  const b = blocks[id.toLowerCase()] ?? blocks[id];
  if (!b) return null;
  const raw = text.slice(b.position.start.offset, b.position.end.offset);
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return raw.replace(new RegExp(`\\s*\\^${esc}\\s*$`, "i"), "").replace(/\s+$/, "");
}

export function parseList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export function normFolder(f: string): string {
  return f.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export interface BlockConfig {
  folders: string[];
  tags: string[];
  patterns: string[];
}

/** Reason a vault-relative path is blocked by folder or pattern, or null. */
export function blockedByPath(relPath: string, cfg: BlockConfig, env: PathEnv): string | null {
  const rel = normalizePath(relPath.replace(/^\/+/, ""), env);
  for (const f of cfg.folders) {
    const n = normFolder(f);
    if (!n) continue;
    if (isUnder(`/${rel}`, `/${normalizePath(n, env)}`, env)) return t("rBlockedFolderNamed", { name: n });
  }
  for (const p of cfg.patterns) if (matchesPattern(rel, p, env)) return t("rBlockedPattern", { pattern: p.trim() });
  return null;
}

export { relativeTo as relativeToVault };

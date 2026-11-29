/**
 * Path handling shared by the protection builder, the approval guard and context resolution.
 * All functions are pure (no file system access).
 */

export interface PathEnv {
  platform: NodeJS.Platform;
  /** macOS and Windows file systems are case-insensitive by default. */
  caseInsensitive: boolean;
}

export function defaultPathEnv(platform: NodeJS.Platform): PathEnv {
  return { platform, caseInsensitive: platform !== "linux" };
}

/**
 * Lexical normalisation: "/" separators, no "." or empty segments, ".." resolved, lower-case drive letter.
 * A rooted path never climbs above its root. O(length).
 */
export function normalizePath(p: string, env: PathEnv): string {
  const win = env.platform === "win32";
  let s = win ? p.replace(/\\/g, "/") : p;
  let unc = "";
  if (win) {
    // Win32 namespace prefixes: "\\?\C:\x" → "C:/x", "\\?\UNC\srv\share" → "//srv/share"
    s = s.replace(/^\/\/[?.]\/UNC\//i, "//").replace(/^\/\/[?.]\/(?=[A-Za-z]:)/, "");
    const m = /^\/\/([^/]+)\/([^/]+)/.exec(s);
    if (m) {
      unc = `//${m[1]}/${m[2]}`;
      s = s.slice(m[0].length);
    }
  }
  s = s.replace(/\/{2,}/g, "/");
  if (win) s = s.replace(/^([A-Za-z]):/, (_m, d: string) => d.toLowerCase() + ":");
  const abs = unc !== "" || s.startsWith("/");
  const drive = win && !unc ? /^[a-z]:/.exec(s)?.[0] ?? "" : "";
  const body = drive ? s.slice(2) : s;
  const rooted = abs || drive !== "";
  const parts: string[] = [];
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!rooted) parts.push("..");
    } else parts.push(seg);
  }
  const joined = parts.join("/");
  if (unc) return joined ? `${unc}/${joined}` : unc;
  if (drive) return `${drive}/${joined}`;
  return abs ? `/${joined}` : joined || ".";
}

export function cmpKey(p: string, env: PathEnv): string {
  return env.caseInsensitive ? p.toLowerCase() : p;
}

export function samePathKey(a: string, b: string, env: PathEnv): boolean {
  return cmpKey(normalizePath(a, env), env) === cmpKey(normalizePath(b, env), env);
}

/** child is parent itself or inside it (both normalised). */
export function isUnder(child: string, parent: string, env: PathEnv): boolean {
  const c = cmpKey(child, env);
  const p = cmpKey(parent, env).replace(/\/$/, "");
  if (p === "") return c.startsWith("/"); // parent is the root "/"
  return c === p || c.startsWith(p + "/");
}

/** Path of abs relative to root ("" for the root itself), or null when abs is outside. */
export function relativeTo(abs: string, root: string, env: PathEnv): string | null {
  const a = normalizePath(abs, env);
  const r = normalizePath(root, env);
  if (!isUnder(a, r, env)) return null;
  return a.slice(r === "/" ? 1 : r.length).replace(/^\//, "");
}

export const relativeToVault = relativeTo;

/** Segments of a normalised absolute path; the drive (or "" for POSIX root) comes first. */
export function segmentsOf(normAbs: string): string[] {
  const unc = /^\/\/[^/]+\/[^/]+/.exec(normAbs);
  if (unc) return [unc[0], ...normAbs.slice(unc[0].length).split("/").filter(Boolean)];
  const drive = /^([a-z]:)\//.exec(normAbs);
  if (drive) return [drive[1], ...normAbs.slice(3).split("/").filter(Boolean)];
  return ["", ...normAbs.split("/").filter(Boolean)];
}

// ---------------------------------------------------------------------------
// Blocked patterns (gitignore-like, relative to the vault)

interface CompiledPattern {
  raw: string;
  dirOnly: boolean;
  anchored: boolean;
  re: RegExp;
  dirRe: RegExp;
}
const patternCache = new Map<string, CompiledPattern | null>();

function globBodyToRe(body: string): string {
  let re = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "*") {
      if (body[i + 1] === "*") {
        const slashAfter = body[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "\\" && i + 1 < body.length) re += "\\" + body[++i];
    else re += c.replace(/[.+^${}()|[\]]/g, "\\$&");
  }
  return re;
}

function compilePattern(pattern: string, env: PathEnv): CompiledPattern | null {
  const key = `${env.caseInsensitive ? "i" : "s"}\u0000${pattern}`;
  if (patternCache.has(key)) return patternCache.get(key)!;
  const p = pattern.trim();
  let out: CompiledPattern | null = null;
  if (p !== "" && !p.startsWith("#")) {
    const dirOnly = p.endsWith("/");
    const anchored = p.startsWith("/") || p.replace(/\/$/, "").includes("/");
    const body = p.replace(/^\//, "").replace(/\/$/, "");
    const re = globBodyToRe(body);
    const prefix = anchored ? "^" : "^(?:.*/)?";
    const flags = env.caseInsensitive ? "i" : "";
    out = { raw: p, dirOnly, anchored, re: new RegExp(`${prefix}${re}(?:/.*)?$`, flags), dirRe: new RegExp(`${prefix}${re}/.+$`, flags) };
  }
  if (patternCache.size > 1024) patternCache.clear();
  patternCache.set(key, out);
  return out;
}

/** Same semantics as Claude Note CLI 0.5.1; the regular expressions are compiled once per pattern. */
export function matchesPattern(relPath: string, pattern: string, env: PathEnv): boolean {
  const c = compilePattern(pattern, env);
  if (!c) return false;
  const target = relPath.replace(/\\/g, "/").replace(/^\//, "");
  if (!c.re.test(target)) return false;
  return c.dirOnly ? c.dirRe.test(target) : true;
}

/**
 * The blocked pattern as Codex permission-profile globs, relative to the root they are placed under.
 * Returns [] for comments, blanks and patterns Codex would reject (".." or "." segments).
 */
export function patternToGlobs(pattern: string): string[] {
  const p = pattern.trim();
  if (p === "" || p.startsWith("#")) return [];
  const anchored = p.startsWith("/") || p.replace(/\/$/, "").includes("/");
  const body = p.replace(/^\/+/, "").replace(/\/+$/, "");
  if (body === "") return [];
  const segs = body.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return [];
  const glob = anchored ? body : `**/${body}`;
  // Same reach as matchesPattern: the match itself and, if it is a folder, everything in it.
  // A pattern ending in "/" names folders only, so only their contents are blocked.
  return p.endsWith("/") ? [`${glob}/**`] : [glob, `${glob}/**`];
}

// ---------------------------------------------------------------------------
// Blocked tags

/**
 * Blocked tags with O(length of tag) lookups: a note tag matches when it equals a blocked tag
 * or is nested under one ("#secret/work" under "#secret"). Claude Note CLI compared every note
 * tag with every blocked tag (O(tags × blocked) per note).
 */
export class BlockedTags {
  private readonly set: Set<string>;
  constructor(tags: readonly string[]) {
    this.set = new Set(tags.map((x) => BlockedTags.norm(x)).filter((x) => x.length > 0));
  }
  static norm(tag: string): string {
    return tag.trim().replace(/^#/, "").toLowerCase();
  }
  get size(): number {
    return this.set.size;
  }
  matches(tag: string): boolean {
    if (this.set.size === 0) return false;
    const t = BlockedTags.norm(tag);
    if (t === "") return false;
    if (this.set.has(t)) return true;
    for (let i = t.indexOf("/"); i > 0; i = t.indexOf("/", i + 1)) if (this.set.has(t.slice(0, i))) return true;
    return false;
  }
  any(tags: readonly string[]): boolean {
    if (this.set.size === 0) return false;
    for (const t of tags) if (this.matches(t)) return true;
    return false;
  }
}

export function isTagBlocked(tags: readonly string[], blocked: readonly string[]): boolean {
  return new BlockedTags(blocked).any(tags);
}

// ---------------------------------------------------------------------------
// Path trie

/**
 * Prefix tree over normalised absolute paths. lookup() returns the exact file entry for the path,
 * or else the entry of the nearest ancestor-or-self that was inserted as a subtree.
 * Insert and lookup are O(depth); building from N paths is O(total length).
 */
export class PathTrie<V> {
  private readonly root: TrieNode<V> = new TrieNode();
  constructor(private readonly env: PathEnv) {}

  insert(absPath: string, value: V, subtree: boolean): void {
    let node = this.root;
    for (const seg of segmentsOf(cmpKey(normalizePath(absPath, this.env), this.env))) {
      let next = node.children.get(seg);
      if (!next) node.children.set(seg, (next = new TrieNode()));
      node = next;
    }
    if (subtree) node.subtree ??= value;
    else node.exact ??= value;
  }

  /** The value covering absPath: an exact file entry, or the nearest subtree entry above it. */
  lookup(absPath: string): V | null {
    let node: TrieNode<V> | undefined = this.root;
    let found: V | null = null;
    const segs = segmentsOf(cmpKey(normalizePath(absPath, this.env), this.env));
    for (let i = 0; i < segs.length && node; i++) {
      node = node.children.get(segs[i]);
      if (!node) break;
      if (node.subtree !== undefined) found = node.subtree; // the nearest one wins: it names the most specific reason
      if (i === segs.length - 1 && node.exact !== undefined) found = node.exact;
    }
    return found;
  }

  /** The nearest ancestor (strictly above absPath) inserted as a subtree. */
  ancestorOf(absPath: string): V | null {
    let node: TrieNode<V> | undefined = this.root;
    const segs = segmentsOf(cmpKey(normalizePath(absPath, this.env), this.env));
    let found: V | null = null;
    for (let i = 0; i < segs.length - 1 && node; i++) {
      node = node.children.get(segs[i]);
      if (node?.subtree !== undefined) found = node.subtree;
    }
    return found;
  }
}

class TrieNode<V> {
  readonly children = new Map<string, TrieNode<V>>();
  subtree: V | undefined;
  exact: V | undefined;
}

/**
 * The Codex permission profile (spec 7.2) and the approval-stage guard (spec 7.1).
 *
 * Everything here is pure: callers resolve symlinks and existence first (src/run/protection.ts),
 * so the rules of 7.2 can be tested without a file system:
 *   1. real paths only (a symlink path in a deny entry makes thread/start fail),
 *   2. existing paths only (a missing path under a writable root makes thread/start fail),
 *   3. deny wins over any other mode on the same path, and nothing is kept below a denied folder
 *      (Codex lets a more specific entry reopen a subtree inside a broader deny),
 *   4. at most `fileDenyLimit` file-level entries; tag-blocked notes are folded into folders first,
 *   5. a profile that cannot be built is an error; the caller never retries without it.
 */
import { PathEnv, PathTrie, cmpKey, isUnder, normalizePath, patternToGlobs, relativeTo, segmentsOf } from "./paths";

export type FsMode = "deny" | "read" | "write";

/** Why a path is protected. The caller maps these to localised text. */
export type ProtectReason =
  | "blockedFolder"
  | "blockedTag"
  | "blockedPattern"
  | "configDir"
  | "sessionNote"
  | "credentials"
  | "secret"
  | "codexHome"
  | "gitHooks"
  | "gitConfig"
  | "agentsDir"
  | "projectCodex"
  | "mcpConfig";

export interface FsEntry {
  /** Real, existing, absolute path in the platform's native form. */
  path: string;
  mode: FsMode;
  isDir: boolean;
  reason: ProtectReason;
}

export interface GuardEntry {
  path: string;
  isDir: boolean;
  reason: ProtectReason;
}

export const PROFILE_ID = "cxnote";
export const DEFAULT_FILE_DENY_LIMIT = 100;

// ---------------------------------------------------------------------------
// Folding tag-blocked notes into folders (rule 4)

export interface FoldResult {
  /** Vault-relative folders whose every Markdown note is blocked. */
  folders: string[];
  /** Vault-relative notes not covered by a folded folder. */
  files: string[];
}

/**
 * Replace tag-blocked notes by the top-most folders in which every Markdown note is blocked.
 * A folder is folded only when that saves entries (it covers two or more notes) and it is not
 * in `keep` (the vault root, and folders containing the working folder: denying those would
 * deny the workspace itself). O(F · depth) time, O(number of folders) space.
 */
export function foldBlockedNotes(allNotes: readonly string[], blocked: ReadonlySet<string>, keep: ReadonlySet<string>): FoldResult {
  if (blocked.size === 0) return { folders: [], files: [] };
  // total and blocked notes per folder subtree ("" is the vault root)
  const total = new Map<string, number>();
  const hit = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const p of allNotes) {
    const isBlocked = blocked.has(p);
    for (let i = p.lastIndexOf("/"); ; i = p.lastIndexOf("/", i - 1)) {
      const folder = i > 0 ? p.slice(0, i) : "";
      bump(total, folder);
      if (isBlocked) bump(hit, folder);
      if (i <= 0) break;
    }
  }
  const foldable = (folder: string) => !keep.has(folder) && folder !== "" && (hit.get(folder) ?? 0) >= 2 && hit.get(folder) === total.get(folder);
  const folders = new Set<string>();
  const files: string[] = [];
  for (const p of blocked) {
    // walk from the top so the outermost foldable folder wins
    let covered: string | null = null;
    for (let i = p.indexOf("/"); i > 0; i = p.indexOf("/", i + 1)) {
      const folder = p.slice(0, i);
      if (foldable(folder)) {
        covered = folder;
        break;
      }
    }
    if (covered !== null) folders.add(covered);
    else files.push(p);
  }
  return { folders: [...folders].sort(), files: files.sort() };
}

// ---------------------------------------------------------------------------
// Normalising entries (rule 3)

const MODE_RANK: Record<FsMode, number> = { read: 0, write: 1, deny: 2 };

export interface NormalizedEntries {
  kept: FsEntry[];
  /** Entries dropped because a denied folder above (or the same path) already covers them. */
  dropped: FsEntry[];
}

/**
 * Merge entries on the same path (deny > write > read) and drop every entry strictly inside a
 * denied folder. O(N · depth) with a path trie, instead of comparing every pair (O(N²)).
 */
export function normalizeEntries(entries: readonly FsEntry[], env: PathEnv): NormalizedEntries {
  const byKey = new Map<string, FsEntry>();
  const dropped: FsEntry[] = [];
  for (const e of entries) {
    const key = cmpKey(normalizePath(e.path, env), env);
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, e);
    else if (MODE_RANK[e.mode] > MODE_RANK[prev.mode]) {
      byKey.set(key, { ...e, isDir: e.isDir || prev.isDir });
      dropped.push(prev);
    } else {
      if (e.isDir && !prev.isDir) byKey.set(key, { ...prev, isDir: true });
      dropped.push(e);
    }
  }
  const denyDirs = new PathTrie<FsEntry>(env);
  for (const e of byKey.values()) if (e.mode === "deny" && e.isDir) denyDirs.insert(e.path, e, true);
  const kept: FsEntry[] = [];
  for (const e of byKey.values()) {
    if (denyDirs.ancestorOf(e.path)) dropped.push(e);
    else kept.push(e);
  }
  kept.sort((a, b) => (cmpKey(normalizePath(a.path, env), env) < cmpKey(normalizePath(b.path, env), env) ? -1 : 1));
  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// Path keys with glob characters

/**
 * Codex reads `*`, `?` and `[` in a filesystem key as a glob, so a literal key such as
 * "/Vault/Notes [old]" silently protects nothing (checked with Codex 0.172.0). Such paths are
 * written as a scoped glob under the nearest ancestor without those characters, with each special
 * character escaped as a one-character class ("[[]").
 */
const GLOB_SPECIAL = /[*?[\]{}]/;
const GLOB_SPECIAL_G = /[*?[\]{}\\]/g;

export function needsGlobKey(nativePath: string, env: PathEnv): boolean {
  const s = env.platform === "win32" ? nativePath.replace(/\\/g, "/") : nativePath;
  return GLOB_SPECIAL.test(s);
}

export function escapeGlobSegment(seg: string): string {
  return seg.replace(GLOB_SPECIAL_G, (c) => `[${c}]`);
}

/** Native form of a normalised absolute path ("c:/a/b" → "C:\a\b" on Windows). */
export function toNative(norm: string, env: PathEnv): string {
  if (env.platform !== "win32") return norm;
  return norm.replace(/^([a-z]):/, (_m, d: string) => d.toUpperCase() + ":").replace(/\//g, "\\");
}

/** Split a path into (clean ancestor, escaped relative glob). */
export function globKeyOf(nativePath: string, env: PathEnv): { root: string; rel: string } {
  const norm = normalizePath(nativePath, env);
  const segs = segmentsOf(norm);
  let cut = 1; // always keep the root segment
  while (cut < segs.length && !GLOB_SPECIAL.test(segs[cut])) cut++;
  const rootSegs = segs.slice(0, cut);
  const rootNorm = rootSegs[0] === "" ? "/" + rootSegs.slice(1).join("/") : rootSegs[0] + "/" + rootSegs.slice(1).join("/");
  const rel = segs.slice(cut).map(escapeGlobSegment).join("/");
  const r = rootNorm.replace(/\/$/, "") || "/";
  return { root: toNative(/^[a-z]:$/.test(r) ? r + "/" : r, env), rel };
}

// ---------------------------------------------------------------------------
// The profile

export interface ProfileSpec {
  env: PathEnv;
  base: ":read-only" | ":workspace";
  /** Real path of the working folder (the workspace root). */
  cwd: string;
  /** Real path of the vault. */
  vaultRoot: string;
  entries: readonly FsEntry[];
  /** Blocked patterns (relative to the vault). */
  patterns: readonly string[];
  network: boolean;
  fileDenyLimit?: number;
}

export type ProfileResult =
  | { ok: true; profile: Record<string, unknown>; kept: FsEntry[]; fileDenies: number }
  | { ok: false; error: "tooManyDenies"; count: number; limit: number }
  | { ok: false; error: "cwdBlocked"; entry: FsEntry };

export function buildProfile(spec: ProfileSpec): ProfileResult {
  const { env } = spec;
  const limit = spec.fileDenyLimit ?? DEFAULT_FILE_DENY_LIMIT;
  const { kept } = normalizeEntries(spec.entries, env);
  const cwdNorm = normalizePath(spec.cwd, env);
  for (const e of kept) {
    if (e.mode !== "deny") continue;
    const p = normalizePath(e.path, env);
    // Denying the workspace (or a folder above it) cannot hold: Codex reopens the more specific root.
    if (e.isDir ? isUnder(cwdNorm, p, env) : cmpKey(cwdNorm, env) === cmpKey(p, env)) return { ok: false, error: "cwdBlocked", entry: e };
  }
  const fileDenies = kept.filter((e) => !e.isDir && e.mode === "deny").length;
  if (fileDenies > limit) return { ok: false, error: "tooManyDenies", count: fileDenies, limit };

  const filesystem: Record<string, unknown> = {};
  const scoped = (root: string): Record<string, string> => {
    const cur = filesystem[root];
    if (cur && typeof cur === "object") return cur as Record<string, string>;
    const next: Record<string, string> = {};
    if (typeof cur === "string") next["."] = cur;
    filesystem[root] = next;
    return next;
  };
  for (const e of kept) {
    if (!needsGlobKey(e.path, env)) {
      const key = toNative(normalizePath(e.path, env), env);
      if (filesystem[key] && typeof filesystem[key] === "object") (filesystem[key] as Record<string, string>)["."] = e.mode;
      else filesystem[key] = e.mode;
      continue;
    }
    const { root, rel } = globKeyOf(e.path, env);
    const map = scoped(root);
    map[rel] = e.mode;
    if (e.isDir) map[`${rel}/**`] = e.mode;
  }
  // Patterns: unanchored ones apply in the workspace too; every pattern is rooted at the vault.
  const vaultNorm = normalizePath(spec.vaultRoot, env);
  const vaultKey = needsGlobKey(spec.vaultRoot, env) ? globKeyOf(spec.vaultRoot, env) : { root: toNative(vaultNorm, env), rel: "" };
  for (const raw of spec.patterns) {
    const globs = patternToGlobs(raw);
    if (globs.length === 0) continue;
    const unanchored = globs[0].startsWith("**/");
    for (const g of globs) {
      const vmap = scoped(vaultKey.root);
      vmap[vaultKey.rel ? `${vaultKey.rel}/${g}` : g] = "deny";
      if (unanchored && cmpKey(vaultNorm, env) !== cmpKey(cwdNorm, env)) scoped(":workspace_roots")[g] = "deny";
    }
  }
  const profile: Record<string, unknown> = { extends: spec.base, filesystem };
  if (spec.network) profile.network = { enabled: true };
  return { ok: true, profile, kept, fileDenies };
}

/** The `config` overrides for thread/start, thread/resume and thread/fork. */
export function threadConfig(profile: Record<string, unknown>, extra: { webSearch?: "disabled" | "cached" | "live" | null; disableMcp?: readonly string[] } = {}): Record<string, unknown> {
  const config: Record<string, unknown> = { default_permissions: PROFILE_ID, [`permissions.${PROFILE_ID}`]: profile };
  if (extra.webSearch) config.web_search = extra.webSearch;
  for (const name of extra.disableMcp ?? []) {
    // dotted keys are split by Codex; a name that cannot be expressed as one key is turned off as a table
    if (/^[A-Za-z0-9_-]+$/.test(name)) config[`mcp_servers.${name}.enabled`] = false;
    else {
      const servers = (config.mcp_servers ??= {}) as Record<string, unknown>;
      servers[name] = { enabled: false };
    }
  }
  return config;
}

/** The response's activePermissionProfile must be ours, or nothing runs (spec 7.2 "仕組みの確認"). */
export function isOurProfile(active: unknown, base: string): boolean {
  if (!active || typeof active !== "object") return false;
  const a = active as { id?: unknown; extends?: unknown };
  return a.id === PROFILE_ID && a.extends === base;
}

// ---------------------------------------------------------------------------
// The approval-stage guard (spec 7.1 "保護パスの照合")

export interface GuardHit {
  entry: GuardEntry;
  /** The text that matched, for the record. */
  match: string;
}

/**
 * Matches approval requests against protected paths that the sandbox alone cannot keep safe
 * (read-only paths, which an approved escalated command can still write).
 *
 * - File paths: a path trie, O(depth) per path.
 * - Command text: one Aho–Corasick automaton over every absolute form and every relative form
 *   (relative to the working folder and to the vault), run once over all normalised variants of
 *   the command: O(|command| + Σ|needles| + matches), independent of the number of entries.
 *   Claude Note CLI ran String.includes for every entry and every variant (O(E · V · |command|)).
 *
 * This is a safety net, not a guarantee: a command that never names the path (cd .git; …) is not seen.
 */
export class Guard {
  private readonly trie: PathTrie<GuardEntry>;
  private readonly ac: AhoCorasick<{ entry: GuardEntry; relative: boolean }>;
  private readonly home: string | null;
  private readonly codexHome: string | null;
  constructor(
    private readonly entries: readonly GuardEntry[],
    private readonly env: PathEnv,
    opts: { cwd: string; vaultRoot: string; home?: string | null; codexHome?: string | null },
  ) {
    this.trie = new PathTrie(env);
    for (const e of entries) this.trie.insert(e.path, e, e.isDir);
    this.home = opts.home ? normalizePath(opts.home, env).replace(/\/$/, "") : null;
    this.codexHome = opts.codexHome ? normalizePath(opts.codexHome, env).replace(/\/$/, "") : null;
    const needles: Array<[string, { entry: GuardEntry; relative: boolean }]> = [];
    const roots = [...new Set([normalizePath(opts.cwd, env), normalizePath(opts.vaultRoot, env)])];
    for (const e of entries) {
      const abs = normalizePath(e.path, env);
      needles.push([cmpKey(abs, env), { entry: e, relative: false }]);
      for (const r of roots) {
        const rel = relativeTo(abs, r, env);
        if (rel) needles.push([cmpKey(rel, env), { entry: e, relative: true }]);
      }
    }
    this.ac = new AhoCorasick(needles);
  }

  get size(): number {
    return this.entries.length;
  }

  /** A protected entry covering any of the (absolute) candidate paths. */
  matchPaths(candidates: readonly string[]): GuardHit | null {
    for (const c of candidates) {
      const e = this.trie.lookup(c);
      if (e) return { entry: e, match: c };
    }
    return null;
  }

  /** Normalised forms of a command: as written, without quotes and escapes, with ~ / $HOME / $CODEX_HOME expanded. */
  variants(command: string): string[] {
    const base = this.env.platform === "win32" ? command.replace(/\\/g, "/") : command;
    const forms = new Set<string>([base, base.replace(/['"]/g, ""), base.replace(/\\(.)/g, "$1").replace(/['"]/g, "")]);
    const expand = (s: string) => {
      let x = s;
      if (this.home) x = x.replace(/(^|[\s><=|;&(:`'"])~(?=\/|$|[\s'"])/g, `$1${this.home}`).replace(/\$\{?HOME\}?(?=\/|$|[\s'"])/g, this.home);
      if (this.codexHome) x = x.replace(/\$\{?CODEX_HOME\}?(?=\/|$|[\s'"])/g, this.codexHome);
      return x;
    };
    for (const f of [...forms]) forms.add(expand(f));
    // collapse "//", "/./" and "segment/.." so "/vault//.git/./config" and "/vault/.git/x/../config"
    // still match. Textual only (a symlinked segment would resolve elsewhere), and only ever an added
    // form: it can make the check decline more, never less.
    const collapseDots = (s: string) => {
      let cur = s.replace(/\/\.(?=\/|$|[\s'"])/g, "").replace(/\/{2,}/g, "/");
      for (let prev = ""; prev !== cur; ) {
        prev = cur;
        cur = cur.replace(/(^|[\s><=|;&(:`'"]|\/)(?!\.\.(?:\/|$))[^\s/'"`;&|()<>]+?\/\.\.(?=\/|$|[\s'"])/g, "$1").replace(/\/{2,}/g, "/");
      }
      return cur;
    };
    for (const f of [...forms]) forms.add(collapseDots(f));
    return [...forms].map((f) => cmpKey(f, this.env));
  }

  matchCommand(command: string, cwd?: string | null): GuardHit | null {
    if (cwd) {
      const inside = this.trie.lookup(cwd);
      if (inside) return { entry: inside, match: cwd };
    }
    if (this.entries.length === 0 || !command) return null;
    const hay = this.variants(command).join("\n");
    let hit: GuardHit | null = null;
    this.ac.search(hay, (start, end, v) => {
      // Boundaries: an absolute needle must be a whole path or a prefix of one;
      // a relative needle must also start at a word or path boundary.
      const after = end < hay.length ? hay[end] : "\n";
      if (!AFTER_OK.test(after)) return false;
      if (v.relative) {
        const before = start > 0 ? hay[start - 1] : "\n";
        if (!BEFORE_OK.test(before)) return false;
      }
      hit = { entry: v.entry, match: hay.slice(start, end) };
      return true;
    });
    return hit;
  }
}

const AFTER_OK = /[\s/'"`;&|)<>=:$,]/;
const BEFORE_OK = /[\s/'"`;&|(<>=:$,]/;

// ---------------------------------------------------------------------------

/** Aho–Corasick multi-pattern matcher. Build O(Σ|p| · σ_used), search O(|text| + matches). */
export class AhoCorasick<V> {
  private readonly next: Array<Map<string, number>> = [new Map<string, number>()];
  private readonly fail: number[] = [0];
  private readonly out: Array<Array<{ len: number; value: V }>> = [[]];
  /** The nearest proper suffix state that ends a needle (dictionary link), or -1. */
  private readonly dict: number[] = [-1];

  constructor(needles: Iterable<[string, V]>) {
    for (const [needle, value] of needles) {
      if (!needle) continue;
      let s = 0;
      for (const ch of needle) {
        let n = this.next[s].get(ch);
        if (n === undefined) {
          n = this.next.length;
          this.next.push(new Map());
          this.fail.push(0);
          this.out.push([]);
          this.dict.push(-1);
          this.next[s].set(ch, n);
        }
        s = n;
      }
      this.out[s].push({ len: [...needle].length, value });
    }
    // BFS for failure and dictionary links
    const queue: number[] = [];
    for (const n of this.next[0].values()) queue.push(n);
    for (let qi = 0; qi < queue.length; qi++) {
      const s = queue[qi];
      for (const [ch, n] of this.next[s]) {
        let f = this.fail[s];
        while (f !== 0 && !this.next[f].has(ch)) f = this.fail[f];
        const g = this.next[f].get(ch);
        this.fail[n] = g !== undefined && g !== n ? g : 0;
        this.dict[n] = this.out[this.fail[n]].length > 0 ? this.fail[n] : this.dict[this.fail[n]];
        queue.push(n);
      }
    }
  }

  /**
   * Calls onMatch(start, end, value) for every occurrence (indices into `text` in UTF-16 units)
   * until it returns true.
   */
  search(text: string, onMatch: (start: number, end: number, value: V) => boolean): void {
    let s = 0;
    // positions of code points, to turn needle lengths (in code points) into string offsets
    const starts: number[] = [];
    let i = 0;
    for (const ch of text) {
      starts.push(i);
      const end = i + ch.length;
      while (s !== 0 && !this.next[s].has(ch)) s = this.fail[s];
      s = this.next[s].get(ch) ?? 0;
      for (let k = s; k !== -1 && k !== 0; k = this.dict[k]) {
        for (const o of this.out[k]) {
          const cpIndex = starts.length - o.len;
          if (cpIndex >= 0 && onMatch(starts[cpIndex], end, o.value)) return;
        }
        if (this.out[k].length === 0 && this.dict[k] === -1) break;
      }
      i = end;
    }
  }
}

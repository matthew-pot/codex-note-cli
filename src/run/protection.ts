/**
 * Builds the run's protection from settings and the vault (spec 7.2): resolves real paths and
 * existence (rules 1 and 2), then hands everything to the pure builder in core/protect.ts.
 */
import { promises as fsp } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { FsEntry, FsMode, Guard, GuardEntry, ProfileResult, ProtectReason, buildProfile, foldBlockedNotes } from "../core/protect";
import { PathEnv, PathTrie, cmpKey, normalizePath, relativeTo } from "../core/paths";
import { normFolder } from "../core/context";

export const DEFAULT_SECRETS = ["~/.ssh", "~/.gnupg", "~/.aws", "~/.config/gh", "~/.netrc", "~/.claude"];
const RESOLVE_CONCURRENCY = 32;

export interface ProtectionInput {
  env: PathEnv;
  vaultRoot: string;
  configDir: string;
  cwd: string;
  home: string;
  codexHome: string;
  sessionNote: string | null;
  blockedFolders: readonly string[];
  /** Vault-relative paths of every Markdown note, and of those with a blocked tag. */
  allNotes: readonly string[];
  taggedNotes: readonly string[];
  patterns: readonly string[];
  secrets: readonly string[];
  allowConfigRead: boolean;
  base: ":read-only" | ":workspace";
  network: boolean;
  fileDenyLimit?: number;
}

export interface RunProtection {
  env: PathEnv;
  result: ProfileResult;
  guard: Guard;
  /** Denied paths (for excluding links from the context). */
  denied: PathTrie<FsEntry>;
  vaultReal: string;
  cwdReal: string;
  blockedFolderAbs: string[];
}

/** realpath, or null when the path does not exist. */
export async function realIfExists(p: string): Promise<{ real: string; isDir: boolean } | null> {
  try {
    const real = await fsp.realpath(p);
    const st = await fsp.stat(real);
    return { real, isDir: st.isDirectory() };
  } catch {
    return null;
  }
}

/** realpath of the path, or of its nearest existing ancestor joined with the rest. */
export async function realOrParent(p: string): Promise<string> {
  try {
    return await fsp.realpath(p);
  } catch {
    const parent = resolve(p, "..");
    if (parent === p) return p;
    const rp = await realOrParent(parent);
    return resolve(rp, p.slice(parent.length).replace(/^[\\/]/, ""));
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
  });
  await Promise.all(workers);
  return out;
}

export function expandHome(p: string, home: string): string {
  const s = p.trim();
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return join(home, s.slice(2));
  return s;
}

export async function buildRunProtection(i: ProtectionInput): Promise<RunProtection> {
  const env = i.env;
  const vaultReal = (await realIfExists(i.vaultRoot))?.real ?? i.vaultRoot;
  const cwdReal = (await realIfExists(i.cwd))?.real ?? i.cwd;

  // Fold tag-blocked notes into folders (rule 4). Folders containing the working folder are kept.
  const keep = new Set<string>([""]);
  const cwdRel = relativeTo(cwdReal, vaultReal, env) ?? relativeTo(i.cwd, i.vaultRoot, env);
  if (cwdRel !== null && cwdRel !== "") {
    const segs = cwdRel.split("/");
    for (let k = 1; k <= segs.length; k++) keep.add(segs.slice(0, k).join("/"));
  }
  const folded = foldBlockedNotes(i.allNotes, new Set(i.taggedNotes), keep);

  const raw: Array<{ path: string; mode: FsMode; reason: ProtectReason; dir?: boolean }> = [];
  const blockedFolderAbs: string[] = [];
  for (const f of i.blockedFolders) {
    const rel = normFolder(f);
    if (!rel) continue;
    const abs = join(i.vaultRoot, rel);
    blockedFolderAbs.push(abs);
    raw.push({ path: abs, mode: "deny", reason: "blockedFolder", dir: true });
  }
  for (const rel of folded.folders) raw.push({ path: join(i.vaultRoot, rel), mode: "deny", reason: "blockedTag", dir: true });
  for (const rel of folded.files) raw.push({ path: join(i.vaultRoot, rel), mode: "deny", reason: "blockedTag", dir: false });
  const configDirs = [...new Set([join(i.vaultRoot, i.configDir), join(i.vaultRoot, ".obsidian")])];
  // The configuration folder holds other plugins' code, which Obsidian runs outside any sandbox, and
  // their keys. Reading it is denied unless the user allows it; writing it is never allowed. Codex's
  // ":workspace" profile protects .git, .codex and .agents by itself, but not this folder and not
  // .mcp.json (checked with Codex 0.172.0), so both are made read-only here: without these entries
  // a vault used as the working folder could have its plugins rewritten with no approval at all.
  for (const d of configDirs) raw.push({ path: d, mode: i.allowConfigRead ? "read" : "deny", reason: "configDir", dir: true });
  for (const root of new Set([i.cwd, i.vaultRoot])) raw.push({ path: join(root, ".mcp.json"), mode: "read", reason: "mcpConfig", dir: false });
  if (i.sessionNote) raw.push({ path: i.sessionNote, mode: "deny", reason: "sessionNote", dir: false });
  raw.push({ path: join(i.codexHome, "auth.json"), mode: "deny", reason: "credentials", dir: false });
  for (const s of i.secrets) {
    const p = expandHome(s, i.home);
    if (p && isAbsolute(p)) raw.push({ path: p, mode: "deny", reason: "secret" });
  }

  // Rules 1 and 2: real, existing paths only.
  const resolved = await mapLimit(raw, RESOLVE_CONCURRENCY, async (r) => ({ r, hit: await realIfExists(r.path) }));
  const entries: FsEntry[] = [];
  for (const { r, hit } of resolved) if (hit) entries.push({ path: hit.real, mode: r.mode, isDir: hit.isDir, reason: r.reason });

  const result = buildProfile({ env, base: i.base, cwd: cwdReal, vaultRoot: vaultReal, entries, patterns: i.patterns, network: i.network, fileDenyLimit: i.fileDenyLimit });

  // Approval-stage guard (spec 7.1). It covers
  // - what the profile denies (blocked folders and notes, the session note, credentials, secrets):
  //   the sandbox already refuses these, but a request that names one is declined before a card is
  //   shown, and the check does not depend on a sandbox that has only been verified on Linux;
  // - read-only paths that an approved command could still change (.git/hooks, Codex's own
  //   settings, the vault's configuration folder).
  // Paths are added both as given and resolved, because a request may name either form.
  const guardEntries: GuardEntry[] = [
    ...entries.filter((e) => e.mode === "deny").map((e) => ({ path: e.path, isDir: e.isDir, reason: e.reason })),
    ...blockedFolderAbs.map((p) => ({ path: p, isDir: true, reason: "blockedFolder" as const })),
  ];
  if (i.sessionNote) {
    guardEntries.push({ path: i.sessionNote, isDir: false, reason: "sessionNote" });
    guardEntries.push({ path: await realOrParent(i.sessionNote), isDir: false, reason: "sessionNote" });
  }
  for (const root of new Set([cwdReal, vaultReal, i.cwd, i.vaultRoot])) {
    guardEntries.push(
      { path: join(root, ".git", "hooks"), isDir: true, reason: "gitHooks" },
      { path: join(root, ".git", "config"), isDir: false, reason: "gitConfig" },
      { path: join(root, ".codex"), isDir: true, reason: "projectCodex" },
      { path: join(root, ".agents"), isDir: true, reason: "agentsDir" },
      { path: join(root, ".mcp.json"), isDir: false, reason: "mcpConfig" },
    );
  }
  const codexHomeReal = (await realIfExists(i.codexHome))?.real ?? null;
  for (const h of new Set([i.codexHome, codexHomeReal].filter((x): x is string => !!x))) guardEntries.push({ path: h, isDir: true, reason: "codexHome" });
  // The configuration folder is never to be written (other plugins' code and keys live there),
  // whether or not reading it is allowed.
  for (const d of configDirs) {
    guardEntries.push({ path: d, isDir: true, reason: "configDir" });
    const real = await realIfExists(d);
    if (real) guardEntries.push({ path: real.real, isDir: true, reason: "configDir" });
  }
  const guard = new Guard(dedupeGuard(guardEntries, env), env, { cwd: cwdReal, vaultRoot: vaultReal, home: i.home, codexHome: i.codexHome });

  const denied = new PathTrie<FsEntry>(env);
  if (result.ok) for (const e of result.kept) if (e.mode === "deny") denied.insert(e.path, e, e.isDir);
  return { env, result, guard, denied, vaultReal, cwdReal, blockedFolderAbs };
}

function dedupeGuard(entries: GuardEntry[], env: PathEnv): GuardEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    const k = `${cmpKey(normalizePath(e.path, env), env)}|${e.isDir}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

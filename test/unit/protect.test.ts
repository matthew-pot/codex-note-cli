import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockedTags, PathTrie, cmpKey, defaultPathEnv, isTagBlocked, isUnder, matchesPattern, normalizePath, patternToGlobs, relativeTo, segmentsOf } from "../../src/core/paths";
import { AhoCorasick, FsEntry, Guard, buildProfile, escapeGlobSegment, foldBlockedNotes, globKeyOf, isOurProfile, needsGlobKey, normalizeEntries, threadConfig } from "../../src/core/protect";
import { oracle, rng } from "./_util";

const LINUX = defaultPathEnv("linux");
const MAC = defaultPathEnv("darwin");
const WIN = defaultPathEnv("win32");

// ---------------------------------------------------------------------------
test("normalizePath: POSIX, Windows drives, UNC and namespace prefixes", () => {
  const cases: Array<[string, any, string]> = [
    ["/a/./b//c/", LINUX, "/a/b/c"],
    ["/../..", LINUX, "/"],
    ["/", LINUX, "/"],
    ["", LINUX, "."],
    ["a/../../b", LINUX, "../b"],
    ["c:x/y", LINUX, "c:x/y"], // a colon is an ordinary character on POSIX
    ["C:\\Users\\A\\..\\B", WIN, "c:/Users/B"],
    ["C:\\", WIN, "c:/"],
    ["c:/..", WIN, "c:/"],
    ["\\\\srv\\share\\x\\..\\y", WIN, "//srv/share/y"],
    ["\\\\srv\\share\\..\\..", WIN, "//srv/share"],
    ["\\\\?\\C:\\long\\path", WIN, "c:/long/path"],
    ["\\\\?\\UNC\\srv\\share\\d", WIN, "//srv/share/d"],
  ];
  for (const [p, env, want] of cases) assert.equal(normalizePath(p, env), want, p);
  // same as Claude Note CLI wherever the old code was right
  const r = rng(9);
  const segs = ["a", "b", ".", "..", "", "Ü", "x y"];
  for (let i = 0; i < 3000; i++) {
    const env = r.pick([LINUX, MAC, WIN]);
    const sep = env === WIN ? r.pick(["/", "\\"]) : "/";
    const parts = Array.from({ length: r.int(6) }, () => r.pick(segs));
    const lead = env === WIN ? r.pick(["", "/", "C:", "d:/"]) : r.pick(["", "/"]);
    const p = lead + parts.join(sep);
    if (env === WIN && /^[\\/]{2}/.test(p)) continue; // UNC: the old code lost the server
    assert.equal(normalizePath(p, env), oracle.normalizePath(p, env), p);
  }
});

test("segmentsOf / isUnder / relativeTo at roots", () => {
  assert.deepEqual(segmentsOf("/"), [""]);
  assert.deepEqual(segmentsOf("/a/b"), ["", "a", "b"]);
  assert.deepEqual(segmentsOf("c:/"), ["c:"]);
  assert.deepEqual(segmentsOf("//srv/share/a"), ["//srv/share", "a"]);
  assert.ok(isUnder("/a", "/", LINUX));
  assert.ok(isUnder("/", "/", LINUX));
  assert.ok(isUnder("/a/b", "/a", LINUX));
  assert.ok(!isUnder("/ab", "/a", LINUX));
  assert.ok(isUnder("/A/b", "/a", MAC));
  assert.ok(!isUnder("/A/b", "/a", LINUX));
  assert.ok(isUnder("c:/x", "c:/", WIN));
  assert.ok(isUnder("//srv/share/x", "//srv/share", WIN));
  assert.ok(!isUnder("//srv/share2", "//srv/share", WIN));
  assert.equal(relativeTo("/v/a/b", "/v", LINUX), "a/b");
  assert.equal(relativeTo("/v", "/v", LINUX), "");
  assert.equal(relativeTo("/x", "/", LINUX), "x");
  assert.equal(relativeTo("/w", "/v", LINUX), null);
  assert.equal(relativeTo("C:\\V\\a", "c:/v", WIN), "a");
});

// ---------------------------------------------------------------------------
test("matchesPattern agrees with Claude Note CLI 0.5.1", () => {
  const pats = ["", "#c", "*.md", "secret", "secret/", "/secret", "a/b", "a/**/c", "**/x", "x/**", "?.txt", "a\\*b", "[x]", "dir/*.md", "*", "**", "Priv*/", " spaced ", "a+b", "(x)"];
  const paths = ["secret", "secret/x.md", "a/secret", "a/secret/b", "a/b", "a/b/c", "a/x/y/c", "x", "x/y", "1.txt", "12.txt", "a*b", "[x]", "x", "dir/n.md", "dir/sub/n.md", "Private/n", "private", "spaced", "a+b", "(x)", "/secret", "a\\secret"];
  for (const env of [LINUX, MAC]) for (const p of pats) for (const q of paths) assert.equal(matchesPattern(q, p, env), oracle.matchesPattern(q, p, env), `${p} ~ ${q}`);
});

test("patternToGlobs mirrors the reach of matchesPattern", () => {
  assert.deepEqual(patternToGlobs("secret"), ["**/secret", "**/secret/**"]);
  assert.deepEqual(patternToGlobs("/secret"), ["secret", "secret/**"]);
  assert.deepEqual(patternToGlobs("a/b/"), ["a/b/**"]);
  assert.deepEqual(patternToGlobs("dir/"), ["**/dir/**"]);
  for (const bad of ["", "   ", "#x", "/", "a/../b", "./a", "a//b"]) assert.deepEqual(patternToGlobs(bad), [], bad);
});

test("BlockedTags agrees with isTagBlocked of 0.5.1, nested tags included", () => {
  const r = rng(3);
  const pool = ["#a", "a", "#a/b", "a/b/c", "#A", "#ab", "#b/a", "#", "", "#日本/語", "日本"];
  for (let i = 0; i < 4000; i++) {
    const tags = Array.from({ length: r.int(4) }, () => r.pick(pool));
    const blocked = Array.from({ length: r.int(3) }, () => r.pick(pool));
    assert.equal(isTagBlocked(tags, blocked), oracle.isTagBlocked(tags, blocked), JSON.stringify({ tags, blocked }));
  }
  const b = new BlockedTags([" #Secret "]);
  assert.ok(b.matches("#secret/work"));
  assert.ok(!b.matches("#secretive"));
  assert.ok(!new BlockedTags([]).any(["#x"]));
});

// ---------------------------------------------------------------------------
test("PathTrie: subtree vs exact entries, nearest ancestor", () => {
  const t = new PathTrie<string>(MAC);
  t.insert("/v/dir", "D", true);
  t.insert("/v/file.md", "F", false);
  t.insert("/v/dir/inner", "I", true);
  assert.equal(t.lookup("/v/dir"), "D");
  assert.equal(t.lookup("/V/DIR/inner/x"), "I"); // the nearest subtree wins, case-insensitive
  assert.equal(t.lookup("/v/dir/other"), "D");
  assert.equal(t.ancestorOf("/v/dir/inner/x"), "I");
  assert.equal(t.ancestorOf("/v/dir/inner"), "D");
  t.insert("/v/dir/inner/exact.md", "E", false);
  assert.equal(t.lookup("/v/dir/inner/exact.md"), "E"); // an exact file entry is the most specific
  assert.equal(t.lookup("/v/file.md"), "F");
  assert.equal(t.lookup("/v/file.md/x"), null); // a file entry does not cover "children"
  assert.equal(t.lookup("/v"), null);
  assert.equal(t.lookup("/v/dir2"), null);
  assert.equal(t.ancestorOf("/v/dir"), null);
  assert.equal(t.ancestorOf("/v/dir/a"), "D");
  const root = new PathTrie<string>(LINUX);
  root.insert("/", "R", true);
  assert.equal(root.lookup("/anything/at/all"), "R");
});

// ---------------------------------------------------------------------------
function foldRef(all: string[], blocked: Set<string>, keep: Set<string>) {
  const folderOf = (p: string) => p.split("/").slice(0, -1);
  const ok = (f: string) => {
    if (f === "" || keep.has(f)) return false;
    const under = all.filter((p) => p.startsWith(f + "/"));
    return under.length >= 2 && under.every((p) => blocked.has(p));
  };
  const folders = new Set<string>();
  const files: string[] = [];
  for (const p of blocked) {
    const segs = folderOf(p);
    let hit: string | null = null;
    for (let i = 1; i <= segs.length; i++) {
      const f = segs.slice(0, i).join("/");
      if (ok(f)) {
        hit = f;
        break;
      }
    }
    if (hit) folders.add(hit);
    else files.push(p);
  }
  return { folders: [...folders].sort(), files: files.sort() };
}

test("foldBlockedNotes equals a brute-force reference", () => {
  for (let seed = 1; seed <= 3000; seed++) {
    const r = rng(seed);
    const names = ["a", "b", "c"];
    const all = new Set<string>();
    for (let i = r.int(14); i > 0; i--) {
      const depth = r.int(4);
      const segs = Array.from({ length: depth }, () => r.pick(names));
      all.add([...segs, `n${r.int(3)}.md`].join("/"));
    }
    const allArr = [...all];
    const blocked = new Set(allArr.filter(() => r.chance(0.6)));
    const keep = new Set([""]);
    if (r.chance(0.5)) keep.add(r.pick(["a", "a/b", "b"]));
    assert.deepEqual(foldBlockedNotes(allArr, blocked, keep), foldRef(allArr, blocked, keep), `seed ${seed}`);
  }
  assert.deepEqual(foldBlockedNotes(["x.md"], new Set(), new Set([""])), { folders: [], files: [] });
  // one note in a folder: no saving, stays a file entry
  assert.deepEqual(foldBlockedNotes(["d/x.md", "y.md"], new Set(["d/x.md"]), new Set([""])), { folders: [], files: ["d/x.md"] });
  // the whole vault blocked: the root is never folded
  assert.deepEqual(foldBlockedNotes(["x.md", "y.md"], new Set(["x.md", "y.md"]), new Set([""])), { folders: [], files: ["x.md", "y.md"] });
});

// ---------------------------------------------------------------------------
const E = (path: string, mode: FsEntry["mode"], isDir = false, reason: FsEntry["reason"] = "secret"): FsEntry => ({ path, mode, isDir, reason });

function normRef(entries: FsEntry[], env: any) {
  const key = (p: string) => cmpKey(normalizePath(p, env), env);
  const rank = { read: 0, write: 1, deny: 2 } as const;
  const best = new Map<string, FsEntry>();
  for (const e of entries) {
    const k = key(e.path);
    const prev = best.get(k);
    if (!prev || rank[e.mode] > rank[prev.mode]) best.set(k, { ...e, isDir: e.isDir || (prev?.isDir ?? false) });
    else if (e.isDir) best.set(k, { ...prev, isDir: true });
  }
  const vals = [...best.values()];
  return vals
    .filter((e) => !vals.some((d) => d.mode === "deny" && d.isDir && key(d.path) !== key(e.path) && isUnder(key(e.path), key(d.path), env)))
    .map((e) => `${key(e.path)}|${e.mode}|${e.isDir}`)
    .sort();
}

test("normalizeEntries equals the O(N²) reference", () => {
  for (let seed = 1; seed <= 3000; seed++) {
    const r = rng(seed);
    const env = r.pick([LINUX, MAC]);
    const entries = Array.from({ length: r.int(10) }, () => {
      const p = "/" + Array.from({ length: 1 + r.int(3) }, () => r.pick(["v", "V", "x", "y"])).join("/");
      return E(p, r.pick(["deny", "read", "write"] as const), r.chance(0.6));
    });
    const got = normalizeEntries(entries, env).kept.map((e) => `${cmpKey(normalizePath(e.path, env), env)}|${e.mode}|${e.isDir}`).sort();
    assert.deepEqual(got, normRef(entries, env), `seed ${seed} ${JSON.stringify(entries)}`);
  }
});

// ---------------------------------------------------------------------------
test("buildProfile: basic shape, workspace roots, network", () => {
  const res = buildProfile({
    env: LINUX,
    base: ":workspace",
    cwd: "/w",
    vaultRoot: "/v",
    entries: [E("/v", "read", true, "configDir"), E("/v/.obsidian", "deny", true, "configDir"), E("/v/.obsidian/x", "write", false), E("/v/n.md", "deny")],
    patterns: ["secret", "/anch/", "#c", ""],
    network: true,
  });
  assert.ok(res.ok);
  if (!res.ok) return;
  const fs = res.profile.filesystem as any;
  assert.equal(res.profile.extends, ":workspace");
  assert.deepEqual(res.profile.network, { enabled: true });
  assert.equal(fs["/v/.obsidian"], "deny");
  assert.equal(fs["/v/.obsidian/x"], undefined); // reopening inside a denied folder is dropped
  assert.equal(fs["/v/n.md"], "deny");
  // "/v" had a plain mode and then received pattern globs: it becomes a scoped map
  assert.deepEqual(fs["/v"], { ".": "read", "**/secret": "deny", "**/secret/**": "deny", "anch/**": "deny" });
  assert.deepEqual(fs[":workspace_roots"], { "**/secret": "deny", "**/secret/**": "deny" });
  assert.equal(res.fileDenies, 1);
});

test("buildProfile: cwd inside a denied folder, or equal to a denied file, is refused", () => {
  const base = { env: LINUX, base: ":read-only" as const, vaultRoot: "/v", patterns: [], network: false };
  const r1 = buildProfile({ ...base, cwd: "/v/sub/deep", entries: [E("/v/sub", "deny", true)] });
  assert.equal(!r1.ok && r1.error, "cwdBlocked");
  const r2 = buildProfile({ ...base, cwd: "/v", entries: [E("/v", "deny", true)] });
  assert.equal(!r2.ok && r2.error, "cwdBlocked");
  const r3 = buildProfile({ ...base, cwd: "/v/subdir", entries: [E("/v/sub", "deny", true)] }); // sibling prefix
  assert.ok(r3.ok);
  const r4 = buildProfile({ ...base, env: MAC, cwd: "/V/Sub", entries: [E("/v/sub", "deny", true)] });
  assert.equal(!r4.ok && r4.error, "cwdBlocked");
});

test("buildProfile: the file-deny limit counts only surviving file entries", () => {
  const files = (n: number, dir = "/v/d") => Array.from({ length: n }, (_x, i) => E(`${dir}/f${i}.md`, "deny"));
  const base = { env: LINUX, base: ":read-only" as const, cwd: "/w", vaultRoot: "/v", patterns: [], network: false };
  assert.ok(buildProfile({ ...base, entries: files(100) }).ok);
  const over = buildProfile({ ...base, entries: files(101) });
  assert.deepEqual(over.ok ? null : over, { ok: false, error: "tooManyDenies", count: 101, limit: 100 });
  // the same 101 files under a denied folder are dropped first
  assert.ok(buildProfile({ ...base, entries: [...files(101), E("/v/d", "deny", true)] }).ok);
  // duplicates count once
  assert.ok(buildProfile({ ...base, entries: [...files(100), ...files(100)] }).ok);
  assert.ok(buildProfile({ ...base, fileDenyLimit: 0, entries: [] }).ok);
  assert.ok(!buildProfile({ ...base, fileDenyLimit: 0, entries: files(1) }).ok);
});

test("glob-special paths become escaped scoped globs", () => {
  assert.ok(needsGlobKey("/v/a [x]", LINUX));
  assert.ok(needsGlobKey("/v/a*b", LINUX));
  assert.ok(needsGlobKey("/v/{x}", LINUX));
  assert.ok(!needsGlobKey("/v/plain (1)", LINUX));
  assert.ok(!needsGlobKey("C:\\v\\x", WIN)); // backslashes are separators on Windows
  assert.equal(escapeGlobSegment("a[b]*?{c}\\"), "a[[]b[]][*][?][{]c[}][\\]");
  assert.deepEqual(globKeyOf("/v/Notes [old]/x*.md", LINUX), { root: "/v", rel: "Notes [[]old[]]/x[*].md" });
  assert.deepEqual(globKeyOf("/[x]", LINUX), { root: "/", rel: "[[]x[]]" });
  assert.deepEqual(globKeyOf("C:\\[x]\\y", WIN), { root: "C:\\", rel: "[[]x[]]/y" });
  assert.deepEqual(globKeyOf("C:\\Vault\\a?", WIN), { root: "C:\\Vault", rel: "a[?]" });
  const res = buildProfile({ env: LINUX, base: ":read-only", cwd: "/w", vaultRoot: "/v", entries: [E("/v/D [1]", "deny", true), E("/v/f*.md", "deny"), E("/v", "read", true)], patterns: [], network: false });
  assert.ok(res.ok);
  if (res.ok) assert.deepEqual((res.profile.filesystem as any)["/v"], { ".": "read", "D [[]1[]]": "deny", "D [[]1[]]/**": "deny", "f[*].md": "deny" });
  // a vault whose own path needs a glob key: patterns are placed relative to the clean ancestor
  const res2 = buildProfile({ env: LINUX, base: ":read-only", cwd: "/home/[v]", vaultRoot: "/home/[v]", entries: [], patterns: ["s"], network: false });
  assert.ok(res2.ok);
  if (res2.ok) assert.deepEqual((res2.profile.filesystem as any)["/home"], { "[[]v[]]/**/s": "deny", "[[]v[]]/**/s/**": "deny" });
});

test("Windows profile keys are native paths", () => {
  const res = buildProfile({ env: WIN, base: ":read-only", cwd: "C:\\W", vaultRoot: "C:\\V", entries: [E("c:/v/.obsidian", "deny", true)], patterns: [], network: false });
  assert.ok(res.ok);
  if (res.ok) assert.equal((res.profile.filesystem as any)["C:\\v\\.obsidian"], "deny");
  const unc = buildProfile({ env: WIN, base: ":read-only", cwd: "\\\\srv\\s\\w", vaultRoot: "\\\\srv\\s\\v", entries: [E("\\\\srv\\s\\v\\x", "deny", true)], patterns: [], network: false });
  assert.ok(unc.ok);
  if (unc.ok) assert.equal((unc.profile.filesystem as any)["\\\\srv\\s\\v\\x"], "deny");
});

test("threadConfig and isOurProfile", () => {
  const cfg = threadConfig({ extends: ":read-only" }, { webSearch: "disabled", disableMcp: ["ok_name-1", "has.dot", "has space"] });
  assert.equal(cfg.default_permissions, "cxnote");
  assert.deepEqual(cfg["permissions.cxnote"], { extends: ":read-only" });
  assert.equal(cfg.web_search, "disabled");
  assert.equal(cfg["mcp_servers.ok_name-1.enabled"], false);
  assert.deepEqual(cfg.mcp_servers, { "has.dot": { enabled: false }, "has space": { enabled: false } });
  assert.deepEqual(Object.keys(threadConfig({})), ["default_permissions", "permissions.cxnote"]);
  assert.ok(isOurProfile({ id: "cxnote", extends: ":workspace" }, ":workspace"));
  assert.ok(!isOurProfile({ id: "cxnote", extends: ":read-only" }, ":workspace"));
  assert.ok(!isOurProfile({ id: ":workspace" }, ":workspace"));
  assert.ok(!isOurProfile(null, ":workspace"));
  assert.ok(!isOurProfile("cxnote", ":workspace"));
});

// ---------------------------------------------------------------------------
test("AhoCorasick finds every occurrence (overlaps, suffix links, unicode)", () => {
  const r = rng(11);
  const alpha = ["a", "b", "ab", "é", "😀"];
  for (let iter = 0; iter < 1500; iter++) {
    const needles = Array.from({ length: 1 + r.int(5) }, () => Array.from({ length: 1 + r.int(3) }, () => r.pick(alpha)).join(""));
    const text = Array.from({ length: r.int(12) }, () => r.pick(alpha)).join("");
    const want = new Set<string>();
    needles.forEach((n, i) => {
      for (let p = text.indexOf(n); p !== -1; p = text.indexOf(n, p + 1)) {
        // only matches that start on a code point boundary count
        if (p > 0 && /[\uDC00-\uDFFF]/.test(text[p]) ) continue;
        want.add(`${p}:${p + n.length}:${i}`);
      }
    });
    const got = new Set<string>();
    new AhoCorasick(needles.map((n, i) => [n, i] as [string, number])).search(text, (s, e, v) => {
      got.add(`${s}:${e}:${v}`);
      return false;
    });
    assert.deepEqual([...got].sort(), [...want].sort(), JSON.stringify({ needles, text }));
  }
  // empty needles are ignored, early stop works
  let calls = 0;
  new AhoCorasick([["", 0], ["a", 1]]).search("aaa", () => ++calls === 2);
  assert.equal(calls, 2);
});

function guardFor(env = LINUX) {
  return new Guard(
    [
      { path: "/w/.git/hooks", isDir: true, reason: "gitHooks" },
      { path: "/w/.git/config", isDir: false, reason: "gitConfig" },
      { path: "/home/u/.codex", isDir: true, reason: "codexHome" },
      { path: "/v/.obsidian", isDir: true, reason: "configDir" },
    ],
    env,
    { cwd: "/w", vaultRoot: "/v", home: "/home/u", codexHome: "/home/u/.codex" },
  );
}

test("Guard.matchCommand: forms that name a protected path", () => {
  const g = guardFor();
  const hits = [
    "echo x > /w/.git/hooks/pre-commit",
    "cat .git/config",
    "cp a ./.git/config",
    "vim '.git/hooks/x'",
    'printf x >"/w/.git/config"',
    "rm -rf ~/.codex",
    "ls $HOME/.codex/sessions",
    "ls ${HOME}/.codex",
    "cat $CODEX_HOME/auth.json",
    "cat /w//.git/./config",
    "cd /w/.git/hooks",
    "x=.git/config;cat $x",
    "cat /v/.obsidian/plugins",
    "cat .obsidian/app.json", // relative to the vault
    "a&&cat .git/config",
    "(cat .git/config)",
    "cat \\.git/config",
    // ".." and "." that would otherwise split the protected path
    "cat /w/.git/x/../config",
    "cat /w/sub/../.git/hooks/pre-commit",
    "echo x > /w/.git/objects/../../.git/hooks/pre-commit",
    "cat /w/a/b/../../.git/config",
    "cat .git/x/../config",
    "cat .git/x/y/../../hooks/h",
    "cat /w/.git/hooks/.",
    "cat '/w/.git/x/../config'",
    "ls ~/.codex/x/..",
    "cat $HOME/y/../.codex/config.toml",
    // names the protected folder as written, even though ".." then leaves it: declined, the safe side
    "cat /w/.git/hooks/../../src/a.ts",
  ];
  for (const c of hits) assert.ok(g.matchCommand(c), c);
  const misses = [
    "cat .git/configure", // not a whole path
    "cat my.git/config", // relative needle must start at a boundary
    "cat /w/.git/hooksx",
    "ls ~user/.codex",
    "echo ~/.codexx",
    "echo safe",
    "",
    // ".." that leads away from the protected path, or is not a path step at all
    "cat /w/.git/../README.md",
    "cat ../other/file",
    "echo a..b/.gitx",
    "ls /w/src/.. /w/docs",
  ];
  for (const c of misses) assert.equal(g.matchCommand(c), null, c);
  // working folder inside a protected folder
  assert.ok(g.matchCommand("ls", "/w/.git/hooks/sub"));
  assert.equal(g.matchCommand("ls", "/w"), null);
});

test("Guard: case-insensitive file systems and Windows separators", () => {
  const mac = guardFor(MAC);
  assert.ok(mac.matchCommand("cat /W/.GIT/CONFIG"));
  assert.ok(mac.matchPaths(["/w/.Git/Hooks/x"]));
  assert.equal(guardFor(LINUX).matchCommand("cat /W/.GIT/CONFIG"), null);
  const win = new Guard([{ path: "C:\\w\\.git\\config", isDir: false, reason: "gitConfig" }], WIN, { cwd: "C:\\w", vaultRoot: "C:\\v" });
  assert.ok(win.matchCommand("type C:\\W\\.git\\config"));
  assert.ok(win.matchCommand("type .git\\config"));
  assert.ok(win.matchPaths(["c:/w/.git/config"]));
  assert.equal(win.matchPaths(["c:/w/.git/config2"]), null);
});

test("Guard.matchPaths and empty guard", () => {
  const g = guardFor();
  assert.ok(g.matchPaths(["/elsewhere", "/w/.git/hooks/pre-push"]));
  assert.equal(g.matchPaths(["/w/.git/config/x"]), null);
  assert.equal(g.matchPaths([]), null);
  const empty = new Guard([], LINUX, { cwd: "/w", vaultRoot: "/w" });
  assert.equal(empty.matchCommand("rm -rf /"), null);
  assert.equal(empty.size, 0);
});

test("Guard.matchCommand equals a brute-force scan on random commands", () => {
  const g = guardFor();
  const words = ["cat", " ", "/w/.git/config", ".git/hooks", "x", "/", "'", '"', ";", "~", "/.codex", "$HOME", ".git", "/config", "hooks", "/v", "/.obsidian", "./"];
  const needles = ["/w/.git/hooks", ".git/hooks", "/w/.git/config", ".git/config", "/home/u/.codex", "/v/.obsidian", ".obsidian"];
  const r = rng(21);
  for (let i = 0; i < 4000; i++) {
    const cmd = Array.from({ length: r.int(8) }, () => r.pick(words)).join("");
    const hay = g.variants(cmd).join("\n");
    let want = false;
    for (const n of needles) {
      for (let p = hay.indexOf(n); p !== -1 && !want; p = hay.indexOf(n, p + 1)) {
        const after = hay[p + n.length] ?? "\n";
        const before = p > 0 ? hay[p - 1] : "\n";
        const relative = !n.startsWith("/");
        if (/[\s/'"`;&|)<>=:$,]/.test(after) && (!relative || /[\s/'"`;&|(<>=:$,]/.test(before))) want = true;
      }
    }
    assert.equal(g.matchCommand(cmd) !== null, want, cmd);
  }
});

/**
 * :undo (spec 7.4). app-server cannot roll files back (thread/revert only rewrites history), so the
 * plugin keeps what is needed to put files back:
 * - approved changes: the content before the change, read when the approval is answered
 *   (the file has not changed yet at that point);
 * - unapproved changes ("trust the working folder" scope): the diff from item/completed
 *   (add → the whole content, update → unified hunks, delete → the whole removed content).
 * Records live in a cache folder outside the vault, keyed by thread and turn ID.
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TURNS = 20;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export type ChangeKind = "add" | "update" | "delete";
export interface FileChange {
  path: string;
  kind: ChangeKind;
  movePath: string | null;
  diff: string;
}

export interface UndoEntry {
  path: string;
  /** "snapshot": content before the turn; "diff": only the change is known. */
  type: "snapshot" | "diff";
  existed?: boolean;
  /** base64 of the content before, for snapshots. */
  before?: string;
  tooLarge?: boolean;
  /** Hash of the content after the turn, or "absent". null until the change completed. */
  afterHash: string | null;
  /** For diff records: the net change of the turn to this path. */
  kind?: ChangeKind;
  /** add: unused. delete: the whole content before the turn. update: the hunks of a single change (records written before `diffs` existed). */
  diff?: string;
  /** update: the hunks of every change to this path in the turn, oldest first. They are undone newest first. */
  diffs?: string[];
  movePath?: string | null;
  /** The changes to this path cannot be combined into something that can be undone. */
  broken?: boolean;
}

export interface UndoManifest {
  version: 1;
  threadId: string;
  turnId: string;
  createdAt: number;
  entries: UndoEntry[];
  undone?: boolean;
}

export function cacheDir(): string {
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Caches", "codex-note-cli");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "codex-note-cli", "Cache");
  return join(process.env.XDG_CACHE_HOME || join(home, ".cache"), "codex-note-cli");
}

export const ABSENT = "absent";

export function hashBytes(b: Buffer | null): string {
  return b === null ? ABSENT : createHash("sha256").update(b).digest("hex");
}

async function readOrNull(p: string): Promise<Buffer | null> {
  try {
    return await fsp.readFile(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
}

async function sizeOrNull(p: string): Promise<number | null> {
  try {
    return (await fsp.stat(p)).size;
  } catch {
    return null;
  }
}

/** Records one Codex turn's file changes while it runs. */
export class TurnRecorder {
  private readonly entries = new Map<string, UndoEntry & { itemId: string }>();
  constructor(readonly threadId: string, readonly turnId: string, private readonly cwd: string) {}

  private abs(p: string): string {
    return isAbsolute(p) ? p : resolve(this.cwd, p);
  }

  private pathsOf(changes: readonly FileChange[]): string[] {
    const out: string[] = [];
    for (const c of changes) {
      out.push(this.abs(c.path));
      if (c.movePath) out.push(this.abs(c.movePath));
    }
    return [...new Set(out)];
  }

  /**
   * Calls are handled one after another, in the order they were made: each one reads files, and a
   * later change to the same path must be combined after the earlier one, whichever read ends first.
   */
  private queue: Promise<void> = Promise.resolve();
  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => void 0);
    return run;
  }

  /** Before answering "accept": keep the current content of every path the change touches. */
  beforeAccept(itemId: string, changes: readonly FileChange[]): Promise<void> {
    return this.enqueue(() => this.snapshot(itemId, changes));
  }

  onCompleted(itemId: string, status: string, changes: readonly FileChange[]): Promise<void> {
    return this.enqueue(() => this.record(itemId, status, changes));
  }

  private async snapshot(itemId: string, changes: readonly FileChange[]): Promise<void> {
    for (const p of this.pathsOf(changes)) {
      if (this.entries.has(p)) continue; // the first snapshot of the turn wins
      const size = await sizeOrNull(p);
      if (size !== null && size > MAX_FILE_BYTES) {
        this.entries.set(p, { itemId, path: p, type: "snapshot", existed: true, tooLarge: true, afterHash: null });
        continue;
      }
      const buf = await readOrNull(p);
      this.entries.set(p, { itemId, path: p, type: "snapshot", existed: buf !== null, before: buf ? buf.toString("base64") : undefined, afterHash: null });
    }
  }

  private async record(itemId: string, status: string, changes: readonly FileChange[]): Promise<void> {
    if (status === "declined") {
      for (const [p, e] of this.entries) if (e.itemId === itemId && e.afterHash === null) this.entries.delete(p);
      return;
    }
    if (status !== "completed" && status !== "failed") return;
    for (const c of changes) {
      for (const p of [this.abs(c.path), ...(c.movePath ? [this.abs(c.movePath)] : [])]) {
        const now = await readOrNull(p);
        const after = hashBytes(now);
        const isMoveTarget = c.movePath !== null && p === this.abs(c.movePath) && p !== this.abs(c.path);
        const kind: ChangeKind = isMoveTarget ? "add" : c.kind;
        const e = this.entries.get(p);
        if (e && e.type === "snapshot") {
          if (status === "failed" && e.itemId === itemId && e.afterHash === null && !e.tooLarge) {
            const before = e.existed && e.before !== undefined ? Buffer.from(e.before, "base64") : null;
            if (hashBytes(before) === after) {
              this.entries.delete(p); // nothing was written
              continue;
            }
          }
          e.afterHash = after;
          continue;
        }
        // No snapshot (the change needed no approval): only the diffs are known (spec 7.4 "記録").
        // A failed change may have been applied in part; its diff is not trustworthy, so the record
        // keeps its old hash and :undo will report the file as changed.
        if (status !== "completed") continue;
        if (!e) {
          this.entries.set(p, {
            itemId,
            path: p,
            type: "diff",
            kind,
            ...(kind === "update" ? { diffs: [c.diff] } : kind === "delete" ? { diff: c.diff } : {}),
            movePath: c.movePath ? this.abs(c.movePath) : null,
            afterHash: after,
          });
          continue;
        }
        // A second change to the same path in one turn: combine it with the record, so that the
        // record still describes "before the turn" → "after the turn".
        if (c.movePath) e.movePath = this.abs(c.movePath);
        combine(e, kind, c.diff);
        if (e.kind === "add" && after === ABSENT && !e.broken && !e.movePath) this.entries.delete(p); // created and removed again: nothing to undo
        else e.afterHash = after;
      }
    }
  }

  manifest(): UndoManifest | null {
    const entries = [...this.entries.values()].filter((e) => e.afterHash !== null).map(({ itemId: _i, ...rest }) => rest);
    if (entries.length === 0) return null;
    return { version: 1, threadId: this.threadId, turnId: this.turnId, createdAt: Date.now(), entries };
  }
}

/**
 * Fold a later change into a diff record.
 *   add    + update/add → still "created in this turn" (undo deletes it)
 *   add    + delete     → created and removed (the caller drops the record)
 *   update + update     → both sets of hunks, undone newest first
 *   update + delete     → "deleted in this turn"; the content before the turn is the removed
 *                         content with the earlier hunks undone
 *   delete + anything   → still "deleted in this turn": the first delete holds the whole original
 * Anything else (an update or delete of a file the record says is absent, an add over an updated
 * file) means something outside these changes touched the file; the record is marked broken.
 */
function combine(e: UndoEntry, kind: ChangeKind, diff: string): void {
  if (e.broken) return;
  const hunks = e.diffs ?? (e.diff !== undefined ? [e.diff] : []);
  if (e.kind === "add") return;
  if (e.kind === "delete") return;
  if (e.kind === "update" && kind === "update") {
    e.diffs = [...hunks, diff];
    delete e.diff;
    return;
  }
  if (e.kind === "update" && kind === "delete") {
    let original: string | null = diff;
    for (let k = hunks.length - 1; k >= 0 && original !== null; k--) original = reverseApply(original, hunks[k]);
    if (original === null) e.broken = true;
    else {
      e.kind = "delete";
      e.diff = original;
      delete e.diffs;
    }
    return;
  }
  e.broken = true;
}

// ---------------------------------------------------------------------------
// The store

const safeId = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);

export class UndoStore {
  constructor(readonly root: string = join(cacheDir(), "undo")) {}

  private file(threadId: string, turnId: string): string {
    return join(this.root, safeId(threadId), `${safeId(turnId)}.json`);
  }

  async save(m: UndoManifest): Promise<void> {
    const f = this.file(m.threadId, m.turnId);
    await fsp.mkdir(dirname(f), { recursive: true });
    await fsp.writeFile(f, JSON.stringify(m), "utf8");
    await this.prune();
  }

  async load(threadId: string, turnId: string): Promise<UndoManifest | null> {
    try {
      const m = JSON.parse(await fsp.readFile(this.file(threadId, turnId), "utf8")) as { version?: unknown; entries?: unknown } | null;
      return m && m.version === 1 && Array.isArray(m.entries) ? (m as unknown as UndoManifest) : null;
    } catch {
      return null;
    }
  }

  async markUndone(m: UndoManifest): Promise<void> {
    await fsp.writeFile(this.file(m.threadId, m.turnId), JSON.stringify({ ...m, undone: true }), "utf8").catch(() => void 0);
  }

  /** Keep the newest MAX_TURNS records within MAX_TOTAL_BYTES. */
  async prune(): Promise<void> {
    let files: Array<{ f: string; mtime: number; size: number }> = [];
    try {
      for (const d of await fsp.readdir(this.root)) {
        const dir = join(this.root, d);
        let names: string[] = [];
        try {
          names = await fsp.readdir(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          if (!n.endsWith(".json")) continue;
          const f = join(dir, n);
          const st = await fsp.stat(f).catch(() => null);
          if (st) files.push({ f, mtime: st.mtimeMs, size: st.size });
        }
      }
    } catch {
      return;
    }
    files = files.sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (let i = 0; i < files.length; i++) {
      total += files[i].size;
      if (i >= MAX_TURNS || total > MAX_TOTAL_BYTES) await fsp.rm(files[i].f, { force: true }).catch(() => void 0);
    }
  }
}

// ---------------------------------------------------------------------------
// Planning and applying

export type CannotReason = "changed" | "tooLarge" | "patch" | "noRecord";
export interface PlanItem {
  path: string;
  action: "write" | "delete";
  content?: Buffer;
}
export interface UndoPlan {
  items: PlanItem[];
  cannot: Array<{ path: string; reason: CannotReason }>;
}

export async function planUndo(m: UndoManifest): Promise<UndoPlan> {
  const items: PlanItem[] = [];
  const cannot: UndoPlan["cannot"] = [];
  for (const e of m.entries) {
    const now = await readOrNull(e.path);
    const cur = hashBytes(now);
    if (e.type === "snapshot") {
      if (e.tooLarge) {
        cannot.push({ path: e.path, reason: "tooLarge" });
        continue;
      }
      if (cur !== e.afterHash) {
        cannot.push({ path: e.path, reason: "changed" });
        continue;
      }
      if (e.existed && e.before !== undefined) items.push({ path: e.path, action: "write", content: Buffer.from(e.before, "base64") });
      else if (now !== null) items.push({ path: e.path, action: "delete" });
      continue;
    }
    // diff records
    if (cur !== e.afterHash) {
      cannot.push({ path: e.path, reason: "changed" });
      continue;
    }
    if (e.movePath || e.broken) {
      // a move known only as a diff: the source cannot be rebuilt, so the target is kept as well
      cannot.push({ path: e.path, reason: "patch" });
      continue;
    }
    if (e.kind === "add") {
      if (now !== null) items.push({ path: e.path, action: "delete" });
    } else if (e.kind === "delete") {
      items.push({ path: e.path, action: "write", content: Buffer.from(e.diff ?? "", "utf8") });
    } else {
      const hunks = Array.isArray(e.diffs) ? e.diffs : [e.diff ?? ""];
      // Hunks are text. A file that is not valid UTF-8 would be damaged by the round trip, so it is left alone.
      let reverted: string | null = now !== null && Buffer.from(now.toString("utf8"), "utf8").equals(now) ? now.toString("utf8") : null;
      for (let k = hunks.length - 1; k >= 0 && reverted !== null; k--) reverted = reverseApply(reverted, hunks[k]);
      if (reverted === null) cannot.push({ path: e.path, reason: "patch" });
      else items.push({ path: e.path, action: "write", content: Buffer.from(reverted, "utf8") });
    }
  }
  return { items, cannot };
}

/**
 * Apply a unified diff (hunks only, as Codex reports it) in reverse.
 *
 * What Codex 0.172.0 sends (checked): blank context lines are " " (not ""), the lines of a CRLF
 * file keep their "\r" inside the diff, and "\ No newline at end of file" follows the last line of
 * a side that has no final newline. So:
 * - lines are compared without their line ending, and every line keeps its own ending: lines that
 *   are not touched keep the file's, restored lines take the one in the diff;
 * - the marker decides whether the restored file ends with a newline;
 * - hunks are matched by content, starting at the line their header names and searching outwards
 *   (the caller checks the file's hash first, so the first position is normally right).
 * Returns null when a hunk does not match.
 */
export function reverseApply(text: string, diff: string): string | null {
  const hunks = parseHunks(diff);
  if (hunks === null) return null;
  const lines = splitKeepEol(text);
  let offset = 0;
  for (const h of hunks) {
    // reverse: the "new" side is in the file now, put the "old" side back
    const expect = h.lines.filter((l) => l.op !== "-");
    const want = Math.max(0, (h.newCount === 0 ? h.newStart : h.newStart - 1) + offset);
    const at = findBlock(lines, expect.map((l) => l.text), want);
    if (at < 0) return null;
    const restore: Line[] = [];
    let k = at;
    for (const l of h.lines) {
      if (l.op === "+") {
        k++;
        continue;
      }
      if (l.op === " ") {
        // unchanged: keep the file's own ending
        const cur = lines[k++];
        restore.push({ text: cur.text, eol: l.oldNoEol ? "" : cur.eol });
      } else restore.push({ text: l.text, eol: l.oldNoEol ? "" : l.eol });
    }
    lines.splice(at, expect.length, ...restore);
    offset += restore.length - expect.length;
  }
  // a line that lost its ending but is no longer the last one gets the ending of its neighbours
  for (let i = 0; i < lines.length - 1; i++) if (lines[i].eol === "") lines[i].eol = lines[i + 1].eol || "\n";
  return lines.map((l) => l.text + l.eol).join("");
}

interface Line {
  text: string;
  eol: string;
}

/** "a\r\nb\n" → [a + CRLF, b + LF]; a last line without a newline has eol "". */
function splitKeepEol(text: string): Line[] {
  const out: Line[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) {
      out.push({ text: text.slice(i), eol: "" });
      break;
    }
    const cr = nl > i && text.charCodeAt(nl - 1) === 13;
    out.push({ text: text.slice(i, cr ? nl - 1 : nl), eol: cr ? "\r\n" : "\n" });
    i = nl + 1;
  }
  return out;
}

interface HunkLine extends Line {
  op: " " | "+" | "-";
  /** "\ No newline at end of file" applies to this line on the old / new side. */
  oldNoEol?: boolean;
  newNoEol?: boolean;
}

interface Hunk {
  oldStart: number;
  newStart: number;
  newCount: number;
  lines: HunkLine[];
}

function parseHunks(diff: string): Hunk[] | null {
  const out: Hunk[] = [];
  let cur: Hunk | null = null;
  // lines still expected on each side of the current hunk, from its header
  let oldRem = 0;
  let newRem = 0;
  for (const rawLine of diff.split("\n")) {
    const cr = rawLine.endsWith("\r");
    const raw = cr ? rawLine.slice(0, -1) : rawLine;
    const eol = cr ? "\r\n" : "\n";
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (m) {
      const newCount = m[4] === undefined ? 1 : Number(m[4]);
      cur = { oldStart: Number(m[1]), newStart: Number(m[3]), newCount, lines: [] };
      oldRem = m[2] === undefined ? 1 : Number(m[2]);
      newRem = newCount;
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("\\ ")) {
      // "\ No newline at end of file" (any wording): about the line just before it
      const prev = cur.lines[cur.lines.length - 1];
      if (prev) {
        if (prev.op !== "+") prev.oldNoEol = true;
        if (prev.op !== "-") prev.newNoEol = true;
      }
      continue;
    }
    if (raw === "") {
      // Codex writes a blank context line as " "; some tools strip that space. Inside a hunk
      // (both sides still expect lines) it is a blank context line, after it it is the end of the text.
      if (oldRem > 0 && newRem > 0) {
        cur.lines.push({ op: " ", text: "", eol });
        oldRem--;
        newRem--;
      }
      continue;
    }
    if (oldRem <= 0 && newRem <= 0) continue; // past the lines the header announced (e.g. the next file's "--- a/…")
    const op = raw[0];
    if (op !== " " && op !== "+" && op !== "-") return null;
    cur.lines.push({ op, text: raw.slice(1), eol });
    if (op !== "+") oldRem--;
    if (op !== "-") newRem--;
  }
  return out.length > 0 ? out : null;
}

function findBlock(lines: readonly Line[], block: readonly string[], want: number): number {
  const fits = (at: number) => {
    if (at < 0 || at + block.length > lines.length) return false;
    for (let k = 0; k < block.length; k++) if (lines[at + k].text !== block[k]) return false;
    return true;
  };
  const max = Math.max(lines.length, want + 1);
  for (let d = 0; d <= max; d++) {
    if (fits(want - d)) return want - d;
    if (d > 0 && fits(want + d)) return want + d;
  }
  return -1;
}

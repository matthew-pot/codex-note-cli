import { createHash } from "node:crypto";

/** The hidden marker on the second line of an output block (spec 4.2). */
export type TurnState = "running" | "done" | "aborted" | "error";
export const STATES: readonly TurnState[] = ["running", "done", "aborted", "error"];

export interface Marker {
  turn: number;
  state: TurnState;
  /** Codex turn ID (the last one when the note turn spans several Codex turns). null when there is none. */
  tid: string | null;
  hash: string | null;
}

export const MARKER_PREFIX = "cxcli:";
const MARKER_LINE_RE = /^ {0,3}>\s?<!-- cxcli:(.*?) -->\s*$/;

export function parseMarkerLine(line: string): Marker | null {
  const m = MARKER_LINE_RE.exec(line);
  if (!m) return null;
  const fields = new Map<string, string>();
  for (const part of m[1].trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    fields.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const turn = Number(fields.get("turn"));
  const state = fields.get("state") as TurnState | undefined;
  if (!Number.isInteger(turn) || turn < 1 || !state || !STATES.includes(state)) return null;
  const opt = (k: string): string | null => {
    const v = fields.get(k);
    return v === undefined || v === "-" || v === "" ? null : v;
  };
  return { turn, state, tid: opt("tid"), hash: opt("hash") };
}

/** Only tokens that cannot break the comment or the field syntax are written; anything else becomes "-". */
export function safeToken(v: string | null | undefined): string {
  if (!v) return "-";
  return /^[A-Za-z0-9-]{1,80}$/.test(v) ? v : "-";
}

export function formatMarkerLine(m: Marker): string {
  return `> <!-- cxcli:turn=${m.turn} state=${m.state} tid=${safeToken(m.tid)} hash=${safeToken(m.hash)} -->`;
}

/** Hash of an output block body (the lines after the marker), ignoring trailing blank quote lines. */
export function hashBody(bodyLines: readonly string[]): string {
  const lines = bodyLines.map((l) => l.replace(/\r$/, ""));
  while (lines.length > 0 && /^\s*>?\s*$/.test(lines[lines.length - 1])) lines.pop();
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex").slice(0, 12);
}

/**
 * Memoised hashBody for the editor hot path (tamper badges are recomputed on every edit).
 * Keyed by the joined body text, so an unchanged block costs one string join instead of a SHA-256.
 */
const HASH_CACHE_MAX = 512;
const hashCache = new Map<string, string>();
export function hashBodyCached(bodyLines: readonly string[]): string {
  const key = bodyLines.join("\n");
  const hit = hashCache.get(key);
  if (hit !== undefined) {
    hashCache.delete(key);
    hashCache.set(key, hit);
    return hit;
  }
  const h = hashBody(bodyLines);
  hashCache.set(key, h);
  if (hashCache.size > HASH_CACHE_MAX) hashCache.delete(hashCache.keys().next().value as string);
  return h;
}

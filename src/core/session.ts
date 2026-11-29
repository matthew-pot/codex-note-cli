/**
 * Session note structure (spec 4.2): input blocks (```cxcli) and output blocks (> [!cxcli-out]).
 *
 * Claude Note CLI recomputed the fence scan and the output-block scan in every helper
 * (hasRunningTurn, findFinalBoundary, findExecutableInput, nextTurnNumber, ...), so one
 * operation scanned the note 3–6 times, and the editor did so on every keystroke.
 * Here one O(n) index is built per line array (two linear passes) and shared through a WeakMap;
 * every query afterwards is O(1) or O(log n). Results are identical to the 0.5.1 helpers
 * (checked by the differential tests in test/unit/session.test.ts).
 */
import { FenceBlock, isQuoteLine, scanTopLevelFences } from "./fence";
import { Marker, TurnState, formatMarkerLine, hashBody, hashBodyCached, parseMarkerLine } from "./marker";
import { t } from "../i18n";

export const INPUT_LANG = "cxcli";
export const OUTPUT_CALLOUT = "cxcli-out";
export const TOOL_CALLOUT = "cxcli-tool";
export const FM_KIND = "cxnote";
export const FM_THREAD = "cxnote-thread";
export const FM_CWD = "cxnote-cwd";
export const FM_SUMMARY = "cxnote-summary";
export const FM_SUMMARY_TURN = "cxnote-summary-turn";
export const FM_PARENT = "cxnote-parent";
export const FM_MODEL = "cxnote-model";
export const FM_EFFORT = "cxnote-effort";
export const FM_CREATED = "cxnote-created";
/** Service tier ID chosen with /fast or /model --speed (a model's `serviceTiers[].id`). */
export const FM_TIER = "cxnote-tier";

const OUTPUT_HEADER_RE = /^ {0,3}>\s?\[!cxcli-out\][+-]?(?:\s|$)/;

export interface InputBlock extends FenceBlock {
  contentStart: number;
  contentEnd: number;
}

export interface OutputBlock {
  headerLine: number;
  markerLine: number | null;
  endLine: number;
  marker: Marker | null;
}

export interface DocIndex {
  readonly n: number;
  /** Top-level fences (closed or not), sorted. */
  readonly fences: readonly FenceBlock[];
  readonly inputs: readonly InputBlock[];
  readonly outputs: readonly OutputBlock[];
  readonly running: OutputBlock | null;
  /** Last line of the latest done/aborted output block, or -1. */
  readonly finalBoundary: number;
  /** The closed input block after the boundary that would run, or null. */
  readonly executable: InputBlock | null;
  /** The executable block, or the last unclosed one after the boundary (being typed). null while running. */
  readonly pending: InputBlock | null;
  readonly maxTurn: number;
  readonly outputByHeader: ReadonlyMap<number, OutputBlock>;
}

const FINAL: readonly TurnState[] = ["done", "aborted"];
const cache = new WeakMap<readonly string[], DocIndex>();

/**
 * The index of a line array. Arrays are treated as immutable once indexed: every helper in this
 * plugin builds a new array for a new version of a note, so the WeakMap never serves stale data.
 */
export function indexDoc(lines: readonly string[]): DocIndex {
  const hit = cache.get(lines);
  if (hit && hit.n === lines.length) return hit;
  const idx = buildIndex(lines);
  cache.set(lines, idx);
  return idx;
}

function buildIndex(lines: readonly string[]): DocIndex {
  // Pass 1: top-level fences (all of them for input blocks, closed ones to skip for output blocks).
  const fences = scanTopLevelFences(lines);
  const inputs: InputBlock[] = [];
  const closed: FenceBlock[] = [];
  for (const f of fences) {
    if (f.lang === INPUT_LANG) inputs.push({ ...f, contentStart: f.startLine + 1, contentEnd: f.closed ? f.endLine - 1 : f.endLine });
    if (f.closed) closed.push(f);
  }
  // Pass 2: output blocks outside closed fences.
  const outputs: OutputBlock[] = [];
  const outputByHeader = new Map<number, OutputBlock>();
  let running: OutputBlock | null = null;
  let finalBoundary = -1;
  let maxTurn = 0;
  let fi = 0;
  let i = 0;
  while (i < lines.length) {
    const fence = closed[fi];
    if (fence && i >= fence.startLine) {
      fi++;
      i = Math.max(i, fence.endLine + 1);
      continue;
    }
    if (OUTPUT_HEADER_RE.test(lines[i]) && !(i > 0 && isQuoteLine(lines[i - 1]))) {
      let end = i;
      while (end + 1 < lines.length && isQuoteLine(lines[end + 1])) end++;
      const ml = i + 1 <= end ? i + 1 : null;
      const marker = ml !== null ? parseMarkerLine(lines[ml]) : null;
      const block: OutputBlock = { headerLine: i, markerLine: marker ? ml : null, endLine: end, marker };
      outputs.push(block);
      outputByHeader.set(i, block);
      if (marker) {
        if (marker.state === "running" && !running) running = block;
        if (FINAL.includes(marker.state)) finalBoundary = Math.max(finalBoundary, end);
        if (marker.turn > maxTurn) maxTurn = marker.turn;
      }
      i = end + 1;
      continue;
    }
    i++;
  }
  let executable: InputBlock | null = null;
  let pending: InputBlock | null = null;
  if (!running) {
    // inputs are sorted by startLine; the last one after the boundary decides.
    const last = inputs.length > 0 ? inputs[inputs.length - 1] : null;
    if (last && last.startLine > finalBoundary) {
      if (last.closed) executable = last;
      pending = last; // closed → executable; unclosed → the draft being typed
    }
    if (!executable && pending && pending.closed) pending = null;
  }
  return { n: lines.length, fences, inputs, outputs, running, finalBoundary, executable, pending, maxTurn, outputByHeader };
}

// ---------------------------------------------------------------------------
// Queries (same names and results as Claude Note CLI 0.5.1)

export function findOutputBlocks(lines: readonly string[]): readonly OutputBlock[] {
  return indexDoc(lines).outputs;
}
export function findInputBlocks(lines: readonly string[]): readonly InputBlock[] {
  return indexDoc(lines).inputs;
}
export function hasRunningTurn(lines: readonly string[]): boolean {
  return indexDoc(lines).running !== null;
}
export function findFinalBoundary(lines: readonly string[]): number {
  return indexDoc(lines).finalBoundary;
}
export function findExecutableInput(lines: readonly string[]): InputBlock | null {
  return indexDoc(lines).executable;
}
/** The input block not yet sent (executable, or being typed). null while a turn is running. */
export function pendingInputBlock(lines: readonly string[]): InputBlock | null {
  return indexDoc(lines).pending;
}
export function nextTurnNumber(lines: readonly string[]): number {
  return indexDoc(lines).maxTurn + 1;
}

/** Binary search: the input block containing a line (blocks are sorted and disjoint). O(log n). */
export function inputBlockAt(lines: readonly string[], line: number): InputBlock | null {
  const inputs = indexDoc(lines).inputs;
  let lo = 0;
  let hi = inputs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = inputs[mid];
    if (line < b.startLine) hi = mid - 1;
    else if (line > b.endLine) lo = mid + 1;
    else return b;
  }
  return null;
}

export type CursorKind =
  | { kind: "none" }
  | { kind: "unclosed" | "running" | "executable" | "past"; block: InputBlock };

export function classifyCursor(lines: readonly string[], cursorLine: number): CursorKind {
  const block = inputBlockAt(lines, cursorLine);
  if (!block) return { kind: "none" };
  if (!block.closed) return { kind: "unclosed", block };
  const idx = indexDoc(lines);
  if (idx.running) return { kind: "running", block };
  if (idx.executable && idx.executable.startLine === block.startLine) return { kind: "executable", block };
  return { kind: "past", block };
}

/** Whether a line is inside a top-level fence (binary search). */
export function inFenceAt(lines: readonly string[], line: number): boolean {
  const fences = indexDoc(lines).fences;
  let lo = 0;
  let hi = fences.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = fences[mid];
    if (line < f.startLine) hi = mid - 1;
    else if (line > f.endLine) lo = mid + 1;
    else return true;
  }
  return false;
}

export function inputText(lines: readonly string[], b: InputBlock): string {
  if (b.contentEnd < b.contentStart) return "";
  return lines.slice(b.contentStart, b.contentEnd + 1).join("\n");
}

/** The output block right after an input block (blank lines between are allowed). O(gap). */
export function outputBlockAfter(lines: readonly string[], input: InputBlock): OutputBlock | null {
  let k = input.endLine + 1;
  while (k < lines.length && lines[k].trim() === "") k++;
  return indexDoc(lines).outputByHeader.get(k) ?? null;
}

/** Final (done/aborted) output blocks, in order. */
export function finalOutputs(lines: readonly string[]): OutputBlock[] {
  return indexDoc(lines).outputs.filter((o) => o.marker && FINAL.includes(o.marker.state));
}

export function isOutputTampered(lines: readonly string[], block: OutputBlock, cached = false): boolean {
  if (!block.marker || block.markerLine === null || block.marker.state === "running" || !block.marker.hash) return false;
  const body = lines.slice(block.markerLine + 1, block.endLine + 1);
  return (cached ? hashBodyCached(body) : hashBody(body)) !== block.marker.hash;
}

/**
 * The reply inside an output block, unquoted: without the marker, the tool record and the footer.
 * Layout written by buildOutputBlock: body, [blank, tool callout…], [blank, footer]. The footer is
 * the last line after a blank line and starts with the state and a time ("Done 12:34 · …"); it is
 * removed only when it looks like one, so a block whose footer was edited away loses nothing.
 */
export function replyLines(lines: readonly string[], block: OutputBlock): string[] {
  const out: string[] = [];
  let cutAtTools = false;
  for (let i = (block.markerLine ?? block.headerLine) + 1; i <= block.endLine; i++) {
    const stripped = lines[i].replace(/^ {0,3}> ?/, "");
    if (/^ {0,3}> ?\[!cxcli-tool\]/.test(stripped)) {
      cutAtTools = true;
      break;
    }
    out.push(stripped);
  }
  if (!cutAtTools && out.length >= 2 && out[out.length - 2].trim() === "" && /\b\d{2}:\d{2}\b/.test(out[out.length - 1])) out.splice(out.length - 2, 2);
  else if (!cutAtTools && out.length === 1 && /\b\d{2}:\d{2}\b/.test(out[0])) out.length = 0; // a block with nothing but its footer
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out;
}

// ---------------------------------------------------------------------------
// Building and replacing blocks

export function quoteLines(text: string, depth = 1): string[] {
  const prefix = "> ".repeat(depth);
  return text.replace(/\r\n?/g, "\n").split("\n").map((l) => (l.length === 0 ? prefix.trimEnd() : prefix + l));
}

export interface OutputSpec {
  turn: number;
  state: TurnState;
  startedAt: string;
  body: string;
  tid?: string | null;
  toolLines?: string[];
  toolCount?: number;
  toolsOpen?: boolean;
  footer?: string;
}

export function buildOutputBlock(spec: OutputSpec): string[] {
  const body: string[] = [];
  if (spec.body.length > 0) body.push(...quoteLines(spec.body));
  if (spec.toolLines && spec.toolLines.length > 0) {
    if (body.length > 0) body.push(">");
    body.push(`> > [!${TOOL_CALLOUT}]${spec.toolsOpen ? "+" : "-"} ${t("toolLog", { n: spec.toolCount ?? spec.toolLines.length })}`);
    body.push(...quoteLines(spec.toolLines.join("\n"), 2));
  }
  if (spec.footer) {
    if (body.length > 0) body.push(">");
    body.push(...quoteLines(spec.footer));
  }
  const hash = spec.state === "running" ? null : hashBody(body);
  const marker: Marker = { turn: spec.turn, state: spec.state, tid: spec.tid ?? null, hash };
  return [`> [!${OUTPUT_CALLOUT}] Turn ${spec.turn} · ${spec.startedAt}`, formatMarkerLine(marker), ...body];
}

export function emptyInputBlock(): string[] {
  return ["```" + INPUT_LANG, "", "```"];
}

/** Insert the running block after the input block, replacing a previous error block there (retry). */
export function insertRunningBlock(lines: readonly string[], input: InputBlock, block: string[]): string[] {
  const after = outputBlockAfter(lines, input);
  if (after && after.marker?.state === "error") {
    return [...lines.slice(0, after.headerLine), ...block, ...lines.slice(after.endLine + 1)];
  }
  return [...lines.slice(0, input.endLine + 1), "", ...block, ...lines.slice(input.endLine + 1)];
}

export function replaceRunningBlock(lines: readonly string[], turn: number, block: string[]): string[] | null {
  const target = indexDoc(lines).outputs.find((o) => o.marker?.turn === turn && o.marker.state === "running");
  if (!target) return null;
  return [...lines.slice(0, target.headerLine), ...block, ...lines.slice(target.endLine + 1)];
}

export function ensureTrailingInput(lines: readonly string[]): string[] {
  const idx = indexDoc(lines);
  if (idx.running || idx.pending) return [...lines];
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return [...trimmed, "", ...emptyInputBlock(), ""];
}

/** Running blocks left behind (Obsidian quit mid-run) become aborted (spec 9.2). */
export function recoverStaleRunning(lines: readonly string[], note: string): { lines: string[]; recovered: number[] } {
  let cur = [...lines];
  const recovered: number[] = [];
  for (;;) {
    const stale = indexDoc(cur).running;
    if (!stale || stale.markerLine === null || !stale.marker) break;
    const body = cur.slice(stale.markerLine + 1, stale.endLine + 1);
    body.push(">", ...quoteLines(note));
    const marker: Marker = { ...stale.marker, state: "aborted", hash: hashBody(body) };
    cur = [...cur.slice(0, stale.markerLine), formatMarkerLine(marker), ...body, ...cur.slice(stale.endLine + 1)];
    recovered.push(stale.marker.turn);
  }
  if (recovered.length > 0) cur = ensureTrailingInput(cur);
  return { lines: cur, recovered };
}

// ---------------------------------------------------------------------------
// Frontmatter (carried over)

const YAML_RESERVED_RE = /^(?:true|false|null|yes|no|on|off|~)$/i;
const YAML_SAFE_PLAIN_RE = /^[A-Za-z0-9_/.][A-Za-z0-9_/.+-]*$/;

export function yamlScalar(v: string): string {
  if (v.length > 0 && YAML_SAFE_PLAIN_RE.test(v) && !YAML_RESERVED_RE.test(v) && !/^[+-]?\d/.test(v)) return v;
  return JSON.stringify(v);
}

export function frontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) return i;
  return -1;
}

export function parseFrontmatter(lines: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const end = frontmatterEnd(lines);
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let raw = m[2].trim();
    if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
      try {
        raw = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw.slice(1, -1).replace(/''/g, "'");
      } catch {
        raw = raw.slice(1, -1);
      }
    }
    out[m[1]] = raw;
  }
  return out;
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function setFrontmatterKey(lines: readonly string[], key: string, value: string): string[] {
  const out = [...lines];
  const line = `${key}: ${yamlScalar(value)}`;
  const end = frontmatterEnd(out);
  if (end > 0) {
    const re = new RegExp(`^${escRe(key)}\\s*:`);
    const at = out.slice(1, end).findIndex((l) => re.test(l));
    if (at >= 0) out[at + 1] = line;
    else out.splice(end, 0, line);
    return out;
  }
  return ["---", line, "---", ...out];
}

export function deleteFrontmatterKey(lines: readonly string[], key: string): string[] {
  const end = frontmatterEnd(lines);
  if (end <= 0) return [...lines];
  const re = new RegExp(`^${escRe(key)}\\s*:`);
  return lines.filter((l, i) => i === 0 || i >= end || !re.test(l));
}

export function stripFrontmatterLines(lines: readonly string[]): string[] {
  const end = frontmatterEnd(lines);
  if (end < 0) return [...lines];
  let first = end + 1;
  while (first < lines.length && lines[first].trim() === "") first++;
  return lines.slice(first);
}

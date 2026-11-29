/**
 * Turns made in the interactive screen, written into the note (spec 13.6). Pure: the thread's turns
 * (from thread/read) and the note's lines in, the note's new lines out.
 */
import { buildOutputBlock, indexDoc, pendingInputBlock, setFrontmatterKey, FM_THREAD, FM_KIND, emptyInputBlock, inputText } from "../core/session";
import { inputBlockLines } from "../core/launch";
import { formatToolLines } from "../core/record";
import { itemResult, summarizeItem } from "../run/backend";
import type { WireItem, WireTurn } from "../run/wire";

/** The turns after the last one the note already holds (all of them when it holds none). */
export function newTurns(turns: readonly (WireTurn | null)[], noteTids: ReadonlySet<string>): WireTurn[] {
  let last = -1;
  turns.forEach((tu, i) => {
    if (tu && noteTids.has(String(tu.id))) last = i;
  });
  return turns.slice(last + 1).filter((tu): tu is WireTurn => !!tu && typeof tu.id === "string");
}

/** The tids in the note's output blocks. */
export function noteTids(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const o of indexDoc(lines).outputs) if (o.marker?.tid && o.marker.tid !== "-") out.add(o.marker.tid);
  return out;
}

/** What the person typed in that turn: their message, or "!command" for a shell line. */
export function turnInput(turn: WireTurn | null): string {
  const items: Array<WireItem | null> = Array.isArray(turn?.items) ? turn.items : [];
  const parts: string[] = [];
  for (const it of items) {
    if (it?.type === "userMessage") {
      for (const c of Array.isArray(it.content) ? it.content : []) {
        if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
        else if (c?.type === "image" || c?.type === "localImage") parts.push(`[image${c.path ? ": " + c.path : ""}]`);
        else if (c?.type === "skill" || c?.type === "mention") parts.push(`$${c.name ?? ""}`);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n").trim();
  const shell = items.find((it) => it?.type === "commandExecution" && it.source === "userShell");
  return shell ? `!${summarizeItem(shell, "")?.summary ?? String(shell.command ?? "")}` : "";
}

export interface ImportOptions {
  cwd: string;
  footerTail: string;
  sanitize: (text: string) => string;
  /** "Done"/"Stopped" in the interface language, and a stamp from a turn's start (seconds). */
  stateLabel: (state: "done" | "aborted") => string;
  stamp: (epochSec: number | null) => { heading: string; time: string };
  toolLimit: number;
  toolsOpen: boolean;
}

/** One imported turn: an input block (already run) and its output block. */
export function turnBlocks(turn: WireTurn, number: number, o: ImportOptions): string[] {
  const items: Array<WireItem | null> = Array.isArray(turn?.items) ? turn.items : [];
  const state: "done" | "aborted" = turn?.status === "completed" ? "done" : "aborted";
  const text = items
    .filter((it): it is WireItem & { text: string } => it?.type === "agentMessage" && typeof it.text === "string" && it.text.trim() !== "")
    .map((it) => it.text)
    .join("\n\n");
  const tools = items
    .map((it) => {
      if (!it) return null;
      const s = summarizeItem(it, o.cwd);
      return s ? { ...s, decision: null, result: itemResult(it) } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  const started = typeof turn?.startedAt === "number" ? turn.startedAt : null;
  const st = o.stamp(started);
  const ended = o.stamp(typeof turn?.completedAt === "number" ? turn.completedAt : started);
  const input = turnInput(turn);
  const body = text.trim() ? o.sanitize(text) : "";
  const block = buildOutputBlock({
    turn: number,
    state,
    startedAt: st.heading,
    tid: String(turn.id),
    body,
    toolLines: formatToolLines(tools, o.toolLimit),
    toolCount: tools.length,
    toolsOpen: o.toolsOpen,
    footer: `${o.stateLabel(state)} ${ended.time} · ${o.footerTail}`,
  });
  return [...inputBlockLines(input || " "), "", ...block];
}

/**
 * The note with the turns written in, before its trailing input block (whose draft stays last).
 * threadId is written into the frontmatter when the note had none. null when there is nothing to do.
 */
export function insertTurns(lines: readonly string[], turns: readonly WireTurn[], o: ImportOptions, threadId: string | null): string[] | null {
  if (turns.length === 0 && !threadId) return null;
  let next = [...lines];
  if (threadId) next = setFrontmatterKey(setFrontmatterKey(next, FM_KIND, "session"), FM_THREAD, threadId);
  if (turns.length === 0) return next;
  let number = indexDoc(next).maxTurn + 1;
  const blocks: string[] = [];
  for (const tu of turns) blocks.push(...turnBlocks(tu, number++, o), "");
  const pending = pendingInputBlock(next);
  if (pending) {
    const draft = inputText(next, pending);
    const end = pending.closed ? pending.endLine : next.length - 1;
    const before = next.slice(0, pending.startLine);
    while (before.length > 0 && before[before.length - 1].trim() === "") before.pop();
    const trailing = draft.trim() ? inputBlockLines(draft) : emptyInputBlock();
    return [...before, "", ...blocks, ...trailing, ...next.slice(end + 1)];
  }
  while (next.length > 0 && next[next.length - 1].trim() === "") next.pop();
  return [...next, "", ...blocks, ...emptyInputBlock(), ""];
}


/**
 * The keyboard shortcuts of Codex CLI's interactive mode (OpenAI's "Developer commands" reference,
 * section "Interactive shortcuts", and the keys named in the "/" command descriptions), mapped to a
 * session note. This file only decides; ui/ and main.ts act.
 *
 *   Up / Down            earlier inputs, when the input block is empty or still shows a recalled one
 *   Ctrl+R               search earlier inputs
 *   Ctrl+O               copy the last finished reply (same as /copy)
 *   Ctrl+G               write the input in $VISUAL / $EDITOR
 *   Ctrl+L               bring the input block to the top of the view (the session is kept)
 *   Alt+R                source mode on or off (same as /raw)
 *   Esc Esc              on an empty input block: edit the previous message in a forked note
 *   Ctrl+C               stop the run; on an idle note with an empty input block, close the note (/exit)
 *
 * "@" (files), "!" (shell lines), "/" (commands) and Tab in the completion list are handled by the
 * completion; Enter and Tab while Codex is working belong to the prompt bar.
 */
import { emptyInputBlock, findExecutableInput, inputText } from "./session";
import { inputBlockLines } from "./launch";
export type KeyAction = "historyPrev" | "historyNext" | "historySearch" | "copyReply" | "externalEditor" | "clearView" | "toggleRaw" | "editPrevious" | "armEscape" | "interrupt" | "closeNote";

export interface KeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface KeyState {
  /** The cursor is inside the executable input block. */
  inExec: boolean;
  /** A run is going on for this note. */
  running: boolean;
  /** The executable input block has no text. */
  empty: boolean;
  selectionEmpty: boolean;
  /** The cursor is on the first / last line of the block's content. */
  firstLine: boolean;
  lastLine: boolean;
  /** The block still shows the input recalled last (so Up and Down keep walking the history). */
  browsing: boolean;
  /** Esc was pressed a moment ago on this empty block. */
  escArmed: boolean;
}

/** The letter of a key event, independent of Caps Lock and of what Alt turns the key into on macOS. */
function letter(e: KeyEventLike): string {
  const m = /^Key([A-Z])$/.exec(e.code ?? "");
  return m ? m[1].toLowerCase() : e.key.length === 1 ? e.key.toLowerCase() : "";
}

export function keyAction(e: KeyEventLike, s: KeyState): KeyAction | null {
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
  if (plain) {
    if (e.key === "ArrowUp") return s.inExec && s.selectionEmpty && s.firstLine && (s.empty || s.browsing) ? "historyPrev" : null;
    if (e.key === "ArrowDown") return s.inExec && s.selectionEmpty && s.lastLine && s.browsing ? "historyNext" : null;
    if (e.key === "Escape") return s.inExec && s.empty && !s.running ? (s.escArmed ? "editPrevious" : "armEscape") : null;
    return null;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) return letter(e) === "r" && (s.inExec || s.running) ? "toggleRaw" : null;
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  switch (letter(e)) {
    case "r":
      return s.inExec ? "historySearch" : null;
    case "o":
      return s.inExec || s.running ? "copyReply" : null;
    case "g":
      return s.inExec ? "externalEditor" : null;
    case "l":
      return s.inExec && !s.running ? "clearView" : null;
    case "c":
      // with a selection this is "copy" on Windows and Linux, and stays so
      if (!s.selectionEmpty) return null;
      if (s.running) return "interrupt";
      return s.inExec && s.empty ? "closeNote" : null;
    default:
      return null;
  }
}

/** Earlier inputs, oldest first: no blanks, and a text sent more than once appears once, at its latest place. */
export function historyEntries(noteInputs: readonly string[], sessionWide: readonly string[]): string[] {
  const all = [...sessionWide, ...noteInputs].map((raw) => raw.replace(/\s+$/, "")).filter((x) => x.trim() !== "");
  const lastAt = new Map<string, number>();
  all.forEach((x, i) => lastAt.set(x, i));
  return all.filter((x, i) => lastAt.get(x) === i);
}

/** Editors that draw in the terminal they were started from: they cannot be used from a note. */
const TERMINAL_EDITORS = new Set(["vi", "vim", "nvim", "view", "nano", "pico", "ed", "ex", "emacs -nw", "hx", "helix", "micro", "joe", "kak", "ne", "mcedit", "mg"]);

export function isTerminalEditor(argv: readonly string[]): boolean {
  const name = (argv[0] ?? "").replace(/\\/g, "/").split("/").pop()!.replace(/\.exe$/i, "").toLowerCase();
  if (name === "emacs" || name === "emacsclient") return argv.some((a) => a === "-nw" || a === "-t" || a === "--tty" || a === "--no-window-system");
  return TERMINAL_EDITORS.has(name);
}

/**
 * The edit that makes `text` the content of the executable input block: the lines to replace
 * (0-based, inclusive), what to put there, and where the cursor goes, counted from the start of the
 * inserted text ("start": the first content line's start; "end": the last content line's end).
 * The fence grows when the text holds a fence of its own. null when there is no such block.
 */
export function inputBlockEdit(lines: readonly string[], text: string, cursor: "start" | "end"): { fromLine: number; toLine: number; insert: string; anchor: number } | null {
  const exec = findExecutableInput(lines);
  if (!exec) return null;
  const block: string[] = text ? inputBlockLines(text) : emptyInputBlock();
  const insert = block.join("\n");
  const anchor = cursor === "start" ? block[0].length + 1 : insert.length - block[block.length - 1].length - 1;
  return { fromLine: exec.startLine, toLine: exec.endLine, insert, anchor };
}

export interface HistoryPos {
  entries: string[];
  index: number;
}

/**
 * One step through the earlier inputs. `pos` is where the block stood, or null when it shows nothing
 * recalled (then `fresh()` supplies the list and the walk starts after its end). Returns the new
 * position and the text for the block; stepping past the newest entry empties the block and ends the
 * walk; stepping before the oldest changes nothing (null).
 */
export function historyStep(pos: HistoryPos | null, fresh: () => string[], step: -1 | 1): { pos: HistoryPos | null; text: string } | null {
  const entries = pos ? pos.entries : fresh();
  const index = (pos ? pos.index : entries.length) + step;
  if (index < 0) return null;
  if (index >= entries.length) return pos ? { pos: null, text: "" } : null;
  return { pos: { entries, index }, text: entries[index] };
}

/** Whether the block still shows the entry the walk stands on. */
export function isBrowsing(pos: HistoryPos | null, lines: readonly string[]): boolean {
  const exec = findExecutableInput(lines);
  return !!pos && !!exec && pos.entries[pos.index] === inputText(lines, exec).replace(/\s+$/, "");
}

/**
 * What happens to queued input when a run ends: sent after a turn that finished, held after one
 * that failed (the input block still holds the failed input, which must not be overwritten), and
 * put back into the input block unsent after one the user stopped.
 */
export function queuedFate(lastState: string | undefined, hasExecutableInput: boolean): "send" | "hold" | "restore" {
  if (lastState === "error" || !hasExecutableInput) return "hold";
  return lastState === "aborted" ? "restore" : "send";
}

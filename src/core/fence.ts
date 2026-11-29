/**
 * Fenced code blocks (CommonMark-style) at the top level of a note.
 * Carried over from Claude Note CLI 0.5.1 (src/core/fence.ts); behaviour is unchanged.
 */

export interface FenceBlock {
  startLine: number;
  endLine: number;
  fenceChar: string;
  fenceLen: number;
  indent: number;
  info: string;
  lang: string;
  closed: boolean;
}

const OPEN_RE = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/;
const CLOSE_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
const CLOSE_LENIENT_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const QUOTE_RE = /^ {0,3}>/;

export function parseOpenFence(line: string): { indent: number; char: string; len: number; info: string } | null {
  const m = OPEN_RE.exec(line);
  if (!m) return null;
  const run = m[2];
  const rest = m[3];
  const char = run[0];
  if (char === "`" && rest.includes("`")) return null;
  return { indent: m[1].length, char, len: run.length, info: rest.trim() };
}

export function isCloseFence(line: string, char: string, len: number): boolean {
  const m = CLOSE_RE.exec(line);
  return !!m && m[2][0] === char && m[2].length >= len;
}

export function isCloseFenceLenient(line: string, char: string, len: number): boolean {
  const m = CLOSE_LENIENT_RE.exec(line);
  return !!m && m[1][0] === char && m[1].length >= len;
}

export function isQuoteLine(line: string): boolean {
  return QUOTE_RE.test(line);
}

export function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Top-level fences, skipping quoted lines. O(n): an unclosed fence runs to the end of the note,
 * so the scan never revisits a line.
 */
export function scanTopLevelFences(lines: readonly string[], opts: { lenientClose?: boolean } = {}): FenceBlock[] {
  const closes = opts.lenientClose ? isCloseFenceLenient : isCloseFence;
  const blocks: FenceBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isQuoteLine(line)) {
      i++;
      continue;
    }
    const open = parseOpenFence(line);
    if (!open) {
      i++;
      continue;
    }
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (closes(lines[j], open.char, open.len)) {
        closed = true;
        break;
      }
      j++;
    }
    const endLine = closed ? j : lines.length - 1;
    blocks.push({
      startLine: i,
      endLine,
      fenceChar: open.char,
      fenceLen: open.len,
      indent: open.indent,
      info: open.info,
      lang: open.info.split(/\s+/)[0] ?? "",
      closed,
    });
    i = endLine + 1;
  }
  return blocks;
}

/** Lines that belong to a fence inside an input block's content (quotes are not special there). */
export function innerFenceMask(lines: readonly string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let i = 0;
  while (i < lines.length) {
    const open = parseOpenFence(lines[i]);
    if (!open) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && !isCloseFence(lines[j], open.char, open.len)) j++;
    const end = Math.min(j, lines.length - 1);
    for (let k = i; k <= end; k++) mask[k] = true;
    i = end + 1;
  }
  return mask;
}

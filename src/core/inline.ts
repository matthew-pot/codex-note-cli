/** Inline code spans (carried over from Claude Note CLI 0.5.1). */
export interface CodeSpan {
  start: number;
  end: number;
  ticks: number;
}
export function paragraphRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re5 = /\n(?:[ \t]*\n)+/g;
  let start = 0;
  for (let m3 = re5.exec(text); m3; m3 = re5.exec(text)) {
    ranges.push([start, m3.index]);
    start = m3.index + m3[0].length;
  }
  ranges.push([start, text.length]);
  return ranges.filter(([s2, e2]) => e2 > s2);
}
export function codeSpansIn(text: string, from: number, to4: number): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let i2 = from;
  while (i2 < to4) {
    const c2 = text[i2];
    if (c2 === "\\") {
      i2 += 2;
      continue;
    }
    if (c2 !== "`") {
      i2++;
      continue;
    }
    let n2 = 0;
    while (i2 + n2 < to4 && text[i2 + n2] === "`") n2++;
    let j4 = i2 + n2;
    let close = -1;
    while (j4 < to4) {
      if (text[j4] === "`") {
        let m3 = 0;
        while (j4 + m3 < to4 && text[j4 + m3] === "`") m3++;
        if (m3 === n2) {
          close = j4;
          break;
        }
        j4 += m3;
      } else j4++;
    }
    if (close < 0) {
      i2 += n2;
      continue;
    }
    spans.push({ start: i2, end: close + n2, ticks: n2 });
    i2 = close + n2;
  }
  return spans;
}
export function codeSpans(text: string): CodeSpan[] {
  return paragraphRanges(text).flatMap(([s2, e2]) => codeSpansIn(text, s2, e2));
}
export function maskInlineCode(text: string): string {
  const spans = codeSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let pos = 0;
  for (const s2 of spans) {
    out += text.slice(pos, s2.start) + text.slice(s2.start, s2.end).replace(/[^\n]/g, " ");
    pos = s2.end;
  }
  return out + text.slice(pos);
}
export function toCodeSpan(content: string): string {
  const single = content.replace(/\r\n?|\n|\u2028|\u2029/g, " ");
  let longest = 0;
  for (const m3 of single.matchAll(/`+/g)) longest = Math.max(longest, m3[0].length);
  const fence = "`".repeat(longest + 1);
  const pad = single.startsWith("`") || single.endsWith("`") ? " " : "";
  return fence + pad + single + pad + fence;
}
export const EVALUATED_INLINE_RE = /^\s*(?:\$?=|(?:INPUT|BUTTON|VIEW|META_BIND)\[|<%)/i;
export function toSafeCodeSpan(content: string): string {
  const c2 = EVALUATED_INLINE_RE.test(content) ? "\u200B" + content : content;
  return toCodeSpan(c2);
}

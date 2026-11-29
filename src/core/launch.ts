/** Entry points (spec 4.7): prompt bar, line-start trigger. Carried over from Claude Note CLI 0.5.1. */
import { splitLines } from "./fence";
import { isImeKey } from "./ime";
import { INPUT_LANG, findExecutableInput, outputBlockAfter, pendingInputBlock } from "./session";
export function inputBlockLines(content: string): string[] {
  const body = splitLines(content.replace(/\r\n?/g, "\n").replace(/\s+$/, ""));
  let longest = 2;
  for (const l2 of body) {
    const m3 = /^[ \t]*(`+)/.exec(l2);
    if (m3) longest = Math.max(longest, m3[1].length);
  }
  const fence = "`".repeat(longest + 1);
  return [fence + INPUT_LANG, ...body, fence];
}
export function longestRun(text: string, ch: string): number {
  let n2 = 0;
  for (const m3 of text.matchAll(new RegExp(`${ch === "~" ? "~" : "`"}+`, "g"))) n2 = Math.max(n2, m3[0].length);
  return n2;
}
export function launchContent(instruction: string, sourceLink: string | null | undefined, selection: string | null | undefined): string {
  const parts = [instruction.trim()];
  if (sourceLink) parts.push(`[[${sourceLink}]]`);
  if (selection && selection.trim() !== "") {
    const fence = "~".repeat(Math.max(3, longestRun(selection, "~") + 1));
    parts.push([fence + "text", selection.replace(/\r\n?/g, "\n").replace(/\s+$/, ""), fence].join("\n"));
  }
  return parts.join("\n\n");
}
export function setTrailingInput(lines: readonly string[], content: string): string[] {
  const block = inputBlockLines(content);
  const exec = pendingInputBlock(lines);
  if (exec) {
    const end = exec.closed ? exec.endLine : lines.length - 1;
    return [...lines.slice(0, exec.startLine), ...block, ...lines.slice(end + 1)];
  }
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return [...trimmed, "", ...block, ""];
}
export function trailingIsErrorRetry(lines: readonly string[]): boolean {
  const exec = findExecutableInput(lines);
  return !!exec && outputBlockAfter(lines, exec)?.marker?.state === "error";
}
export function trailingDraft(lines: readonly string[]): string {
  const exec = findExecutableInput(lines);
  if (!exec || exec.contentEnd < exec.contentStart) return "";
  return lines.slice(exec.contentStart, exec.contentEnd + 1).join("\n");
}
export function normalizeTriggerChars(s2: string): string {
  let out = "";
  for (let i2 = 0; i2 < s2.length; i2++) {
    const code = s2.charCodeAt(i2);
    if (code >= 65281 && code <= 65374) out += String.fromCharCode(code - 65248);
    else if (code === 12288) out += " ";
    else out += s2[i2];
  }
  return out;
}
export function parseTriggers(trigger: unknown): string[] {
  if (typeof trigger !== "string") return [];
  return [...new Set(normalizeTriggerChars(trigger).split(",").map((s2) => s2.trim()).filter((s2) => s2.length > 0))];
}
export function detectTrigger(beforeCursor: string, trigger: unknown): { length: number; rest: string } | null {
  const forms = parseTriggers(trigger);
  if (forms.length === 0) return null;
  const norm = normalizeTriggerChars(beforeCursor);
  const normLower = norm.toLowerCase();
  for (const form of forms) {
    if (!normLower.startsWith(form.toLowerCase())) continue;
    const next = norm.charAt(form.length);
    if (/[a-z0-9_-]$/i.test(form) && /[a-z0-9_-]/i.test(next)) continue;
    const lastChar = form.charAt(form.length - 1);
    if (!/[a-z0-9]/i.test(lastChar) && next === lastChar) continue;
    return { length: form.length, rest: beforeCursor.slice(form.length).replace(/^[\s\u3000]+/, "") };
  }
  return null;
}
export const LINE_PREFIX_RE = /^([ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?)/;
export function detectTriggerInLine(beforeCursor: string, trigger: unknown): { startCh: number; length: number; rest: string } | null {
  const m3 = LINE_PREFIX_RE.exec(beforeCursor);
  const startCh = m3 ? m3[1].length : 0;
  const hit = detectTrigger(beforeCursor.slice(startCh), trigger);
  if (hit) return { startCh, length: hit.length, rest: hit.rest };
  const indent = /^[ \t]*/.exec(beforeCursor)![0].length;
  if (indent === startCh) return null;
  const raw = detectTrigger(beforeCursor.slice(indent), trigger);
  return raw ? { startCh: indent, length: raw.length, rest: raw.rest } : null;
}
export function barKeyAction(e2: { key: string; isComposing: boolean; shiftKey: boolean }): "none" | "submit" {
  if (e2.key !== "Enter" || isImeKey(e2)) return "none";
  return e2.shiftKey ? "none" : "submit";
}

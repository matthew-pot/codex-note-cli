/** Tool and shell records inside output blocks (carried over from Claude Note CLI 0.5.1). */
import { t } from "../i18n";
import { inlineLiteral } from "./sanitize";
import { truncateTail } from "./prompt";
/** What a tool record line needs (backend.ts ToolRecord fits). */
export interface ToolLine {
  name: string;
  summary: string;
  sub: boolean;
  decision: string | null;
  result: { isError: boolean; text: string } | null;
}
/** What a shell record needs (controller.ts ShellResult fits). */
export interface ShellLine {
  command: string;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  output: string;
  omitted: number;
}
export function formatToolLines(tools: readonly ToolLine[], limit: number): string[] {
  const out: string[] = [];
  for (const t3 of tools) {
    const status = t3.result ? t3.result.isError ? t("toolError") : t("toolDone") : t("toolNoResult");
    out.push(`- ${t3.sub ? t("toolSub") : ""}${inlineLiteral(t3.name)} ${inlineLiteral(t3.summary)} \u2014 ${t3.decision ? `${t3.decision}${t("listSep")}` : ""}${status}`);
    const text = t3.result?.text?.replace(/\r\n?/g, "\n").trim();
    if (text) out.push(...fencedText(truncateTail(text, limit).text));
  }
  return out;
}
export function fencedText(text: string): string[] {
  const t3 = text.replace(/\r\n?/g, "\n");
  let longest = 2;
  for (const m3 of t3.matchAll(/`+/g)) longest = Math.max(longest, m3[0].length);
  const fence = "`".repeat(longest + 1);
  return [fence + "text", ...t3.split("\n"), fence];
}
export function formatShellBody(results: readonly ShellLine[]): string[] {
  const out: string[] = [];
  for (const r2 of results) {
    if (out.length > 0) out.push("");
    const status = r2.timedOut ? t("shellTimedOut") : r2.killed ? t("shellKilled") : r2.exitCode === null ? t("exitUnknown") : t("exitCode", { code: r2.exitCode });
    out.push(`${inlineLiteral("$ " + r2.command)} \u2014 ${status}${r2.omitted > 0 ? t("shellOmitted", { n: r2.omitted }) : ""}`);
    const text = r2.output.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    out.push(...text ? fencedText(text) : [t("noOutput")]);
  }
  return out;
}

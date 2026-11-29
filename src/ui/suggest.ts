/**
 * Completion in the executable input block (spec 5.2):
 *   "/"   every "/" command of Codex's list, with its description
 *   "--"  the flags of the Codex CLI command being typed ("/codex …", "!codex …") and of "/" commands
 *   sub-commands after "/codex " and "!codex "
 *   "$"   skills
 * Descriptions are in the interface language (core/commands.ts lists the keys).
 */
import { App, Editor, EditorPosition, EditorSuggest, EditorSuggestContext, EditorSuggestTriggerInfo, TFile } from "obsidian";
import { t } from "../i18n";
import { findExecutableInput } from "../core/session";
import { CLI_PATHS, cliCompletion, cliKey, cliPathCompletion, dashCompletion, slashFlagCompletion, slashNames } from "../core/commands";
import { detectTriggerInLine } from "../core/launch";

export type SuggestKind = "slash" | "skill" | "flag" | "sub" | "cmd" | "file";

export interface Suggestion {
  kind: SuggestKind;
  name: string;
  hint: string;
  description: string;
  /** Text put after the name when it is chosen (" " or "="). */
  after?: string;
  /** The whole text to insert instead of name + after (a Codex CLI command chosen from a "codex" line). */
  insert?: string;
}

/** Codex CLI commands as suggestions: "exec resume" is shown as "codex exec resume" and inserted after `lead`. */
export function cliPathSuggestions(paths: readonly string[], lead: string): Suggestion[] {
  return paths.map((p) => ({ kind: "cmd" as const, name: p, hint: "", description: t(cliKey(p)), insert: `${lead}${p}${p ? " " : ""}` }));
}

/** Every name that can follow "/": commands in the order of the table, aliases right after their command. */
export function slashSuggestions(): Suggestion[] {
  return slashNames().map(({ name, canonical, spec }) => ({ kind: "slash" as const, name, hint: spec.hint ?? "", description: t(`desc_${canonical}`) }));
}

/** Flags and sub-commands at the end of `before` (the line up to the cursor), or null. */
export function lineSuggestions(before: string, firstLine = true): { kind: "flag" | "sub" | "cmd"; query: string; start: number; items: Suggestion[] } | null {
  // an input that starts with "--": the global flags of the Codex CLI
  const dash = firstLine ? dashCompletion(before) : null;
  if (dash) return { kind: "flag", query: dash.query, start: dash.from, items: dash.candidates.map((f) => ({ kind: "flag" as const, name: f.name, hint: [f.value, f.short ? `(${f.short})` : ""].filter(Boolean).join(" "), description: t(f.key), after: " " })) };
  const whole = cliPathCompletion(before, firstLine);
  if (whole) {
    const items = cliPathSuggestions(whole.paths, whole.lead);
    // nothing matches once an argument is being typed ("/codex exec fix the bug"): no list then
    if (filterSuggestions(items, whole.query).length > 0) return { kind: "cmd", query: whole.query, start: whole.from, items };
    if (whole.lead) return null;
  }
  const cli = cliCompletion(before);
  if (cli?.kind === "flag") {
    return {
      kind: "flag",
      query: cli.query,
      start: cli.from,
      items: cli.candidates.map((f) => ({ kind: "flag" as const, name: f.name, hint: [f.value, f.short ? `(${f.short})` : ""].filter(Boolean).join(" "), description: t(f.key), after: " " })),
    };
  }
  if (cli?.kind === "sub") {
    return { kind: "sub", query: cli.query, start: cli.from, items: cli.subs.map((name) => ({ kind: "sub" as const, name, hint: "", description: t(cliKey(cli.path ? `${cli.path} ${name}` : name)), after: " " })) };
  }
  const sf = slashFlagCompletion(before);
  if (sf) return { kind: "flag", query: sf.query, start: sf.from, items: sf.candidates.map((f) => ({ kind: "flag" as const, name: f.name, hint: f.value ? `=${f.value}` : "", description: t(f.key), after: f.value ? "=" : " " })) };
  return null;
}

/**
 * "@": files whose name starts with the query first, then those whose path contains it (at most 50).
 * A path with a space is inserted in double quotes.
 */
export function fileSuggestions(paths: readonly string[], query: string): Suggestion[] {
  const q = query.toLowerCase();
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  const first = paths.filter((p) => base(p).startsWith(q));
  const rest = q ? paths.filter((p) => !base(p).startsWith(q) && p.toLowerCase().includes(q)) : [];
  return [...first, ...rest].slice(0, 50).map((p) => ({ kind: "file" as const, name: p, hint: "", description: "", insert: `${/\s/.test(p) ? `"${p}"` : p} ` }));
}

/** After "/": the "/" commands; once "codex" is typed in full, every Codex CLI command follows it. */
export function slashAndCli(query: string): Suggestion[] {
  const slash = filterSuggestions(slashSuggestions(), query);
  return query === "codex" ? [...slash, ...cliPathSuggestions(CLI_PATHS, "codex ")] : slash;
}

/** First sentence, at most `max` characters (skill descriptions stay in their own language). */
export function firstSentence(text: string, max = 80): string {
  const s0 = text.replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?。！？।۔])(?:\s|$)/.exec(s0);
  const s = m ? m[1] : s0;
  return [...s].length > max ? [...s].slice(0, max - 1).join("") + "…" : s;
}

/** Ranking: prefix matches first, then substring matches; stable otherwise. */
export function filterSuggestions(all: readonly Suggestion[], query: string): Suggestion[] {
  const q = query.toLowerCase();
  const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return [...starts, ...contains];
}

/** "/" only at the very start of the block; "$" at a word start anywhere outside code. */
export function completionQuery(lines: readonly string[], line: number, ch: number, trigger = ""): { kind: SuggestKind; query: string; start: number; items?: Suggestion[] } | null {
  const exec = findExecutableInput(lines);
  if (!exec || line < exec.contentStart || line > exec.contentEnd) return null;
  const before = (lines[line] ?? "").slice(0, ch);
  if (trigger && detectTriggerInLine(before, trigger)) return null;
  // flags and sub-commands: a "/" command line is the first line of the block, a "!codex" line can be any line
  let first = true;
  for (let i = exec.contentStart; i < line; i++) if ((lines[i] ?? "").trim() !== "") first = false;
  if (before.startsWith("!") || (first && (before.startsWith("/") || before.startsWith("codex") || before.startsWith("--")))) {
    const ls = lineSuggestions(before, first);
    if (ls) return ls;
  }
  const skill = /(^|[\s(])\$([A-Za-z0-9_.:-]*)$/.exec(before);
  if (skill) {
    // not inside an inline code span on this line
    const ticks = (before.match(/`/g) ?? []).length;
    if (ticks % 2 === 0) return { kind: "skill", query: skill[2], start: before.length - skill[2].length };
  }
  // "@": a file of the working folder; the "@" itself is replaced by the path
  const at = /(^|[\s(])@([^\s@]*)$/.exec(before);
  if (at && (before.match(/`/g) ?? []).length % 2 === 0) return { kind: "file", query: at[2], start: before.length - at[2].length - 1 };
  for (let i = exec.contentStart; i < line; i++) if ((lines[i] ?? "").trim() !== "") return null;
  const m = /^\/([^\s/]*)$/.exec(before);
  return m ? { kind: "slash", query: m[1], start: 1 } : null;
}

export class CommandSuggest extends EditorSuggest<Suggestion> {
  constructor(
    app: App,
    private readonly skills: (file: TFile) => Promise<Array<{ name: string; description: string }>>,
    private readonly noteEdit: (path: string, text: string) => void,
    private readonly getTrigger: () => string = () => "",
    private readonly files: (file: TFile) => Promise<string[]> = async () => [],
  ) {
    super(app);
    // Tab takes the highlighted entry, as in Codex's own list (Enter does so already)
    (this as any).scope?.register?.([], "Tab", (e: KeyboardEvent) => {
      const list = (this as any).suggestions;
      // an internal of Obsidian: where it is missing, Tab keeps its usual meaning
      if (typeof list?.useSelectedItem !== "function") return;
      list.useSelectedItem(e);
      return false;
    });
  }

  private kind: SuggestKind = "slash";
  private items: Suggestion[] = [];

  onTrigger(cursor: EditorPosition, editor: Editor, _file: TFile | null): EditorSuggestTriggerInfo | null {
    const lines = editor.getValue().replace(/\r\n?/g, "\n").split("\n");
    const q = completionQuery(lines, cursor.line, cursor.ch, this.getTrigger());
    if (!q) return null;
    this.kind = q.kind;
    this.items = q.items ?? [];
    return { start: { line: cursor.line, ch: q.start }, end: cursor, query: q.query };
  }

  async getSuggestions(ctx: EditorSuggestContext): Promise<Suggestion[]> {
    if (this.kind === "slash") return slashAndCli(ctx.query);
    if (this.kind === "flag" || this.kind === "sub" || this.kind === "cmd") return filterSuggestions(this.items, ctx.query);
    if (this.kind === "file") return fileSuggestions(ctx.file ? await this.files(ctx.file).catch(() => []) : [], ctx.query);
    const list = ctx.file ? await this.skills(ctx.file).catch(() => []) : [];
    return filterSuggestions(
      list.map((s) => ({ kind: "skill" as const, name: s.name, hint: "", description: firstSentence(s.description) })),
      ctx.query,
    ).slice(0, 100);
  }

  renderSuggestion(value: Suggestion, el: HTMLElement): void {
    const prefix = value.kind === "slash" ? "/" : value.kind === "skill" ? "$" : value.kind === "flag" ? "--" : value.kind === "cmd" ? (value.name ? "codex " : "codex") : value.kind === "file" ? "@" : "";
    el.createDiv({ text: prefix + value.name + (value.hint ? (value.hint.startsWith("=") ? "" : " ") + value.hint : "") });
    if (value.description) el.createDiv({ text: value.description, cls: "cxcli-suggest-desc" });
  }

  selectSuggestion(value: Suggestion): void {
    const ctx = this.context;
    if (!ctx) return;
    ctx.editor.replaceRange(value.insert ?? value.name + (value.after ?? " "), ctx.start, ctx.end);
    if (ctx.file) this.noteEdit(ctx.file.path, ctx.editor.getValue());
  }
}

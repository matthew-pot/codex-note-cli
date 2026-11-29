/** Clickable [[links]] inside input blocks, and [[ completion there (carried over from Claude Note CLI 0.5.1). */
import { App, Editor, EditorPosition, EditorSuggest, EditorSuggestContext, EditorSuggestTriggerInfo, Keymap, TAbstractFile, TFile, editorInfoField, editorLivePreviewField, prepareFuzzySearch } from "obsidian";
import { EditorState, Prec, Range, StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import type { LinkRef } from "../core/input";
import { t } from "../i18n";
import { inputLinkRanges } from "../core/input";
import { findInputBlocks } from "../core/session";
import { innerFenceMask } from "../core/fence";
import { maskInlineCode } from "../core/inline";
import { docLines } from "./panel";
export const inputLinkRefresh = StateEffect.define<null>();
export class InputLinkViews {
  views = new Set<EditorView>();
  refresh() {
    for (const v4 of this.views) v4.dispatch({ effects: inputLinkRefresh.of(null) });
  }
};
export function modName(): string {
  return process.platform === "darwin" ? "Cmd" : "Ctrl";
}
export function resolveInputLink(app: App, link: LinkRef, sourcePath: string): TAbstractFile | null {
  if (link.target === "") return app.vault.getAbstractFileByPath(sourcePath);
  return app.metadataCache.getFirstLinkpathDest(link.target, sourcePath);
}
export function inputLinkDecorations(app: App, state: EditorState): DecorationSet {
  const file = state.field(editorInfoField, false)?.file ?? null;
  const lines = docLines(state.doc);
  const marks: Range<Decoration>[] = [];
  for (const b3 of findInputBlocks(lines)) {
    if (b3.contentEnd < b3.contentStart || b3.contentEnd >= state.doc.lines) continue;
    const base = state.doc.line(b3.contentStart + 1).from;
    for (const r2 of inputLinkRanges(lines.slice(b3.contentStart, b3.contentEnd + 1).join("\n"))) {
      const found = !!resolveInputLink(app, r2, file?.path ?? "");
      marks.push(
        Decoration.mark({
          class: found ? "cxcli-input-link" : "cxcli-input-link is-unresolved",
          attributes: { "data-cxcli-href": r2.raw, "data-cxcli-from": String(base + r2.from), "data-cxcli-to": String(base + r2.to), title: found ? t("inputLinkHint", { mod: modName() }) : t("inputLinkMissing") }
        }).range(base + r2.from, base + r2.to)
      );
    }
  }
  return Decoration.set(marks, true);
}
export function linkElOf(e2: Event): Element | null {
  const el4 = e2.target as { closest?: unknown } | null;
  return el4 && typeof el4.closest === "function" ? (el4 as Element).closest(".cxcli-input-link") : null;
}
/**
 * 入力ブロックのリンクのクリック。ライブプレビューでは、ふつうのクリックで開く（カーソルがそのリンクの中にあるときは編集のため開かない）。
 * ソース表示では Cmd/Ctrl+クリックだけで開く（Obsidian のリンクと同じ）。Cmd/Ctrl+クリックは新しいタブ。閲覧表示ではクリックで開く。
 * エディターでは mousedown で、閲覧表示では click で開く。開いたら true
 */
export function handleInputLinkPointer(app: App, e2: MouseEvent): boolean {
  if (e2.button !== 0 || e2.defaultPrevented) return false;
  const el4 = linkElOf(e2);
  if (!el4) return false;
  const href = el4.getAttribute("data-cxcli-href") ?? "";
  const pane = Keymap.isModEvent(e2);
  const editorEl = el4.closest(".cm-editor");
  let sourcePath: string;
  if (editorEl) {
    if (e2.type !== "mousedown") return false;
    const view = EditorView.findFromDOM(editorEl as HTMLElement);
    if (!view) return false;
    if (!pane) {
      if (view.state.field(editorLivePreviewField, false) === false) return false;
      const from = Number(el4.getAttribute("data-cxcli-from"));
      const to = Number(el4.getAttribute("data-cxcli-to"));
      const head = view.state.selection.main.head;
      if (view.hasFocus && head > from && head < to) return false;
    }
    sourcePath = (view.state.field(editorInfoField, false)?.file ?? app.workspace.getActiveFile())?.path ?? "";
  } else {
    if (e2.type !== "click") return false;
    sourcePath = el4.getAttribute("data-cxcli-source") ?? "";
  }
  e2.preventDefault();
  e2.stopImmediatePropagation();
  void app.workspace.openLinkText(href, sourcePath, pane);
  return true;
}
/** 入力ブロックの中の [[ ]] を、リンクの色で示す。Cmd/Ctrl+クリックで開き、Cmd/Ctrl を押しながら重ねるとページプレビュー */
export function inputLinkExtension(app: App, reg: InputLinkViews) {
  const plugin = ViewPlugin.fromClass(
    class {
      view: EditorView;
      hover: { hoverPopover: unknown };
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.view = view;
        this.hover = { hoverPopover: null };
        this.decorations = inputLinkDecorations(app, view.state);
        reg.views.add(view);
      }
      update(u2: ViewUpdate) {
        if (u2.docChanged || u2.transactions.some((tr4) => tr4.effects.some((e2) => e2.is(inputLinkRefresh)))) this.decorations = inputLinkDecorations(app, u2.state);
      }
      destroy() {
        reg.views.delete(this.view);
      }
    },
    {
      decorations: (p3) => p3.decorations,
      eventHandlers: {
        mousedown(e2: MouseEvent) {
          return handleInputLinkPointer(app, e2);
        },
        mouseover(this: { hover: { hoverPopover: unknown } }, e2: MouseEvent, view: EditorView) {
          const el4 = linkElOf(e2);
          if (!el4) return false;
          const file = view.state.field(editorInfoField, false)?.file ?? app.workspace.getActiveFile();
          app.workspace.trigger("hover-link", { event: e2, source: "editor", hoverParent: this.hover, targetEl: el4, linktext: el4.getAttribute("data-cxcli-href") ?? "", sourcePath: file?.path ?? "" });
          return false;
        }
      }
    }
  );
  return Prec.high(plugin);
}
/** 閲覧表示：cxcli のコードブロックの中の [[ ]] を、クリックで開けるリンクにする（文字は変えない） */
export function linkifyInputCode(app: App, code: Element, sourcePath: string): void {
  const nodes = Array.from(code.childNodes);
  if (nodes.length === 0 || nodes.some((n2) => n2.nodeType !== 3)) return;
  const text = code.textContent ?? "";
  const ranges = inputLinkRanges(text);
  if (ranges.length === 0) return;
  const doc = code.ownerDocument;
  const frag = doc.createDocumentFragment();
  const hover = { hoverPopover: null };
  let pos = 0;
  for (const r2 of ranges) {
    if (r2.from > pos) frag.append(doc.createTextNode(text.slice(pos, r2.from)));
    const a2 = doc.createElement("a");
    const found = !!resolveInputLink(app, r2, sourcePath);
    a2.className = found ? "cxcli-input-link" : "cxcli-input-link is-unresolved";
    a2.textContent = text.slice(r2.from, r2.to);
    a2.setAttribute("role", "link");
    a2.setAttribute("data-cxcli-href", r2.raw);
    a2.setAttribute("data-cxcli-source", sourcePath);
    if (!found) a2.setAttribute("title", t("inputLinkMissing"));
    a2.addEventListener("click", (e2) => void handleInputLinkPointer(app, e2));
    a2.addEventListener("mouseover", (e2) => {
      app.workspace.trigger("hover-link", { event: e2, source: "preview", hoverParent: hover, targetEl: a2, linktext: r2.raw, sourcePath });
    });
    frag.append(a2);
    pos = r2.to;
  }
  if (pos < text.length) frag.append(doc.createTextNode(text.slice(pos)));
  code.replaceChildren(frag);
}
/** 入力ブロックの中で [[ を打ったときのファイル名の補完（Obsidian の補完はコードブロックの中では出ないため） */
export class InputLinkSuggest extends EditorSuggest<TFile> {
  constructor(app: App, noteEdit: (path: string, text: string) => void) {
    super(app);
    this.noteEdit = noteEdit;
    this.limit = 50;
  }
  noteEdit: (path: string, text: string) => void;
  onTrigger(cursor: EditorPosition, editor: Editor, _file2: TFile | null): EditorSuggestTriggerInfo | null {
    const lines = editor.getValue().replace(/\r\n?/g, "\n").split("\n");
    const block = findInputBlocks(lines).find((b3) => cursor.line >= b3.contentStart && cursor.line <= b3.contentEnd);
    if (!block) return null;
    if (innerFenceMask(lines.slice(block.contentStart, block.contentEnd + 1))[cursor.line - block.contentStart]) return null;
    const before = (lines[cursor.line] ?? "").slice(0, cursor.ch);
    if (before.startsWith("!") && !/^!\[\[/.test(before)) return null;
    const m3 = /\[\[([^[\]|#^\n]*)$/.exec(before);
    if (!m3 || maskInlineCode(before).slice(m3.index, m3.index + 2) !== "[[") return null;
    return { start: { line: cursor.line, ch: m3.index + 2 }, end: cursor, query: m3[1] };
  }
  getSuggestions(ctx: EditorSuggestContext): TFile[] {
    const files = this.app.vault.getFiles();
    const q4 = ctx.query.trim();
    if (!q4) return [...files].sort((a2, b3) => (b3.stat?.mtime ?? 0) - (a2.stat?.mtime ?? 0)).slice(0, this.limit);
    const match = prepareFuzzySearch(q4);
    return files.map((f3) => ({ f: f3, m: match(f3.extension === "md" ? f3.path.slice(0, -3) : f3.path) })).filter((x2) => x2.m).sort((a2, b3) => b3.m!.score - a2.m!.score).slice(0, this.limit).map((x2) => x2.f);
  }
  renderSuggestion(f3: TFile, el4: HTMLElement): void {
    el4.createDiv({ text: f3.extension === "md" ? f3.basename : f3.name });
    const folder = f3.parent?.path;
    if (folder && folder !== "/") el4.createDiv({ text: folder, cls: "cxcli-suggest-desc" });
  }
  selectSuggestion(f3: TFile): void {
    const ctx = this.context;
    if (!ctx) return;
    const linktext = this.app.metadataCache.fileToLinktext(f3, ctx.file?.path ?? "", true);
    const close = ctx.editor.getLine(ctx.end.line).slice(ctx.end.ch).startsWith("]]") ? "" : "]]";
    ctx.editor.replaceRange(linktext + close, ctx.start, ctx.end);
    ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + linktext.length + 2 });
    if (ctx.file) this.noteEdit(ctx.file.path, ctx.editor.getValue());
  }
};

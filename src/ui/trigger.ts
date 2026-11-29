/** Line-start trigger (spec 4.7; carried over from Claude Note CLI 0.5.1). */
import { EditorSuggest } from "obsidian";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { t } from "../i18n";
import { innerFenceMask, splitLines } from "../core/fence";
import { indexDoc, findExecutableInput, inFenceAt } from "../core/session";
import { detectTrigger, detectTriggerInLine } from "../core/launch";
import { docLines } from "./panel";
export function triggerBlockedAt(lines, line) {
  const exec = findExecutableInput(lines);
  if (exec && line >= exec.contentStart && line <= exec.contentEnd) {
    for (let i2 = exec.contentStart; i2 < line; i2++) {
      if ((lines[i2] ?? "").trim() !== "") return true;
    }
    const inner = lines.slice(exec.contentStart, exec.contentEnd + 1);
    return !!innerFenceMask(inner)[line - exec.contentStart];
  }
  const idx = indexDoc(lines);
  const last = idx.inputs[idx.inputs.length - 1];
  return inFenceAt(lines, line) || (!!last && !last.closed && line > last.startLine);
}
export class TriggerSuggest extends EditorSuggest<any> {
  constructor(app, getTrigger, launch) {
    super(app);
    this.getTrigger = getTrigger;
    this.launch = launch;
  }
  // 注意：EditorSuggest が内部で使う trigger・isOpen と同じ名前のプロパティを持たせない
  getTrigger;
  launch;
  popupOpen = false;
  open() {
    super.open();
    this.popupOpen = true;
  }
  close() {
    super.close();
    this.popupOpen = false;
  }
  /** Obsidian 標準の「スラッシュコマンド」より先に判定されるよう、候補の一覧の先頭へ移す（内部の配列。無ければ何もしない） */
  prioritize() {
    const list = (this.app.workspace as any).editorSuggest?.suggests;
    if (!Array.isArray(list)) return;
    const idx = list.indexOf(this);
    if (idx > 0) {
      list.splice(idx, 1);
      list.unshift(this);
    }
  }
  onTrigger(cursor, editor, _file2) {
    const before = editor.getLine(cursor.line).slice(0, cursor.ch);
    const hit = detectTriggerInLine(before, this.getTrigger());
    if (!hit) return null;
    if (triggerBlockedAt(splitLines(editor.getValue()), cursor.line)) return null;
    return { start: { line: cursor.line, ch: hit.startCh }, end: cursor, query: hit.rest };
  }
  getSuggestions(ctx) {
    return [{ rest: ctx.query }];
  }
  renderSuggestion(item, el4) {
    el4.createDiv({ text: t("triggerItem") });
    if (item.rest) el4.createDiv({ text: item.rest, cls: "cxcli-suggest-desc" });
  }
  selectSuggestion(item) {
    const ctx = this.context;
    if (!ctx) return;
    ctx.editor.replaceRange("", ctx.start, ctx.end);
    this.launch(item.rest, ctx.editor, ctx.file);
  }
};
export function handleTriggerEnter(event, view, suggest, getTrigger, launch) {
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing || event.keyCode === 229 || view.composing) return false;
  const doc = view.dom.ownerDocument;
  if (doc.querySelector(".modal-container, .menu")) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  const line = view.state.doc.lineAt(sel.head);
  if (line.text.slice(sel.head - line.from).trim() !== "") return false;
  const hit = detectTriggerInLine(line.text.slice(0, sel.head - line.from), getTrigger());
  if (!hit) return false;
  if (doc.querySelector(".suggestion-container") && !suggest.popupOpen && hit.rest !== "") return false;
  if (triggerBlockedAt(docLines(view.state.doc), line.number - 1)) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    suggest.close();
    suggest.app.workspace.editorSuggest?.currentSuggest?.close?.();
  } catch {
  }
  view.dispatch({ changes: { from: line.from + hit.startCh, to: sel.head, insert: "" }, userEvent: "delete" });
  launch(view, hit.rest);
  return true;
}
export function triggerEnterExtension(suggest, getTrigger, launch) {
  return Prec.highest(
    EditorView.domEventHandlers({
      keydown: (event, view) => handleTriggerEnter(event, view, suggest, getTrigger, launch)
    })
  );
}
export function triggerComposeExtension(getTrigger, launch, refreshSuggest) {
  let startPos = -1;
  return EditorView.domEventHandlers({
    compositionstart: (_e4, view) => {
      startPos = view.state.selection.main.head;
      return false;
    },
    compositionend: (_e4, view) => {
      const began = startPos;
      startPos = -1;
      window.setTimeout(() => {
        if (view.composing || !view.dom.isConnected) return;
        const head = view.state.selection.main.head;
        const line = view.state.doc.lineAt(head);
        const hit = detectTriggerInLine(line.text.slice(0, head - line.from), getTrigger());
        if (!hit) return;
        if (triggerBlockedAt(docLines(view.state.doc), line.number - 1)) return;
        const from = line.from + hit.startCh;
        if (hit.rest === "") {
          if (began < from || began >= from + hit.length) return;
          view.dispatch({ changes: { from, to: head, insert: "" }, userEvent: "delete" });
          launch(view, "");
        } else {
          refreshSuggest?.(view);
        }
      }, 0);
      return false;
    }
  });
}

/** Mod+Enter runs the executable input block (carried over from Claude Note CLI 0.5.1). */
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { classifyCursor } from "../core/session";
import { docLines } from "./panel";
export function decideRunKey(event, view) {
  if (event.key !== "Enter") return "ignore";
  const mod = process.platform === "darwin" ? event.metaKey : event.ctrlKey;
  if (!mod || event.shiftKey || event.altKey) return "ignore";
  if (event.isComposing || event.keyCode === 229 || view.composing) return "composing";
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const target = classifyCursor(docLines(view.state.doc), line);
  if (target.kind === "none") return "outside";
  if (target.kind === "executable") return "run";
  return target.kind;
}
export function diagOf(layer, event, view, decision) {
  return {
    layer,
    key: event.key,
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    isComposing: event.isComposing,
    keyCode: event.keyCode,
    viewComposing: view.composing,
    defaultPrevented: event.defaultPrevented,
    decision
  };
}
export function handleRunKey(layer, event, view, h4) {
  const decision = decideRunKey(event, view);
  if (decision !== "ignore") h4.onDiag?.(diagOf(layer, event, view, decision));
  if (decision === "ignore" || decision === "composing" || decision === "outside") return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (decision === "past") h4.onPast();
  else if (decision === "unclosed") h4.onUnclosed();
  else if (decision === "running") h4.onRunning();
  else h4.onRun(view);
  return true;
}
export function runKeyExtension(h4) {
  return Prec.highest(
    EditorView.domEventHandlers({
      keydown(event, view) {
        return handleRunKey("editor", event, view, h4);
      }
    })
  );
}

/** Mod+Enter runs the executable input block (carried over from Claude Note CLI 0.5.1). */
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { classifyCursor } from "../core/session";
import { docLines } from "./panel";
import { isImeKey } from "../core/ime";
export type RunKeyDecision = "ignore" | "composing" | "outside" | "run" | "past" | "unclosed" | "running";
export interface RunKeyHandlers {
  onRun(view: EditorView): void;
  onPast(): void;
  onUnclosed(): void;
  onRunning(): void;
  onDiag?(d: ReturnType<typeof diagOf>): void;
}
export function decideRunKey(event: KeyboardEvent, view: EditorView): RunKeyDecision {
  if (event.key !== "Enter") return "ignore";
  const mod = process.platform === "darwin" ? event.metaKey : event.ctrlKey;
  if (!mod || event.shiftKey || event.altKey) return "ignore";
  if (isImeKey(event) || view.composing) return "composing";
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const target = classifyCursor(docLines(view.state.doc), line);
  if (target.kind === "none") return "outside";
  if (target.kind === "executable") return "run";
  return target.kind;
}
export function diagOf(layer: string, event: KeyboardEvent, view: EditorView, decision: RunKeyDecision) {
  return {
    layer,
    key: event.key,
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    isComposing: event.isComposing,
    viewComposing: view.composing,
    defaultPrevented: event.defaultPrevented,
    decision
  };
}
export function handleRunKey(layer: string, event: KeyboardEvent, view: EditorView, h4: RunKeyHandlers): boolean {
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
export function runKeyExtension(h4: RunKeyHandlers) {
  return Prec.highest(
    EditorView.domEventHandlers({
      keydown(event, view) {
        return handleRunKey("editor", event, view, h4);
      }
    })
  );
}

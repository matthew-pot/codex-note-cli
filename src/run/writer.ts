/** Reading and writing session notes (carried over from Claude Note CLI 0.5.1; spec 4.3). */
import { MarkdownView, TFile, App } from "obsidian";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { cmOf } from "../ui/internals";
import { splitLines } from "../core/fence";
import { ownWrite } from "../ui/panel";
export function viewsFor(app: App, file: TFile): MarkdownView[] {
  const out: MarkdownView[] = [];
  app.workspace.iterateAllLeaves((leaf) => {
    const v4 = leaf.view;
    if (v4 instanceof MarkdownView && v4.file?.path === file.path) out.push(v4);
  });
  return out;
}
export function editorsFor(app: App, file: TFile): EditorView[] {
  const out: EditorView[] = [];
  for (const v4 of viewsFor(app, file)) {
    if (v4.getMode() === "preview") continue;
    const cm = cmOf(v4.editor);
    if (cm) out.push(cm);
  }
  return out;
}
export async function flushViews(app: App, file: TFile): Promise<void> {
  for (const v4 of viewsFor(app, file)) {
    try {
      await v4.save();
    } catch (e2) {
      console.warn("[codex-note-cli] failed to save the view", e2);
    }
  }
}
export async function readLines(app: App, file: TFile): Promise<string[]> {
  const cm = editorsFor(app, file)[0];
  if (cm) return splitLines(cm.state.doc.toString());
  await flushViews(app, file);
  return splitLines(await app.vault.read(file));
}
export function isHighSurrogate(code: number): boolean {
  return code >= 55296 && code <= 56319;
}
export function isLowSurrogate(code: number): boolean {
  return code >= 56320 && code <= 57343;
}
export async function updateNote(app: App, file: TFile, fn3: (lines: string[]) => string[] | null): Promise<boolean> {
  const cm = editorsFor(app, file)[0];
  if (cm) {
    const before = cm.state.doc.toString();
    const next = fn3(splitLines(before));
    if (!next) return false;
    const after = next.join("\n");
    if (after === before) return true;
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    if (start > 0 && (isLowSurrogate(before.charCodeAt(start)) || isLowSurrogate(after.charCodeAt(start)))) start--;
    let endB = before.length;
    let endA = after.length;
    while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
      endB--;
      endA--;
    }
    if (endB < before.length && endA < after.length && (isHighSurrogate(before.charCodeAt(endB - 1)) || isHighSurrogate(after.charCodeAt(endA - 1)))) {
      endB++;
      endA++;
    }
    cm.dispatch({
      changes: { from: start, to: endB, insert: after.slice(start, endA) },
      annotations: [Transaction.addToHistory.of(false), ownWrite.of(true)]
    });
    return true;
  }
  await flushViews(app, file);
  let changed = false;
  await app.vault.process(file, (text: string) => {
    const next = fn3(splitLines(text));
    if (!next) return text;
    changed = true;
    const newline = text.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    return next.join(newline);
  });
  return changed;
}

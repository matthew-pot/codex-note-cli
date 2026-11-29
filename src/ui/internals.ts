/**
 * The few parts of Obsidian this plugin uses that are not in its public API, in one place and with
 * types. Each accessor tolerates the part being absent (it returns null or does nothing), so a
 * change in Obsidian degrades the feature instead of breaking the plugin.
 */
import type { App, Editor, TFile, WorkspaceLeaf } from "obsidian";
import type { EditorView } from "@codemirror/view";

/** The CodeMirror 6 view behind an Obsidian editor (`Editor#cm`). */
export function cmOf(editor: Editor | null | undefined): EditorView | null {
  const cm = (editor as unknown as { cm?: unknown } | null | undefined)?.cm;
  return cm && typeof cm === "object" ? (cm as EditorView) : null;
}

/** Obsidian's manager of editor suggestion popups (`Workspace#editorSuggest`). */
interface EditorSuggestManager {
  suggests?: unknown[];
  currentSuggest?: { close?: () => void } | null;
  trigger?: (editor: Editor, file: TFile | null, force: boolean) => void;
}
export function editorSuggestManager(app: App): EditorSuggestManager | null {
  const m = (app.workspace as unknown as { editorSuggest?: unknown }).editorSuggest;
  return m && typeof m === "object" ? m : null;
}

/** A value of the vault's own settings (`Vault#getConfig`), e.g. "vimMode". */
export function vaultConfig(app: App, key: string): unknown {
  const v = app.vault as unknown as { getConfig?: (key: string) => unknown };
  return typeof v.getConfig === "function" ? v.getConfig(key) : undefined;
}

/** The ids of the enabled community plugins (`App#plugins.enabledPlugins`). */
export function enabledPluginIds(app: App): ReadonlySet<string> {
  const ids = (app as unknown as { plugins?: { enabledPlugins?: unknown } }).plugins?.enabledPlugins;
  return ids instanceof Set ? (ids as Set<string>) : new Set();
}

/** Redraw a tab's title after its view changed it (`WorkspaceLeaf#updateHeader`). */
export function updateLeafHeader(leaf: WorkspaceLeaf): void {
  const l = leaf as unknown as { updateHeader?: () => void };
  if (typeof l.updateHeader === "function") l.updateHeader();
}

/** The list inside an editor suggestion popup (`PopoverSuggest#suggestions`). */
export function suggestionList(suggest: object): { useSelectedItem: (e: KeyboardEvent) => void } | null {
  const list = (suggest as { suggestions?: { useSelectedItem?: unknown } }).suggestions;
  return list && typeof list.useSelectedItem === "function" ? (list as { useSelectedItem: (e: KeyboardEvent) => void }) : null;
}

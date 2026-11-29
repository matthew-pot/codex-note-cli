// Minimal stand-ins so modules that import CodeMirror can load under node.
export class Annotation { static define() { return { of: (v: unknown) => v }; } }
export class StateEffect { static define() { return { of: (v: unknown) => ({ value: v, is: () => false }) }; } }
export const StateField = { define: (x: unknown) => x };
export const EditorState = { transactionFilter: { of: (x: unknown) => x } };
export const Transaction = { addToHistory: { of: (x: unknown) => x }, userEvent: {} };
export const Prec = { high: (x: unknown) => x, highest: (x: unknown) => x };
export class Text {}
export class WidgetType {}
export const Decoration = { none: [], set: (x: unknown) => x, mark: () => ({ range: () => ({}) }), widget: () => ({ range: () => ({}) }) };
export const EditorView = { decorations: { from: (x: unknown) => x }, domEventHandlers: (x: unknown) => x, updateListener: { of: (x: unknown) => x }, findFromDOM: () => null };
export const ViewPlugin = { define: (x: unknown) => x, fromClass: (x: unknown) => x };

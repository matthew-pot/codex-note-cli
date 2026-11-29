/**
 * The live panel under a running output block, approval and question cards, and the editor lock
 * (spec 4.3, 7.1). Carried over from Claude Note CLI 0.5.1 with Codex's card kinds.
 * The editor extension shares one line array and one note index per document version, and the
 * tamper check is memoised per block body, so typing in a long session note stays O(edit).
 */
import { Annotation, EditorState, StateEffect, StateField, Transaction, Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { t, useWidePunct, clipText } from "../i18n";
import { splitLines } from "../core/fence";
import { indexDoc, isOutputTampered } from "../core/session";
export const ownWrite = Annotation.define();
export class RunPanel {
  constructor(onAbort) {
    this.onAbort = onAbort;
  }
  onAbort;
  static seq = 0;
  id = ++RunPanel.seq;
  phase = t("phaseStarting");
  text = "";
  tools: any[] = [];
  pending: Array<{ id: number; card: Card; resolve: (a: CardAnswer) => void }> = [];
  listeners = new Set<() => void>();
  nextCard = 1;
  subscribe(fn3) {
    this.listeners.add(fn3);
    return () => this.listeners.delete(fn3);
  }
  emit() {
    for (const f3 of this.listeners) f3();
  }
  setPhase(p3) {
    this.phase = p3;
    this.emit();
  }
  appendText(t3) {
    this.text += t3;
    this.emit();
  }
  upsertTool(r2) {
    const i2 = this.tools.findIndex((x2) => x2.id === r2.id);
    if (i2 >= 0) this.tools[i2] = { ...r2 };
    else this.tools.push({ ...r2 });
    this.emit();
  }
  /**
   * カードを出し、答えを待つ。先に答えた側（ウィジェットかダイアログ）だけを採る。
   * timeoutMs が正なら、その時間で答えがなければ拒否（質問なら取り消し）として閉じる
   */
  ask(card: Card, signal?: AbortSignal, timeoutMs = 0): Promise<CardAnswer> {
    return new Promise<CardAnswer>((resolve5) => {
      const id4 = this.nextCard++;
      let done = false;
      let timer: any = null;
      const onAbort = () => finish(card.kind === "approval" ? { kind: "deny", message: "" } : { kind: "cancel" });
      const finish = (a2: CardAnswer) => {
        signal?.removeEventListener("abort", onAbort);
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.pending = this.pending.filter((p3) => p3.id !== id4);
        this.emit();
        resolve5(a2);
      };
      this.pending.push({ id: id4, card, resolve: finish });
      if (signal?.aborted) {
        finish(card.kind === "approval" ? { kind: "deny", message: "" } : { kind: "cancel" });
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(
          () => finish(card.kind === "approval" ? { kind: "deny", message: "" } : { kind: "cancel" }),
          timeoutMs
        );
      }
      this.emit();
    });
  }
  answer(id4: number, a2: CardAnswer) {
    this.pending.find((p3) => p3.id === id4)?.resolve(a2);
  }
  /** 実行が終わったら、残ったカードを拒否で閉じる */
  closeAll() {
    for (const p3 of [...this.pending]) p3.resolve(p3.card.kind === "approval" ? { kind: "deny", message: "" } : { kind: "cancel" });
  }
};
export class PanelRegistry {
  map = new Map<string, RunPanel>();
  views = new Set<EditorView>();
  get(path) {
    return this.map.get(path);
  }
  set(path, p3) {
    this.map.set(path, p3);
    this.refresh();
  }
  delete(path) {
    this.map.delete(path);
    this.refresh();
  }
  rekey(from, to4) {
    const p3 = this.map.get(from);
    if (!p3) return;
    this.map.delete(from);
    this.map.set(to4, p3);
    this.refresh();
  }
  get size() {
    return this.map.size;
  }
  attach(v4) {
    this.views.add(v4);
  }
  detach(v4) {
    this.views.delete(v4);
  }
  /** 位置の計算をやり直させる */
  refresh() {
    for (const v4 of this.views) v4.dispatch({ effects: refreshEffect.of(null) });
  }
  /** このファイルを表示しているエディターがあるか（承認カードをダイアログで代替するかの判断） */
  hasVisibleView(path) {
    for (const v4 of this.views) {
      const f3 = v4.state.field(editorInfoField, false)?.file;
      if (f3 && f3.path === path && v4.dom.isConnected && v4.dom.offsetParent !== null) return true;
    }
    return false;
  }
};
export const refreshEffect = StateEffect.define<null>();
export function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e2 = document.createElement(tag);
  if (cls) e2.className = cls;
  if (text !== void 0) e2.textContent = text;
  return e2;
}
export function noFocusSteal(b3) {
  b3.addEventListener("mousedown", (e2) => e2.preventDefault());
}
let alwaysSeq = 0;
let cardSeq = 0;

export type Card =
  | {
      kind: "approval";
      title: string;
      rows: Array<[string, string]>;
      body: string | null;
      reason: string | null;
      warning: string | null;
      /** Always shown (e.g. "runs outside the sandbox"). */
      note: string | null;
      sub: boolean;
      alwaysRules: string[] | null;
      alwaysNote: string | null;
      defaultToNo: boolean;
    }
  | {
      kind: "question";
      questions: Array<{ id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: Array<{ label: string; description: string }> | null }>;
    };

export type CardAnswer =
  | { kind: "allow" }
  | { kind: "allowAlways" }
  | { kind: "deny"; message: string }
  | { kind: "answers"; answers: Record<string, string[]> }
  | { kind: "cancel" };

export function renderCard(card: Card, answer: (a: CardAnswer) => void): HTMLElement {
  const instId = ++cardSeq;
  const root = el("div", "cxcli-card");
  if (card.kind === "approval") {
    root.append(el("div", "cxcli-card-title", (card.sub ? t("subagentPrefix") : "") + card.title));
    if (card.note) root.append(el("div", "cxcli-card-note", card.note));
    const table = el("div", "cxcli-card-rows");
    for (const [k, v] of card.rows) {
      const row = el("div", "cxcli-card-row");
      const val = el("code", "cxcli-card-val", v);
      val.dir = "ltr";
      row.append(el("span", "cxcli-card-key", k), val);
      table.append(row);
    }
    root.append(table);
    if (card.reason) root.append(el("div", "cxcli-card-reason", t("reason", { reason: card.reason })));
    if (card.warning) root.append(el("div", "cxcli-card-warning", card.warning));
    if (card.body) {
      const pre = el("pre", "cxcli-card-body", card.body);
      pre.dir = "ltr";
      root.append(pre);
    }
    // Codex's decline carries no message, so there is no reason field (unlike Claude Note CLI).
    const footer = el("div", "cxcli-card-footer");
    const left = el("div", "cxcli-card-always");
    let always: HTMLInputElement | null = null;
    if (card.alwaysRules && card.alwaysRules.length > 0) {
      always = el("input", "cxcli-card-always-box") as HTMLInputElement;
      always.type = "checkbox";
      always.id = `cxcli-always-${++alwaysSeq}`;
      const label = el("label", "cxcli-card-always-label", t("alwaysLabel")) as HTMLLabelElement;
      label.htmlFor = always.id;
      label.title = card.alwaysRules.join("\n");
      left.append(always, label, el("div", "cxcli-card-always-note", card.alwaysNote ?? t("alwaysNote")));
    }
    const buttons = el("div", "cxcli-card-buttons");
    const mk = (label: string, cls: string, a: () => CardAnswer) => {
      const b = el("button", cls, label);
      noFocusSteal(b);
      b.addEventListener("click", (e) => {
        e.preventDefault();
        answer(a());
      });
      buttons.append(b);
      return b;
    };
    mk(t("denyBtn"), card.defaultToNo ? "mod-cta" : "", () => ({ kind: "deny", message: "" }));
    mk(t("allowBtn"), card.defaultToNo ? "" : "mod-cta", () => (always?.checked ? { kind: "allowAlways" } : { kind: "allow" }));
    footer.append(left, buttons);
    root.append(footer);
  } else {
    const answers: Record<string, string[]> = {};
    const form = el("div", "cxcli-card-questions");
    card.questions.forEach((q, qi) => {
      const box = el("div", "cxcli-card-q");
      box.append(el("div", "cxcli-card-title", q.header ? `${q.header}${useWidePunct() ? "\uFF1A" : ": "}${q.question}` : q.question));
      const chosen = new Set<string>();
      const free = el("input", "cxcli-card-msg") as HTMLInputElement;
      free.type = q.isSecret ? "password" : "text";
      free.dir = "auto";
      free.placeholder = t("freePlaceholder");
      const sync = () => {
        const v = free.value.trim();
        answers[q.id] = v ? [v] : [...chosen];
      };
      for (const o of q.options ?? []) {
        const label = el("label", "cxcli-card-opt");
        const input = el("input") as HTMLInputElement;
        input.type = "radio";
        input.name = `cxcli-q-${instId}-${qi}`;
        input.addEventListener("change", () => {
          chosen.clear();
          if (input.checked) chosen.add(o.label);
          sync();
        });
        label.append(input, document.createTextNode(` ${o.label}`));
        if (o.description) label.append(el("span", "cxcli-card-desc", `${useWidePunct() ? "\u3000" : " \u2014 "}${o.description}`));
        box.append(label);
      }
      if (!q.options || q.options.length === 0 || q.isOther) {
        free.addEventListener("input", sync);
        box.append(free);
      }
      form.append(box);
    });
    const buttons = el("div", "cxcli-card-buttons");
    const ok = el("button", "mod-cta", t("answerBtn"));
    const cancel = el("button", "", t("skipBtn"));
    for (const b of [ok, cancel]) noFocusSteal(b);
    ok.addEventListener("click", () => answer({ kind: "answers", answers: { ...answers } }));
    cancel.addEventListener("click", () => answer({ kind: "cancel" }));
    buttons.append(ok, cancel);
    root.append(form, buttons);
  }
  return root;
}
export function mountRunPanelDOM(p3) {
  const root = el("div", "cxcli-run");
  const head = el("div", "cxcli-run-head");
  const phase = el("span", "cxcli-run-phase");
  const abort = el("button", "cxcli-run-abort", t("abortBtn"));
  noFocusSteal(abort);
  abort.addEventListener("click", (e2) => {
    e2.preventDefault();
    p3.onAbort();
  });
  head.append(phase, abort);
  const stream = el("pre", "cxcli-run-stream");
  const tools = el("div", "cxcli-run-tools");
  const cards = el("div", "cxcli-run-cards");
  root.append(head, stream, tools, cards);
  let shownCards = "";
  const render = () => {
    phase.textContent = p3.phase;
    if (stream.textContent !== p3.text) stream.textContent = p3.text;
    tools.textContent = p3.tools.slice(-6).map((x2) => `${x2.sub ? t("subShort") : ""}${x2.name} ${clipText(x2.summary, 120)}${x2.result ? x2.result.isError ? " \u2717" : " \u2713" : " \u2026"}`).join("\n");
    const key = p3.pending.map((x2) => x2.id).join(",");
    if (key !== shownCards) {
      shownCards = key;
      cards.replaceChildren(...p3.pending.map((x2) => renderCard(x2.card, (a2) => p3.answer(x2.id, a2))));
    }
  };
  render();
  const off = p3.subscribe(render);
  return { root, cleanup: off };
}
export class RunWidget extends WidgetType {
  constructor(panel) {
    super();
    this.panel = panel;
  }
  panel;
  eq(o3) {
    return o3.panel === this.panel;
  }
  toDOM() {
    const { root, cleanup } = mountRunPanelDOM(this.panel);
    (root as any).cxcliOff = cleanup;
    return root;
  }
  destroy(dom) {
    dom.cxcliOff?.();
  }
  ignoreEvent() {
    return true;
  }
};
export class TamperedBadgeWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    return el("span", "cxcli-tampered-badge", t("tamperedBadge"));
  }
};
/** One line array per document version (CodeMirror documents are immutable). */
const linesByDoc = new WeakMap<Text, string[]>();
export function docLines(doc: Text): string[] {
  let l = linesByDoc.get(doc);
  if (!l) {
    l = splitLines(doc.toString());
    linesByDoc.set(doc, l);
  }
  return l;
}

export function runningRange(state: EditorState): { widgetAt: number; lockFrom: number; lockTo: number } | null {
  const lines = docLines(state.doc);
  const idx = indexDoc(lines);
  const running = idx.running;
  if (!running) return null;
  let input: any = null;
  for (const b of idx.inputs) if (b.endLine < running.headerLine) input = b;
  const lineAt = (n: number) => state.doc.line(Math.min(n + 1, state.doc.lines));
  return {
    widgetAt: lineAt(running.endLine).to,
    lockFrom: lineAt(input ? input.startLine : running.headerLine).from,
    lockTo: lineAt(running.endLine).to,
  };
}
export function panelExtension(reg) {
  const pathOf = (s2) => s2.field(editorInfoField, false)?.file?.path ?? null;
  const build = (s2) => {
    const path = pathOf(s2);
    const lines = docLines(s2.doc);
    const items: any[] = [];
    for (const out of indexDoc(lines).outputs) {
      if (isOutputTampered(lines, out, true)) {
        const lineObj = s2.doc.line(Math.min(out.headerLine + 1, s2.doc.lines));
        items.push(Decoration.widget({ widget: new TamperedBadgeWidget(), side: 1 }).range(lineObj.to));
      }
    }
    const panel = path ? reg.get(path) : void 0;
    if (panel) {
      const r2 = runningRange(s2);
      if (r2) items.push(Decoration.widget({ widget: new RunWidget(panel), block: true, side: 1 }).range(r2.widgetAt));
    }
    return items.length > 0 ? Decoration.set(items, true) : Decoration.none;
  };
  const field = StateField.define({
    create: (s2) => build(s2),
    update(deco, tr4) {
      if (tr4.docChanged || tr4.effects.some((e2) => e2.is(refreshEffect))) return build(tr4.state);
      return deco;
    },
    provide: (f3) => EditorView.decorations.from(f3)
  });
  const lock = EditorState.transactionFilter.of((tr4) => {
    if (!tr4.docChanged || tr4.annotation(ownWrite)) return tr4;
    if (!tr4.annotation(Transaction.userEvent)) return tr4;
    const path = pathOf(tr4.startState);
    if (!path || !reg.get(path)) return tr4;
    const r2 = runningRange(tr4.startState);
    if (!r2) return tr4;
    let touches = false;
    tr4.changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= r2.lockTo && toA >= r2.lockFrom) touches = true;
    });
    return touches ? [] : tr4;
  });
  const lifecycle = ViewPlugin.define((view) => {
    reg.attach(view);
    return { destroy: () => reg.detach(view) };
  });
  return [field, lock, lifecycle];
}

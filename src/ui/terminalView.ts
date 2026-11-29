/**
 * The interactive screen as an Obsidian tab (spec 13.3): xterm.js draws what the program in the
 * pseudo-terminal prints, and passes the keys back. One tab per key ("note:<path>" or "plain:…").
 */
import { App, ItemView, Scope, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { updateLeafHeader } from "./internals";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { t } from "../i18n";
import { TermEnd, TermSession, TermStart } from "../term/session";
import type { TermHost } from "../run/controller";

export const TERM_VIEW = "codex-note-cli-terminal";

interface OpenSpec {
  key: string;
  title: string;
  notePath: string | null;
  start: Omit<TermStart, "rows" | "cols">;
  typeWhenReady?: string;
  onEnd: (screen: string, e: TermEnd, key: string) => void;
}

export class TerminalView extends ItemView {
  key = "";
  title = "";
  notePath: string | null = null;
  term: Terminal | null = null;
  fit: FitAddon | null = null;
  session: TermSession | null = null;
  private resizeObs: ResizeObserver | null = null;
  private bar: HTMLElement | null = null;
  /** While the terminal has the focus on Windows and Linux, Obsidian's hotkeys are held off (13.3). */
  private readonly hold = new Scope();
  private holding = false;
  private spec: OpenSpec | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly fontSize: () => number, private readonly reopen: (notePath: string) => void) {
    super(leaf);
  }

  getViewType(): string {
    return TERM_VIEW;
  }
  getDisplayText(): string {
    return this.title || "Codex";
  }
  getIcon(): string {
    return "terminal-square";
  }

  getState(): Record<string, unknown> {
    return { key: this.key, title: this.title, notePath: this.notePath };
  }

  async setState(raw: unknown, result: ViewStateResult): Promise<void> {
    const state = raw as { key?: unknown; title?: unknown; notePath?: unknown } | null;
    if (state && typeof state === "object" && !this.session) {
      this.key = typeof state.key === "string" ? state.key : this.key;
      this.title = typeof state.title === "string" ? state.title : this.title;
      this.notePath = typeof state.notePath === "string" ? state.notePath : null;
      // restored after a restart: the program is gone (13.3)
      if (this.key && this.term && !this.spec) this.showEnded(t("termRestored"));
    }
    await super.setState(state, result);
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("cxcli-term");
    this.bar = root.createDiv({ cls: "cxcli-term-bar" });
    this.bar.hide();
    const host = root.createDiv({ cls: "cxcli-term-host" });
    const css = getComputedStyle(root.ownerDocument.body);
    const v = (name: string, fb: string) => css.getPropertyValue(name).trim() || fb;
    const term = new Terminal({
      fontFamily: v("--font-monospace", "monospace"),
      fontSize: this.fontSize(),
      cursorBlink: true,
      allowProposedApi: false,
      scrollback: 5000,
      macOptionIsMeta: true,
      theme: {
        background: v("--background-primary", "#1e1e1e"),
        foreground: v("--text-normal", "#dddddd"),
        cursor: v("--text-accent", "#ffffff"),
        selectionBackground: v("--text-selection", "#44475a"),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    this.term = term;
    this.fit = fit;
    term.attachCustomKeyEventHandler((e) => this.onKey(e));
    term.onData((d) => this.session?.write(d));
    term.onBinary((d) => this.session?.write(Uint8Array.from(d, (ch) => ch.charCodeAt(0) & 0xff)));
    term.onResize(({ rows, cols }) => this.session?.resize(rows, cols));
    term.textarea?.addEventListener("focus", () => this.holdKeys(true));
    term.textarea?.addEventListener("blur", () => this.holdKeys(false));
    this.resizeObs = new ResizeObserver(() => this.refit());
    this.resizeObs.observe(host);
    if (this.spec) this.begin(this.spec);
    else if (this.key) this.showEnded(t("termRestored"));
  }

  async onClose(): Promise<void> {
    this.holdKeys(false);
    this.resizeObs?.disconnect();
    const s = this.session;
    if (s?.running) await s.close();
    this.term?.dispose();
    this.term = null;
  }

  /** Start the program (called once the tab exists). */
  begin(spec: OpenSpec): void {
    this.spec = spec;
    this.key = spec.key;
    this.title = spec.title;
    this.notePath = spec.notePath;
    updateLeafHeader(this.leaf);
    if (!this.term) return; // onOpen starts it
    this.bar?.hide();
    this.refit();
    const term = this.term;
    const session = new TermSession(
      (chunk) => term.write(chunk),
      (e) => {
        this.session = null;
        term.write(`\r\n\x1b[2m${t("termEnded", { code: e.code ?? "-" })}${e.error ? " " + e.error : ""}\x1b[0m\r\n`);
        this.showEnded(null);
        spec.onEnd(session.screenTail(), e, this.key);
      },
    );
    this.session = session;
    session.start({ ...spec.start, rows: term.rows, cols: term.cols });
    if (spec.typeWhenReady) {
      const text = spec.typeWhenReady;
      void session.ready().then((ok) => ok && this.type(text));
    }
    term.focus();
  }

  /** A command line into the program as if typed; false when nothing is running. */
  type(text: string): boolean {
    if (!this.session?.running) return false;
    this.session.typeLine(text);
    return true;
  }

  private refit(): void {
    try {
      this.fit?.fit();
    } catch {
      /* not laid out yet */
    }
  }

  private showEnded(message: string | null): void {
    const bar = this.bar;
    if (!bar) return;
    bar.empty();
    bar.createSpan({ text: message ?? t("termEndedBar") });
    if (this.notePath) {
      const b = bar.createEl("button", { text: t("termReopen") });
      b.addEventListener("click", () => this.reopen(this.notePath!));
    }
    bar.show();
  }

  private holdKeys(on: boolean): void {
    if (process.platform === "darwin") return; // Obsidian's hotkeys are Cmd ones; Ctrl ones belong to the terminal anyway
    const keymap = this.app.keymap as Partial<App["keymap"]> | undefined;
    if (on && !this.holding && keymap?.pushScope) {
      keymap.pushScope(this.hold);
      this.holding = true;
    } else if (!on && this.holding) {
      keymap?.popScope?.(this.hold);
      this.holding = false;
    }
  }

  /** Copy and paste (13.3); false means "not for the terminal". */
  private onKey(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    const term = this.term!;
    const mac = process.platform === "darwin";
    const copy = mac ? e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "c" : e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "c";
    const paste = mac ? e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "v" : e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "v";
    if (copy) {
      if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
      e.preventDefault();
      return false;
    }
    if (paste) {
      void navigator.clipboard.readText().then((x) => x && term.paste(x));
      e.preventDefault();
      return false;
    }
    // other Cmd keys on macOS are Obsidian's
    if (mac && e.metaKey) return false;
    return true;
  }
}

/** Tabs for TermHost (spec 13.3): below the note's tab, one per key. */
export class TerminalTabs implements TermHost {
  constructor(private readonly app: App) {}

  private views(): TerminalView[] {
    return this.app.workspace.getLeavesOfType(TERM_VIEW).map((l) => l.view).filter((v): v is TerminalView => v instanceof TerminalView);
  }

  private find(key: string): TerminalView | null {
    return this.views().find((v) => v.key === key) ?? null;
  }

  isOpen(key: string): boolean {
    return !!this.find(key)?.session?.running;
  }

  reveal(key: string): void {
    const v = this.find(key);
    if (v) {
      void this.app.workspace.revealLeaf(v.leaf);
      v.term?.focus();
    }
  }

  typeInto(key: string, text: string): boolean {
    return this.find(key)?.type(text) ?? false;
  }

  rename(oldKey: string, newKey: string, title: string): void {
    const v = this.find(oldKey);
    if (!v) return;
    v.key = newKey;
    v.notePath = newKey.startsWith("note:") ? newKey.slice(5) : v.notePath;
    v.title = title ? t("termTitle", { note: title }) : v.title;
    updateLeafHeader(v.leaf);
  }

  async open(o: OpenSpec): Promise<boolean> {
    // a tab left from before (ended, or restored after a restart) is used again
    let view = this.find(o.key);
    if (!view) {
      const leaf = this.app.workspace.getLeaf("split", "horizontal");
      await leaf.setViewState({ type: TERM_VIEW, active: true, state: { key: o.key, title: o.title, notePath: o.notePath } });
      view = leaf.view instanceof TerminalView ? leaf.view : null;
    }
    if (!view) return false;
    void this.app.workspace.revealLeaf(view.leaf);
    view.begin(o);
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.views().flatMap((v) => (v.session?.running ? [v.session.close()] : [])));
  }
}

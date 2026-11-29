/**
 * Codex Note CLI — an Obsidian note as a Codex CLI thread.
 * Copyright (c) 2026 Matthew. MIT License.
 */
import { App, Editor, MarkdownRenderChild, MarkdownView, Notice, editorInfoField, Plugin, PluginSettingTab, Setting, TFile, getLanguage, normalizePath as obsidianNormalizePath } from "obsidian";
import { EditorView } from "@codemirror/view";
import { existsSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setLang, t, stampNow, shownStamp } from "./i18n";
import { splitLines } from "./core/fence";
import { isImeKey } from "./core/ime";
import { FM_CREATED, FM_KIND, emptyInputBlock, finalOutputs, findExecutableInput, findOutputBlocks, hasRunningTurn, indexDoc, inputText, isOutputTampered, parseFrontmatter, pendingInputBlock, ensureTrailingInput, replyLines } from "./core/session";
import { HistoryPos, historyEntries, historyStep, inputBlockEdit, isBrowsing, isTerminalEditor, keyAction, queuedFate } from "./core/keys";
import { splitArgs } from "./core/commands";
import { relinkInputContent } from "./core/input";
import { inputBlockLines, launchContent, setTrailingInput, trailingDraft, trailingIsErrorRetry } from "./core/launch";
import { Controller, DEFAULTS, Detected, Settings } from "./run/controller";
import { codexVersion, compareVersions, findAllCodex, loadLoginShellEnv, resolveLaunch } from "./run/proc";
import { readLines, updateNote } from "./run/writer";
import { docLines, mountRunPanelDOM, panelExtension } from "./ui/panel";
import { HistoryModal } from "./ui/history";
import { TERM_VIEW, TerminalTabs, TerminalView } from "./ui/terminalView";
import { PromptBar } from "./ui/promptBar";
import { CommandSuggest } from "./ui/suggest";
import { InputLinkSuggest, InputLinkViews, handleInputLinkPointer, inputLinkExtension, linkifyInputCode } from "./ui/inputLinks";
import { TriggerSuggest, handleTriggerEnter, triggerComposeExtension, triggerEnterExtension } from "./ui/trigger";
import { handleRunKey, runKeyExtension } from "./ui/runKey";
import { cmOf, editorSuggestManager, vaultConfig } from "./ui/internals";

export default class CodexNoteCliPlugin extends Plugin {
  conf: Settings = { ...DEFAULTS };
  controller: Controller;
  detected: Detected | null = null;
  authItem: HTMLElement;
  runItem: HTMLElement;
  /** Up/Down: where the input block stands in the list of earlier inputs. */
  private hist: ({ path: string } & HistoryPos) | null = null;
  /** The first Esc of "Esc Esc" on an empty input block. */
  private escArmed: { path: string; at: number } | null = null;

  async onload(): Promise<void> {
    let lang = "en";
    try {
      lang = getLanguage();
    } catch {
      /* older Obsidian */
    }
    setLang(lang);
    const saved: unknown = await this.loadData();
    this.conf = { ...DEFAULTS, ...(saved && typeof saved === "object" ? (saved as Partial<Settings>) : {}), settingsVersion: DEFAULTS.settingsVersion };
    this.addSettingTab(new CodexNoteCliSettingTab(this.app, this));
    this.authItem = this.addStatusBarItem();
    this.runItem = this.addStatusBarItem();
    this.controller = new Controller(
      this.app,
      () => this.conf,
      () => this.detectCached(),
      (s) => this.authItem.setText(s),
      (s) => this.runItem.setText(s),
      this.manifest.version,
    );
    this.controller.createForkNote = (fm, prefix, draft) => this.newSessionNote(draft ?? "", fm, prefix);
    this.controller.onIdle = (file) => void this.sendQueued(file).catch((e) => console.warn("[codex-note-cli] queued input not sent", e));
    this.controller.closeNote = (file) => this.closeNoteTab(file);
    // the interactive screen (spec 13)
    const tabs = new TerminalTabs(this.app);
    this.controller.term = tabs;
    this.registerView(TERM_VIEW, (leaf) => new TerminalView(leaf, () => this.conf.termFontSize, (path) => this.openScreen(path)));
    this.controller.toggleRaw = (_file, mode) => this.toggleSourceMode(mode);
    this.controller.createSessionNote = (name) => this.newSessionNote("", undefined, undefined, name);
    this.controller.createNote = (name, content) => this.createPlainNote(name, content);

    const linkViews = new InputLinkViews();
    const linkPointer = (e: MouseEvent) => void handleInputLinkPointer(this.app, e);
    const watchLinks = (w: Window) => {
      this.registerDomEvent(w, "mousedown", linkPointer, { capture: true });
      this.registerDomEvent(w, "click", linkPointer, { capture: true });
    };
    watchLinks(window);
    this.registerEvent(this.app.workspace.on("window-open", (_ww, w) => watchLinks(w)));
    this.registerEditorExtension(inputLinkExtension(this.app, linkViews));
    this.registerEvent(this.app.metadataCache.on("resolved", () => linkViews.refresh()));
    this.registerMarkdownPostProcessor((el, ctx) => {
      for (const code of Array.from(el.querySelectorAll("pre > code.language-cxcli"))) linkifyInputCode(this.app, code, ctx.sourcePath);
    });
    this.registerMarkdownPostProcessor((el, ctx) => {
      const callouts = el.querySelectorAll('.callout[data-callout="cxcli-out"]');
      if (callouts.length === 0) return;
      const info = ctx.getSectionInfo(el);
      if (!info) return;
      const sectionLines = splitLines(info.text).slice(info.lineStart, info.lineEnd + 1);
      const blocks = findOutputBlocks(sectionLines);
      const panel = this.controller.panels.get(ctx.sourcePath);
      for (const callout of Array.from(callouts)) {
        if (panel && blocks.some((b) => b.marker?.state === "running")) {
          const mounted = mountRunPanelDOM(panel);
          callout.appendChild(mounted.root);
          const child = new MarkdownRenderChild(mounted.root);
          child.register(() => mounted.cleanup());
          ctx.addChild(child);
        } else if (blocks.some((b) => isOutputTampered(sectionLines, b, true))) {
          const title = callout.querySelector(".callout-title");
          if (title && !title.querySelector(".cxcli-tampered-badge")) title.appendChild(createSpan({ cls: "cxcli-tampered-badge", text: t("tamperedBadge") }));
        }
      }
    });

    const launchFromView = (view: EditorView, rest: string) => {
      const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
      const cm = cmOf(mv?.editor);
      if (mv && cm === view) this.openBar(rest, mv.editor, mv.file);
    };
    const triggerSuggest = new TriggerSuggest(this.app, () => this.conf.trigger, (rest: string, editor: Editor | null, file: TFile | null) => this.openBar(rest, editor, file));
    const keys = {
      onRun: () => void this.runActive(),
      onPast: () => new Notice(t("keyPast")),
      onUnclosed: () => new Notice(t("keyUnclosed")),
      // while Codex is working, the run key opens the bar: Enter adds to the turn, Tab queues
      onRunning: () => {
        const f = this.app.workspace.getActiveFile();
        if (f && this.controller.isRunning(f.path)) this.openSteerBar(f, "");
        else new Notice(t("keyRunning"));
      },
    };
    this.registerDomEvent(
      window,
      "keydown",
      (event: KeyboardEvent) => {
        if (event.key === "Escape") return this.onEscape(event);
        const view = this.focusedCmView();
        if (!view) return;
        if (handleRunKey("window", event, view, keys)) return;
        if (this.handleShortcut(event, view)) return;
        handleTriggerEnter(event, view, triggerSuggest, () => this.conf.trigger, launchFromView);
      },
      { capture: true },
    );
    this.registerEditorExtension(runKeyExtension(keys));
    this.registerEditorExtension(panelExtension(this.controller.panels));
    this.registerEditorSuggest(triggerSuggest);
    triggerSuggest.prioritize();
    this.registerEditorExtension(triggerEnterExtension(triggerSuggest, () => this.conf.trigger, launchFromView));
    this.registerEditorExtension(
      triggerComposeExtension(
        () => this.conf.trigger,
        launchFromView,
        (view: EditorView) => {
          const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!mv || cmOf(mv.editor) !== view) return;
          try {
            const mgr = editorSuggestManager(this.app);
            if (typeof mgr?.trigger === "function") mgr.trigger(mv.editor, mv.file, true);
            else (triggerSuggest as unknown as { trigger?: (editor: Editor, file: TFile | null, force: boolean) => void }).trigger?.(mv.editor, mv.file, true);
          } catch {
            /* ignore */
          }
        },
      ),
    );
    this.registerEditorSuggest(new InputLinkSuggest(this.app, (p: string, tx: string) => this.controller.noteUserEdit(p, tx)));
    this.registerEditorSuggest(new CommandSuggest(this.app, (f) => this.controller.skillsForFile(f), (p, tx) => this.controller.noteUserEdit(p, tx), () => this.conf.trigger, (f) => this.controller.filesForFile(f)));
    this.registerEditorExtension(
      EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        const userish = u.transactions.some((tr) => ["input", "delete", "move", "undo", "redo"].some((e) => tr.isUserEvent(e)));
        if (!userish) return;
        // the editor's own file: an edit in a pane that is not the active one (a split, a pop-out
        // window) counts too. Editors without the field fall back to the active view.
        const directFile = u.state.field(editorInfoField, false)?.file ?? null;
        const activeView = directFile ? null : this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = directFile ?? (activeView && cmOf(activeView.editor) === u.view ? activeView.file : null);
        if (file) this.controller.noteUserEdit(file.path, u.state.doc.toString());
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, old) => {
        if (!(f instanceof TFile)) return;
        this.controller.onRename(f, old);
        void this.relinkInputs(f, old).catch((e) => console.warn("[codex-note-cli] failed to update links in input blocks", e));
      }),
    );
    this.registerEvent(this.app.vault.on("delete", (f) => this.controller.onDelete(f.path)));
    this.registerEvent(this.app.workspace.on("file-open", (f) => f && void this.controller.recover(f)));
    this.app.workspace.onLayoutReady(() => {
      triggerSuggest.prioritize();
      this.app.workspace.iterateAllLeaves((leaf) => {
        const v = leaf.view;
        if (v instanceof MarkdownView && v.file) void this.controller.recover(v.file);
      });
    });

    this.addCommand({ id: "new-session-note", name: t("cmdNewNote"), callback: () => void this.newSessionNote() });
    this.addCommand({
      id: "ask",
      name: t("cmdAsk"),
      callback: () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        this.openBar("", view?.getMode() === "source" ? view.editor : null, view?.file ?? this.app.workspace.getActiveFile());
      },
    });
    this.addCommand({
      id: "focus-input",
      name: t("cmdFocusInput"),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== "md") return false;
        if (!checking) void this.focusInput(f);
        return true;
      },
    });
    this.addCommand({
      id: "run-input",
      name: t("cmdRun"),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== "md") return false;
        if (!checking) void this.controller.runFile(f);
        return true;
      },
    });
    this.addCommand({
      id: "extract-output",
      name: t("cmdExtractOutput"),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== "md") return false;
        if (!checking) void this.extractOutputToNote(f);
        return true;
      },
    });
    const inSession = (run: (f: TFile, view: MarkdownView) => void) => (checking: boolean) => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      const f = view?.file;
      if (!view || !f || f.extension !== "md" || this.app.metadataCache.getFileCache(f)?.frontmatter?.[FM_KIND] !== "session") return false;
      if (!checking) run(f, view);
      return true;
    };
    this.addCommand({ id: "open-interactive", name: t("cmdOpenTerm"), checkCallback: inSession((f) => this.openScreen(f.path)) });
    this.addCommand({ id: "copy-last-reply", name: t("cmdCopyReply"), checkCallback: inSession((f) => this.copyReply(f)) });
    this.addCommand({ id: "search-history", name: t("cmdHistory"), checkCallback: inSession((f, v) => this.searchHistory(f, v)) });
    this.addCommand({ id: "edit-previous", name: t("cmdEditPrev"), checkCallback: inSession((f) => this.editPrevious(f)) });
    this.addCommand({ id: "external-editor", name: t("cmdExtEditor"), checkCallback: inSession((f, v) => void this.openExternalEditor(f, v)) });
    this.addCommand({
      id: "abort",
      name: t("cmdAbort"),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || !this.controller.isRunning(f.path)) return false;
        if (!checking) void this.controller.abort(f.path);
        return true;
      },
    });
  }

  onunload(): void {
    this.controller?.abortAll();
  }

  async runActive(): Promise<void> {
    const f = this.app.workspace.getActiveFile();
    if (f) await this.controller.runFile(f);
  }

  onEscape(event: KeyboardEvent): void {
    if (isImeKey(event)) return;
    const activeEl = activeDocument.activeElement;
    if (activeEl && (activeEl.instanceOf(HTMLInputElement) || activeEl.instanceOf(HTMLTextAreaElement)) && activeEl.closest(".cxcli-card")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      activeEl.blur();
      return;
    }
    const f = this.app.workspace.getActiveFile();
    if (!f) return;
    if (!this.controller.isRunning(f.path)) {
      // Esc Esc on an empty input block (handleShortcut checks the rest)
      const view = this.focusedCmView();
      if (view) this.handleShortcut(event, view);
      return;
    }
    if (activeDocument.querySelector(".modal-container, .suggestion-container, .menu")) return;
    if (!this.focusedCmView()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void this.controller.abort(f.path);
  }

  // -------------------------------------------------------------------------
  // The shortcuts of Codex CLI's interactive mode (core/keys.ts)

  /** Returns true when the key was one of the shortcuts and has been handled. */
  handleShortcut(event: KeyboardEvent, view: EditorView): boolean {
    if (!this.conf.tuiKeys) return false;
    // most keys are none of ours: decide that before reading the document
    const candidate = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Escape" || ((event.ctrlKey || event.altKey) && !event.metaKey && event.key.length === 1);
    if (!candidate) return false;
    if (isImeKey(event) || view.composing) return false;
    const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = mv?.file;
    if (!mv || !file || cmOf(mv.editor) !== view) return false;
    if (view.dom.ownerDocument.querySelector(".modal-container, .menu, .suggestion-container")) return false;
    const lines = docLines(view.state.doc);
    const exec = findExecutableInput(lines);
    const running = this.controller.isRunning(file.path);
    if (!exec && !running) return false;
    const sel = view.state.selection.main;
    const head = view.state.doc.lineAt(sel.head).number - 1;
    const text = exec ? inputText(lines, exec) : "";
    const h = this.hist;
    const armed = this.escArmed;
    const action = keyAction(event, {
      inExec: !!exec && head >= exec.startLine && head <= exec.endLine,
      running,
      empty: text.trim() === "",
      selectionEmpty: sel.empty,
      firstLine: !!exec && head <= exec.contentStart,
      lastLine: !!exec && head >= exec.contentEnd,
      browsing: !!h && h.path === file.path && isBrowsing(h, lines),
      escArmed: !!armed && armed.path === file.path && Date.now() - armed.at < 1000,
    });
    if (action === null) return false;
    // with Vim key bindings Esc twice is an everyday gesture: the command palette entry does this job there
    if ((action === "armEscape" || action === "editPrevious") && vaultConfig(this.app, "vimMode")) return false;
    if (action === "armEscape") {
      // the first Esc keeps its usual meaning (closing what is open, dropping a selection)
      this.escArmed = { path: file.path, at: Date.now() };
      return false;
    }
    // with nothing (older) to recall, the arrow keys keep moving the cursor, also out of the block
    if ((action === "historyPrev" || action === "historyNext") && !this.stepHistory(view, file, action === "historyPrev" ? -1 : 1)) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.escArmed = null;
    switch (action) {
      case "historyPrev":
      case "historyNext":
        break;
      case "historySearch":
        this.searchHistory(file, mv);
        break;
      case "copyReply":
        this.copyReply(file);
        break;
      case "externalEditor":
        void this.openExternalEditor(file, mv);
        break;
      case "clearView":
        if (exec) view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(exec.startLine + 1).from, { y: "start" }) });
        break;
      case "toggleRaw":
        this.toggleSourceMode();
        break;
      case "editPrevious":
        this.editPrevious(file);
        break;
      case "interrupt":
        void this.controller.abort(file.path);
        break;
      case "closeNote":
        this.closeNoteTab(file);
        break;
    }
    return true;
  }

  /** Earlier inputs for a note, oldest first: those sent from any note since Obsidian started, then this note's own. */
  private historyFor(file: TFile, lines: readonly string[]): string[] {
    const exec = findExecutableInput(lines);
    const own = indexDoc(lines)
      .inputs.filter((b) => b.closed && (!exec || b.startLine < exec.startLine))
      .map((b) => inputText(lines, b));
    return historyEntries(own, this.controller.sentInputs);
  }

  /** Replace the executable input block's text. The change counts as typed by the user. */
  private setInputBlock(view: EditorView, text: string, cursor: "start" | "end"): boolean {
    const edit = inputBlockEdit(docLines(view.state.doc), text, cursor);
    if (!edit) return false;
    const from = view.state.doc.line(edit.fromLine + 1).from;
    const to = view.state.doc.line(edit.toLine + 1).to;
    view.dispatch({ changes: { from, to, insert: edit.insert }, selection: { anchor: from + edit.anchor }, userEvent: "input", scrollIntoView: true });
    return true;
  }

  /** false when there was nothing to step to (the block is left as it is). */
  private stepHistory(view: EditorView, file: TFile, step: -1 | 1): boolean {
    const lines = docLines(view.state.doc);
    const here = this.hist && this.hist.path === file.path && isBrowsing(this.hist, lines) ? this.hist : null;
    const next = historyStep(here, () => this.historyFor(file, lines), step);
    if (!next) return false;
    this.hist = next.pos ? { path: file.path, ...next.pos } : null;
    return this.setInputBlock(view, next.text, step < 0 ? "start" : "end");
  }

  searchHistory(file: TFile, mv: MarkdownView): void {
    const cm = cmOf(mv.editor);
    if (!cm) return;
    const entries = this.historyFor(file, docLines(cm.state.doc));
    if (entries.length === 0) {
      new Notice(t("historyEmpty"));
      return;
    }
    new HistoryModal(this.app, entries, (text) => {
      if (cm.dom.isConnected && this.setInputBlock(cm, text, "end")) cm.focus();
    }).open();
  }

  copyReply(file: TFile): void {
    void this.controller.copyLastReply(file).then(
      (ok) => new Notice(ok ? t("copied") : t("listEmpty")),
      (e) => new Notice(t("guideFailed", { msg: e instanceof Error ? e.message : String(e) })),
    );
  }

  editPrevious(file: TFile): void {
    void this.controller.editPrevious(file).then(
      (msg) => msg && new Notice(msg, 8000),
      (e) => new Notice(t("guideFailed", { msg: e instanceof Error ? e.message : String(e) }), 8000),
    );
  }

  /** /raw and Alt+R: the note as plain Markdown source ("on"), as Live Preview ("off"), or the other of the two. */
  /** The note's interactive screen (spec 13.4), from the command palette or the "open again" button. */
  openScreen(path: string): void {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return;
    void this.controller.openInteractive(f, { flags: [], prompt: "" }).then(
      (msg) => msg && new Notice(msg, 10000),
      (e) => new Notice(t("guideFailed", { msg: e instanceof Error ? e.message : String(e) }), 10000),
    );
  }

  toggleSourceMode(mode?: "on" | "off"): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    const state = view.getState();
    const source = mode === "on" ? true : mode === "off" ? false : !(state.mode === "source" && state.source === true);
    void view.setState({ ...state, mode: "source", source }, { history: false });
  }

  closeNoteTab(file: TFile): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file?.path === file.path) view.leaf.detach();
  }

  /**
   * Ctrl+G: the input block's text in the editor named by VISUAL (or EDITOR). The text goes through a
   * file in the system's temporary folder, which is removed when the editor has closed it.
   */
  async openExternalEditor(file: TFile, mv: MarkdownView): Promise<void> {
    const view = cmOf(mv.editor);
    if (!view) return;
    const env = (await this.detectCached())?.env ?? process.env;
    const command = (env.VISUAL || env.EDITOR || "").trim();
    // Windows paths hold "\", which is not an escape there
    const argv = !command ? null : process.platform === "win32" ? (command.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, "")) : splitArgs(command);
    if (!argv || argv.length === 0) {
      new Notice(t("editorUnset"), 8000);
      return;
    }
    if (isTerminalEditor(argv)) {
      new Notice(t("editorNeedsTerminal", { name: argv[0] }), 10000);
      return;
    }
    const exec = findExecutableInput(docLines(view.state.doc));
    if (!exec) return;
    const before = inputText(docLines(view.state.doc), exec);
    const dir = await fsp.mkdtemp(join(tmpdir(), "codex-note-cli-"));
    const tmp = join(dir, "prompt.md");
    // the file with the unsent text never outlives this call, whatever happens in between
    const drop = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => void 0);
    let text: string;
    try {
      await fsp.writeFile(tmp, before, { mode: 0o600 });
      const started = Date.now();
      const result = await new Promise<number | string>((res) => {
        try {
          // on Windows editors are often .cmd shims (code.cmd), which only a shell can start
          const child = process.platform === "win32" ? spawn(`${command} "${tmp}"`, { shell: true, stdio: "ignore", env, windowsHide: true }) : spawn(argv[0], [...argv.slice(1), tmp], { stdio: "ignore", env });
          child.on("error", (e) => res(e.message));
          child.on("exit", (code) => res(code ?? 0));
        } catch (e) {
          res(e instanceof Error ? e.message : String(e));
        }
      });
      if (typeof result === "string") {
        new Notice(t("editorFailed", { msg: result }), 8000);
        return;
      }
      text = (await fsp.readFile(tmp, "utf8").catch(() => before)).replace(/\r\n?/g, "\n").replace(/\s+$/, "");
      if (text === before.replace(/\s+$/, "")) {
        // unchanged at once: the editor did not wait for the file to be closed
        if (Date.now() - started < 1500) new Notice(t("editorNoWait"), 10000);
        return;
      }
    } catch (e) {
      new Notice(t("editorFailed", { msg: e instanceof Error ? e.message : String(e) }), 8000);
      return;
    } finally {
      await drop();
    }
    const now = docLines(view.state.doc);
    const execNow = findExecutableInput(now);
    if (!view.dom.isConnected || !execNow || inputText(now, execNow) !== before) {
      await navigator.clipboard.writeText(text).catch(() => void 0);
      new Notice(t("editorChanged"), 10000);
      return;
    }
    this.setInputBlock(view, text, "end");
  }

  /** While Codex is working: Enter adds the text to the running turn, Tab keeps it for the next one. */
  openSteerBar(file: TFile, initial: string): void {
    new PromptBar(this.app, {
      initial,
      hint: t("barHintRunning"),
      keys: t("barKeysRunning"),
      onSubmit: (text: string) => {
        // the run ended while the bar was open: an ordinary turn
        if (!this.controller.isBusy(file.path)) return void this.runInSession(file, text);
        void this.controller.steer(file.path, text).then((msg) => {
          if (msg === null) return void new Notice(t("steerSent"), 3000);
          // the turn takes no more input (a review, a compaction, a shell line): nothing typed is lost
          if (!this.controller.isBusy(file.path)) return void this.runInSession(file, text);
          this.controller.queue(file.path, text);
          new Notice(`${msg} ${t("queued", { n: this.controller.queuedCount(file.path) })}`, 8000);
        });
      },
      onTab: (text: string) => {
        if (!this.controller.isBusy(file.path)) return void this.runInSession(file, text);
        this.controller.queue(file.path, text);
        new Notice(t("queued", { n: this.controller.queuedCount(file.path) }));
      },
    }).open();
  }

  /** A run has ended: send the oldest queued input, unless the turn failed or was stopped. */
  async sendQueued(file: TFile): Promise<void> {
    const next = this.controller.takeQueued(file.path);
    if (next === null) return;
    const lines = await readLines(this.app, file);
    const last = indexDoc(lines)
      .outputs.filter((o) => o.marker)
      .pop();
    const fate = queuedFate(last?.marker?.state, !!findExecutableInput(lines));
    if (fate === "hold") {
      // the input block still holds the input that failed: nothing is overwritten
      this.controller.requeue(file.path, next);
      new Notice(t("queueHeld"), 8000);
      return;
    }
    if (fate === "restore") {
      // stopped by the user: everything queued goes back into the input block, unsent
      const all = [next];
      for (let more = this.controller.takeQueued(file.path); more !== null; more = this.controller.takeQueued(file.path)) all.push(more);
      const text = all.join("\n\n");
      const updated = await updateNote(this.app, file, (ls: string[]) => (this.controller.isBusy(file.path) || hasRunningTurn(ls) ? null : setTrailingInput(ls, text)));
      if (updated) this.controller.authored.set(file.path, inputBlockLines(text).slice(1, -1).join("\n"));
      new Notice(t("queueRestored"), 8000);
      return;
    }
    await this.runInSession(file, next);
  }

  focusedCmView(): EditorView | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const cm = cmOf(view?.editor);
    return cm && cm.hasFocus ? cm : null;
  }

  /** Obsidian does not rewrite links inside code blocks, so unsent input blocks are updated here. */
  async relinkInputs(file: TFile, oldPath: string): Promise<void> {
    const md = /\.md$/i;
    const oldName = oldPath.split("/").pop() ?? oldPath;
    const names = new Set([oldPath, oldPath.replace(md, ""), oldName, oldName.replace(md, "")].map((x) => x.toLowerCase()));
    const needle = oldName.replace(md, "").toLowerCase();
    for (const note of this.app.vault.getMarkdownFiles()) {
      if (this.app.metadataCache.getFileCache(note)?.frontmatter?.[FM_KIND] !== "session") continue;
      if (this.controller.isRunning(note.path)) continue;
      const text = await this.app.vault.cachedRead(note);
      if (!text.toLowerCase().includes(needle)) continue;
      const linktext = this.app.metadataCache.fileToLinktext(file, note.path, true);
      let before: string | null = null;
      let after: string | null = null;
      await updateNote(this.app, note, (ls: string[]) => {
        const block = pendingInputBlock(ls);
        if (!block || block.contentEnd < block.contentStart) return null;
        const content = ls.slice(block.contentStart, block.contentEnd + 1).join("\n");
        const next = relinkInputContent(content, (l) => (names.has(l.target.toLowerCase()) && !this.app.metadataCache.getFirstLinkpathDest(l.target, note.path) ? linktext : null));
        if (next === null) return null;
        before = content;
        after = next;
        return [...ls.slice(0, block.contentStart), ...next.split("\n"), ...ls.slice(block.contentEnd + 1)];
      });
      if (after !== null && this.controller.authored.get(note.path) === before) this.controller.authored.set(note.path, after);
    }
  }

  /** The session folder as a vault path ("" for the vault root), created when it does not exist yet. */
  async ensureSessionFolder(): Promise<string> {
    const rawFolder = this.conf.sessionFolder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const folder = rawFolder ? obsidianNormalizePath(rawFolder) : "";
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    return folder;
  }

  /** A note in the session folder under a name that is free; characters Obsidian cannot use in names become "-". */
  private async freePath(name: string): Promise<string> {
    const folder = await this.ensureSessionFolder();
    const base = `${folder ? folder + "/" : ""}${name.replace(/[\\/:*?"<>|#^[\]]/g, "-").trim() || "note"}`;
    let path = obsidianNormalizePath(`${base}.md`);
    for (let seq = 2; this.app.vault.getAbstractFileByPath(path); seq++) path = obsidianNormalizePath(`${base} (${seq}).md`);
    return path;
  }

  async createPlainNote(name: string, content: string): Promise<TFile> {
    const file = await this.app.vault.create(await this.freePath(name), content);
    await this.app.workspace.getLeaf(true).openFile(file);
    return file;
  }

  async newSessionNote(content = "", customFrontmatter?: string[], prefixLines?: string[], name?: string | null): Promise<TFile> {
    const stamp = shownStamp("name");
    const folder = await this.ensureSessionFolder();
    const base = `${folder ? folder + "/" : ""}${(name?.trim() || t("newNoteName", { stamp })).replace(/[\\/:*?"<>|#^[\]]/g, "-")}`;
    let path = obsidianNormalizePath(`${base}.md`);
    for (let seq = 2; this.app.vault.getAbstractFileByPath(path); seq++) path = obsidianNormalizePath(`${base} (${seq}).md`);
    const block = content ? inputBlockLines(content) : emptyInputBlock();
    const fm = customFrontmatter ?? ["---", `${FM_KIND}: session`, `${FM_CREATED}: ${stampNow("YYYY-MM-DD")}`, "---"];
    const body = [...fm, "", ...(prefixLines ? [...prefixLines, ""] : []), ...block, ""].join("\n");
    const file = await this.app.vault.create(path, body);
    if (content) this.controller.noteUserEdit(file.path, body);
    await this.app.workspace.getLeaf(true).openFile(file);
    return file;
  }

  async isSessionNote(file: TFile | null): Promise<boolean> {
    if (!file || file.extension !== "md") return false;
    if (this.app.metadataCache.getFileCache(file)?.frontmatter?.[FM_KIND] === "session") return true;
    return parseFrontmatter(await readLines(this.app, file))[FM_KIND] === "session";
  }

  /** Save an output block's reply as a new note (spec 6.6). */
  async extractOutputToNote(file: TFile): Promise<void> {
    const lines = await readLines(this.app, file);
    const outputs = finalOutputs(lines);
    if (outputs.length === 0) {
      new Notice(t("extractNone"));
      return;
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const cursorLine = view?.file?.path === file.path && view.getMode() === "source" ? view.editor.getCursor().line : -1;
    const target = outputs.find((o) => cursorLine >= o.headerLine && cursorLine <= o.endLine) ?? outputs[outputs.length - 1];
    const unquoted = replyLines(lines, target);
    const backlink = `[[${this.app.metadataCache.fileToLinktext(file, "")}]]`;
    const folder = await this.ensureSessionFolder();
    const stamp = shownStamp("name");
    const name = t("extractName", { note: file.basename, turn: target.marker!.turn, stamp }).replace(/[\\/:*?"<>|#^[\]]/g, "-");
    const base = `${folder ? folder + "/" : ""}${name}`;
    let outPath = obsidianNormalizePath(`${base}.md`);
    for (let seq = 2; this.app.vault.getAbstractFileByPath(outPath); seq++) outPath = obsidianNormalizePath(`${base} (${seq}).md`);
    const content = [t("extractFrom", { link: backlink, turn: target.marker!.turn }), "", unquoted.join("\n").trim(), ""].join("\n");
    const created = await this.app.vault.create(outPath, content);
    await this.app.workspace.getLeaf(true).openFile(created);
  }

  openBar(initial: string, editor: Editor | null, file: TFile | null): void {
    void this.isSessionNote(file).then((session) => this.openBarFor(session, initial, editor, file));
  }

  openBarFor(session: boolean, initial: string, editor: Editor | null, file: TFile | null): void {
    if (session && file) {
      if (this.controller.isRunning(file.path)) {
        this.openSteerBar(file, initial);
        return;
      }
      if (this.controller.isBusy(file.path)) {
        new Notice(t("alreadyRunning"));
        return;
      }
      void readLines(this.app, file).then((lines) => {
        const draft = initial || trailingDraft(lines);
        new PromptBar(this.app, {
          initial: draft,
          selectAll: !initial && draft !== "" && trailingIsErrorRetry(lines),
          hint: t("barHintSession"),
          onSubmit: (text: string) => void this.runInSession(file, text),
        }).open();
      });
      return;
    }
    const selection: string = editor?.getSelection() ?? "";
    const link = file ? this.app.metadataCache.fileToLinktext(file, "") : null;
    const hint = selection ? t("barHintNewSel") : link ? t("barHintNewLink") : t("barHintNew");
    new PromptBar(this.app, {
      initial,
      hint,
      onSubmit: (text: string) =>
        void (async () => {
          const note = await this.newSessionNote(launchContent(text, link, selection || null));
          await this.controller.runFile(note);
        })(),
    }).open();
  }

  async runInSession(file: TFile, text: string): Promise<void> {
    const updated = await updateNote(this.app, file, (lines: string[]) => {
      if (this.controller.isBusy(file.path) || hasRunningTurn(lines)) return null;
      return setTrailingInput(lines, text);
    });
    if (!updated) {
      new Notice(t("alreadyRunning"));
      return;
    }
    const block = inputBlockLines(text);
    this.controller.authored.set(file.path, block.slice(1, -1).join("\n"));
    await this.controller.runFile(file);
  }

  async focusInput(file: TFile): Promise<void> {
    if (!(await this.isSessionNote(file))) {
      new Notice(t("notSessionNote"));
      return;
    }
    await updateNote(this.app, file, (ls: string[]) => {
      const next = ensureTrailingInput(ls);
      return next.join("\n") === ls.join("\n") ? null : next;
    });
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== file.path) return;
    if (view.getMode() !== "source") await view.setState({ ...view.getState(), mode: "source" }, { history: false });
    const lines = view.editor.getValue().split("\n");
    const exec = findExecutableInput(lines);
    if (!exec) return;
    const line = exec.contentEnd >= exec.contentStart ? exec.contentEnd : exec.contentStart;
    view.editor.setCursor({ line, ch: (lines[line] ?? "").length });
    view.editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
    view.editor.focus();
  }

  // -------------------------------------------------------------------------
  // Finding codex (spec 2, 3.5)

  async detect(): Promise<{ path: string | null; how: string; launch: ReturnType<typeof resolveLaunch> | null; env: NodeJS.ProcessEnv; version: string | null; lines: string[] }> {
    const sh = await loadLoginShellEnv();
    const lines = [`login shell: ${sh.shell ?? "(not used on Windows)"} (${sh.ms}ms)${sh.noise ? " / startup output removed" : ""}${sh.error ? ` / failed: ${sh.error}` : ""}`];
    const configured = this.conf.codexPath.trim();
    const candidates = configured ? [configured] : findAllCodex(sh.env);
    const found = await Promise.all(
      candidates.map(async (p) => {
        const launch = resolveLaunch(p, sh.env);
        return { p, launch, v: (await codexVersion(launch, sh.env)).version };
      }),
    );
    lines.push(`found: ${found.map((f) => `${f.p} [${f.launch.how}] (${f.v ?? "unknown"})`).join(", ") || "none"}`);
    const usable = found.filter((f) => f.v !== null);
    const pick = configured ? found[0] : usable.sort((a, b) => compareVersions(b.v!, a.v!))[0] ?? found[0];
    if (!pick || (configured && pick.v === null && !existsSync(configured))) return { path: null, how: "not found", launch: null, env: sh.env, version: null, lines };
    return { path: pick.p, how: configured ? "settings" : "newest", launch: pick.launch, env: sh.env, version: pick.v, lines };
  }

  async detectCached(): Promise<Detected | null> {
    if (this.detected) return this.detected;
    const d = await this.detect();
    if (!d.path || !d.launch) return null;
    this.detected = { launch: d.launch, env: d.env, version: d.version };
    return this.detected;
  }

  forgetDetection(): void {
    this.detected = null;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.conf);
  }
}

/** The keys of Settings whose values are exactly of type V. */
type KeysOf<V> = { [K in keyof Settings]-?: [Settings[K]] extends [V] ? ([V] extends [Settings[K]] ? K : never) : never }[keyof Settings];

class CodexNoteCliSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: CodexNoteCliPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const c = this.plugin.conf;
    const save = async () => {
      await this.plugin.saveSettings();
    };
    containerEl.empty();
    containerEl.createEl("p", { text: t("setIntro", { version: this.plugin.manifest.version }) });
    new Setting(containerEl)
      .setName(t("setCodexPath"))
      .setDesc(t("setCodexPathDesc"))
      .addText((x) =>
        x.setValue(c.codexPath).onChange(async (v) => {
          c.codexPath = v.trim();
          this.plugin.forgetDetection();
          await save();
        }),
      )
      .addButton((b) =>
        b.setButtonText(t("setDetect")).onClick(async () => {
          this.plugin.forgetDetection();
          const d = await this.plugin.detect();
          new Notice(d.path ? t("setDetected", { path: d.path, version: d.version ?? t("versionUnknown") }) : t("setNotDetected"));
        }),
      );
    new Setting(containerEl)
      .setName(t("setModel"))
      .setDesc(t("setModelDesc"))
      .addText((x) =>
        x.setValue(c.model).onChange(async (v) => {
          c.model = v.trim();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t("setEffort"))
      .setDesc(t("setEffortDesc"))
      .addDropdown((d) =>
        d
          .addOptions({ "": t("setEffortDefault"), none: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh" })
          .setValue(c.effort)
          .onChange(async (v) => {
            c.effort = v;
            await save();
          }),
      );

    new Setting(containerEl).setName(t("setLaunchHeading")).setHeading();
    new Setting(containerEl)
      .setName(t("setTrigger"))
      .setDesc(t("setTriggerDesc"))
      .addText((x) =>
        x.setValue(c.trigger).onChange(async (v) => {
          c.trigger = v.trim();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t("setFolder"))
      .setDesc(t("setFolderDesc"))
      .addText((x) =>
        x.setValue(c.sessionFolder).onChange(async (v) => {
          c.sessionFolder = v.trim();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t("setDefaultCwd"))
      .setDesc(t("setDefaultCwdDesc"))
      .addText((x) =>
        x.setValue(c.defaultCwd).onChange(async (v) => {
          c.defaultCwd = v.trim();
          await save();
        }),
      );

    new Setting(containerEl).setName(t("setSafetyHeading")).setHeading();
    new Setting(containerEl)
      .setName(t("setScope"))
      .setDesc(t("setScopeDesc"))
      .addDropdown((d) =>
        d
          .addOptions({ all: t("setScopeAll"), workspace: t("setScopeWorkspace") })
          .setValue(c.approvalScope)
          .onChange(async (v) => {
            c.approvalScope = v === "workspace" ? "workspace" : "all";
            await save();
          }),
      );
    const toggle = (name: string, desc: string | null, key: KeysOf<boolean>) => {
      const st = new Setting(containerEl).setName(name);
      if (desc) st.setDesc(desc);
      st.addToggle((x) =>
        x.setValue(c[key]).onChange(async (v) => {
          c[key] = v;
          await save();
        }),
      );
    };
    const num = (name: string, desc: string | null, key: KeysOf<number>, min: number) => {
      const st = new Setting(containerEl).setName(name);
      if (desc) st.setDesc(desc);
      st.addText((x) =>
        x.setValue(String(c[key])).onChange(async (v) => {
          const n = Number(v);
          if (v.trim() !== "" && Number.isInteger(n) && n >= min) {
            c[key] = n;
            await save();
          }
        }),
      );
    };
    const area = (name: string, desc: string, key: KeysOf<string>, placeholder: string) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addTextArea((x) => {
          x.setPlaceholder(placeholder)
            .setValue(c[key])
            .onChange(async (v) => {
              c[key] = v;
              await save();
            });
          x.inputEl.rows = 4;
        });
    area(t("setSecrets"), t("setSecretsDesc"), "secrets", "~/.ssh");
    toggle(t("setNetwork"), t("setNetworkDesc"), "network");
    toggle(t("setLoadMcp"), t("setUseMcpDesc"), "useMcp");
    new Setting(containerEl)
      .setName(t("setWebSearch"))
      .setDesc(t("setWebSearchDesc"))
      .addDropdown((d) =>
        d
          .addOptions({ "": t("setWebDefault"), disabled: t("setWebOff"), cached: t("setWebCached"), live: t("setWebLive") })
          .setValue(c.webSearch)
          .onChange(async (v) => {
            c.webSearch = (["disabled", "cached", "live"].includes(v) ? v : "") as Settings["webSearch"];
            await save();
          }),
      );
    toggle(t("setAllowConfigRead"), t("setAllowConfigReadDesc"), "allowConfigRead");
    new Setting(containerEl)
      .setName(t("setApiKeySecret"))
      .setDesc(t("setApiKeySecretDesc"))
      .addText((x) =>
        x.setValue(c.apiKeySecret).onChange(async (v) => {
          c.apiKeySecret = v.trim();
          await save();
        }),
      );
    num(t("setApprovalTimeout"), t("setApprovalTimeoutDesc"), "approvalTimeoutSec", 0);

    new Setting(containerEl).setName(t("setBlockHeading")).setHeading();
    containerEl.createEl("p", { cls: "setting-item-description", text: t("setBlockIntro") });
    area(t("setBlockedFolders"), t("setBlockedFoldersDesc"), "blockedFolders", "Private\nJournal/2026");
    area(t("setBlockedTags"), t("setBlockedTagsDesc"), "blockedTags", "#secret\n#private");
    area(t("setBlockedPatterns"), t("setBlockedPatternsDesc"), "blockedPatterns", "**/.env\n*.key");

    new Setting(containerEl).setName(t("setSendHeading")).setHeading();
    num(t("setSizeThreshold"), t("setSizeThresholdDesc"), "sizeThreshold", 0);
    toggle(t("setAttachShell"), t("setAttachShellDesc"), "attachShellResults");
    toggle(t("setTuiKeys"), t("setTuiKeysDesc"), "tuiKeys");
    new Setting(containerEl)
      .setName(t("setPython"))
      .setDesc(t("setPythonDesc"))
      .addText((x) =>
        x.setPlaceholder(process.platform === "win32" ? "python" : "python3").setValue(c.pythonPath).onChange(async (v) => {
          c.pythonPath = v.trim();
          this.plugin.controller.forgetPython();
          await save();
        }),
      )
      .addButton((b) =>
        b.setButtonText(t("setPythonCheck")).onClick(async () => {
          const env = (await this.plugin.detectCached())?.env ?? process.env;
          const r = await this.plugin.controller.python(env, true);
          new Notice(r.ok ? t("pythonOk", { path: r.path, version: r.version }) : r.reason === "winpty" ? t("termNoWinpty") : t("termNoPython", { path: r.path, detail: r.detail }), 10000);
        }),
      );
    num(t("setTermFont"), null, "termFontSize", 6);
    new Setting(containerEl)
      .setName(t("setShell"))
      .setDesc(t("setShellDesc"))
      .addText((x) =>
        x.setValue(c.shell).onChange(async (v) => {
          c.shell = v.trim();
          await save();
        }),
      );
    num(t("setShellTimeout"), t("setShellTimeoutDesc"), "shellTimeoutSec", 1);
    num(t("setShellMax"), t("setShellMaxDesc"), "shellMaxChars", 100);

    new Setting(containerEl).setName(t("setOutputHeading")).setHeading();
    toggle(t("setToolsOpen"), null, "toolsOpen");
    num(t("setToolLimit"), null, "toolRecordLimit", 0);
    num(t("setConcurrent"), null, "maxConcurrent", 1);
    toggle(t("setAllowMermaid"), t("setAllowMermaidDesc"), "allowMermaid");
    toggle(t("setKeepExec"), t("setKeepExecDesc"), "keepExecutableLangs");
    toggle(t("setAutoSummary"), t("setAutoSummaryDesc"), "autoSummary");
    num(t("setAutoSummaryEvery"), null, "autoSummaryEvery", 1);

    new Setting(containerEl).setName(t("setAlwaysHeading")).setHeading();
    containerEl.createEl("p", { cls: "setting-item-description", text: t("setAlwaysNote") });
    const always = this.plugin.controller.alwaysAllowAll();
    if (Object.keys(always).length === 0) containerEl.createEl("p", { text: t("setNone") });
    for (const [cwd, rules] of Object.entries(always)) {
      for (const r of rules) {
        new Setting(containerEl)
          .setName(r)
          .setDesc(cwd)
          .addButton((b) =>
            b.setButtonText(t("setRevoke")).onClick(() => {
              this.plugin.controller.removeAlwaysAllow(cwd, r);
              this.display();
            }),
          );
      }
    }
    new Setting(containerEl).setName(t("setTrustedHeading")).setHeading();
    const list = this.plugin.controller.trustedFolders();
    if (list.length === 0) containerEl.createEl("p", { text: t("setNone") });
    for (const p of list) {
      new Setting(containerEl).setName(p).addButton((b) =>
        b.setButtonText(t("setRevoke")).onClick(() => {
          this.plugin.controller.untrust(p);
          this.display();
        }),
      );
    }
    containerEl.createEl("p", { cls: "setting-item-description", text: t("setLimits") });
  }
}

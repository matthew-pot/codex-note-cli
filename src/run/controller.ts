/**
 * Runs input blocks (spec 3.3, 4.3, 5, 6, 7, 9). Ported from Claude Note CLI 0.5.1's controller;
 * the agent layer is replaced by the app-server session in backend.ts.
 */
import { App, FileSystemAdapter, Notice, TFile } from "obsidian";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promises as fsp } from "node:fs";
import { t, stampNow, shownStamp, clipText, useWidePunct, isBritish } from "../i18n";
import { splitLines } from "../core/fence";
import {
  FM_CWD, FM_EFFORT, FM_KIND, FM_MODEL, FM_PARENT, FM_SUMMARY, FM_SUMMARY_TURN, FM_THREAD, FM_CREATED,
  InputBlock, buildOutputBlock, ensureTrailingInput, finalOutputs, indexDoc, inputText, insertRunningBlock,
  nextTurnNumber, parseFrontmatter, quoteLines, recoverStaleRunning, replaceRunningBlock, setFrontmatterKey,
  stripFrontmatterLines, yamlScalar, findExecutableInput, outputBlockAfter, deleteFrontmatterKey, replyLines, FM_TIER, emptyInputBlock, OutputBlock,
} from "../core/session";
import { SlashName, parseInput } from "../core/input";
import { SLASH, planCli, splitArgs, splitSlashFlags, toToml } from "../core/commands";
import { InteractivePlan, MAX_CONFIG_CHARS, choosesSandbox, interactiveArgs, linkedCliArgs, plainArgs } from "../term/launch";
import { TermEnd, TermStart, endedThread } from "../term/session";
import { PythonCheck, checkPython } from "../term/python";
import { insertTurns, newTurns, noteTids } from "../term/sync";
import { PROFILE_ID } from "../core/protect";
import { buildPrompt, DEVELOPER_INSTRUCTIONS, UNDO_NOTICE, estimateTokens, truncateTail } from "../core/prompt";
import { sanitizeResponse, sanitizeText, inlineLiteral, EXEC_CODE_PLUGINS } from "../core/sanitize";
import { fencedText, formatShellBody, formatToolLines } from "../core/record";
import { BlockedTags, PathEnv, defaultPathEnv, isUnder, matchesPattern, normalizePath, patternToGlobs, relativeTo } from "../core/paths";
import { blockedByPath, parseList } from "../core/context";
import { ProtectReason, threadConfig } from "../core/protect";
import { commandAllowed, commandRules, editRules, editsAllowed } from "../core/allowRules";
import { CodexSession, CommandApprovalRequest, FileApprovalRequest, Outcome, RateWindow, SetupError, ToolRecord } from "./backend";
import { Launch, MAX_TESTED_CODEX_VERSION, MIN_CODEX_VERSION, compareVersions, killTree, redactEnv } from "./proc";
import { DEFAULT_SECRETS, RunProtection, buildRunProtection, realIfExists, realOrParent } from "./protection";
import { collectNotes, resolveContext } from "./context";
import { readLines, updateNote, editorsFor } from "./writer";
import type { AppListResult, ConfigReadResult, ConfigRequirementsResult, ExperimentalFeatureListResult, ExternalAgentConfigResult, GoalResult, HooksListResult, McpStatusResult, ModelListResult, PermissionProfileListResult, PluginInstalledResult, RateLimitsResult, SkillsListResult, ThreadListResult, ThreadReadResult, WireRateWindow, WireTurn } from "./wire";
import { enabledPluginIds } from "../ui/internals";
import type { ChildProcess } from "node:child_process";
import { runProgram, runShellLine } from "./shell";
import { FileChange, TurnRecorder, UndoStore, planUndo, CannotReason } from "./undo";
import { RunPanel, PanelRegistry, Card, CardAnswer } from "../ui/panel";
import { confirmModal, cardModal } from "../ui/modals";

export const NOTE_SIZE_WARN_BYTES = 200 * 1024;
const TRUST_KEY = "codex-note-cli-trusted-cwds";
const ALWAYS_KEY = "codex-note-cli-always-allow";
const USAGE_KEY = "codex-note-cli-thread-usage";
/** Notes whose interactive screen's turns are not written in yet (spec 13.6 step 7). */
const PENDING_SYNC_KEY = "codex-note-cli-pending-sync";

/** What a note asks the interactive screen for: the linked screen (flags, a first instruction, a command to type), or Codex's own choice. */
export type ScreenRequest = { flags: string[]; prompt: string; typeWhenReady?: string } | { plain: string[] };

/** The interactive screens (main.ts: Obsidian tabs; tests: headless sessions). */
export interface TermHost {
  open(o: { key: string; title: string; notePath: string | null; start: Omit<TermStart, "rows" | "cols">; typeWhenReady?: string; onEnd: (screen: string, e: TermEnd, key: string) => void }): Promise<boolean>;
  isOpen(key: string): boolean;
  reveal(key: string): void;
  /** A command line typed into the open screen (text, then Enter). */
  typeInto(key: string, text: string): boolean;
  rename(oldKey: string, newKey: string, title: string): void;
  closeAll(): Promise<void>;
}

const NOTE_PERM_KEY = "codex-note-cli-note-permissions";

/** /init: asks for an AGENTS.md (this plugin's own wording). */
const INIT_PROMPT = [
  "Create a file named AGENTS.md at the root of this working folder: a short guide for coding agents and new contributors.",
  "Look at the folder first, then cover: what the project is and how it is laid out; how to build, run and test it; the code style and naming that the existing files follow; how changes are tested and committed. Keep it specific to what you find, under about 400 words, with headings.",
  "If AGENTS.md already exists, do not overwrite it: say so and suggest improvements instead.",
].join("\n");

/** /plan: there is no plan mode in the stable app-server API, so the turn is told to plan and runs read-only. */
const PLAN_PROMPT = "Plan only. Do not change any file and do not run commands that change anything. Study what is needed, then answer with a concrete, ordered plan: the steps, the files each step touches, the risks, and what you still need to know.";

function stripAnsi(s: string): string {
  // colour and cursor sequences of terminal programs
  // eslint-disable-next-line no-control-regex -- terminal escape sequences start with ESC (0x1b) and may end with BEL (0x07)
  return s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, "").replace(/\r(?!\n)/g, "\n");
}

export interface Settings {
  settingsVersion: number;
  codexPath: string;
  trigger: string;
  sessionFolder: string;
  model: string;
  effort: string;
  approvalScope: "all" | "workspace";
  secrets: string;
  network: boolean;
  useMcp: boolean;
  webSearch: "" | "disabled" | "cached" | "live";
  allowConfigRead: boolean;
  toolsOpen: boolean;
  toolRecordLimit: number;
  maxConcurrent: number;
  blockedFolders: string;
  blockedTags: string;
  blockedPatterns: string;
  sizeThreshold: number;
  attachShellResults: boolean;
  shell: string;
  shellTimeoutSec: number;
  shellMaxChars: number;
  defaultCwd: string;
  apiKeySecret: string;
  allowMermaid: boolean;
  keepExecutableLangs: boolean;
  approvalTimeoutSec: number;
  autoSummary: boolean;
  autoSummaryEvery: number;
  /** The shortcuts of Codex CLI's interactive mode in the input block (core/keys.ts). */
  tuiKeys: boolean;
  /** Python for the interactive screen's pseudo-terminal (spec 13.2); empty: python3 (python on Windows). */
  pythonPath: string;
  termFontSize: number;
}

export const DEFAULTS: Settings = {
  settingsVersion: 1,
  codexPath: "",
  trigger: "/cx",
  sessionFolder: "",
  model: "",
  effort: "",
  approvalScope: "all",
  secrets: DEFAULT_SECRETS.join("\n"),
  network: false,
  useMcp: true,
  webSearch: "",
  allowConfigRead: false,
  toolsOpen: false,
  toolRecordLimit: 2000,
  maxConcurrent: 3,
  blockedFolders: "",
  blockedTags: "",
  blockedPatterns: "",
  sizeThreshold: 20000,
  attachShellResults: true,
  shell: "",
  shellTimeoutSec: 120,
  shellMaxChars: 30000,
  defaultCwd: "",
  apiKeySecret: "",
  allowMermaid: false,
  keepExecutableLangs: false,
  approvalTimeoutSec: 0,
  autoSummary: false,
  autoSummaryEvery: 10,
  tuiKeys: true,
  pythonPath: "",
  termFontSize: 13,
};

export interface Detected {
  launch: Launch;
  env: NodeJS.ProcessEnv;
  version: string | null;
}

interface Active {
  file: TFile;
  cwd: string;
  panel: RunPanel;
  session: CodexSession | null;
  abortCtl: AbortController;
  aborted: boolean;
  shellChild: { child: ChildProcess } | null;
  /** Instructions added to the running turn (turn/steer), shown in the output block. */
  steers: string[];
  /** The turn is written; the automatic summary is being made (its session is not one to steer). */
  summarizing?: boolean;
}

interface ShellResult {
  /** false when the command never started (Codex rejected the request). */
  executed: boolean;
  command: string;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  output: string;
  omitted: number;
}

const REASON_KEY: Record<ProtectReason, string> = {
  blockedFolder: "rBlockedFolder",
  blockedTag: "rBlockedTag",
  blockedPattern: "rBlockedFolder",
  configDir: "rConfigDir",
  sessionNote: "rSessionNote",
  credentials: "rCredentials",
  secret: "rSecret",
  codexHome: "rCodexHome",
  gitHooks: "rGitHooks",
  gitConfig: "rGitConfig",
  agentsDir: "rAgentsDir",
  projectCodex: "rProjectCodex",
  mcpConfig: "rMcp",
};
export const reasonText = (r: ProtectReason) => t(REASON_KEY[r]);

export class Controller {
  readonly panels = new PanelRegistry();
  readonly active = new Map<string, Active>();
  /** Input block contents typed in this editor; anything else is shown before running (spec 7.3). */
  readonly authored = new Map<string, string>();
  /** Notes where :undo ran; the next instruction gets UNDO_NOTICE once (spec 7.4). */
  readonly pendingUndo = new Set<string>();
  readonly starting = new Set<string>();
  readonly undoStore = new UndoStore();
  idleStatus = "";
  warnedNewer = false;
  rate: { primary: RateWindow | null; secondary: RateWindow | null } | null = null;
  createForkNote: ((fm: string[], prefix: string[], draft?: string) => Promise<TFile>) | null = null;
  /** Called when a note has no run any more (main.ts sends the queued input from here). */
  onIdle: ((file: TFile) => void) | null = null;
  /** /exit: close the note's tab. /raw: source mode on or off. */
  closeNote: ((file: TFile) => void) | null = null;
  toggleRaw: ((file: TFile, mode?: "on" | "off") => void) | null = null;
  /** The interactive screens (main.ts: Obsidian tabs; tests: headless). */
  term: TermHost | null = null;
  /** Notes whose thread is open in an interactive screen (spec 13.4: no note turns meanwhile). */
  readonly attached = new Map<string, { thread: string | null; cwd: string; since: number }>();
  private pythonOk: PythonCheck | null = null;
  /** Inputs to send when the running turn ends (Tab while Codex is working), per note. */
  private readonly queued = new Map<string, string[]>();
  /** Inputs sent since Obsidian started, oldest first (for Up/Down and Ctrl+R in other notes). Not saved. */
  readonly sentInputs: string[] = [];
  private readonly fileListCache = new Map<string, { at: number; list: string[] }>();
  /** A new session note (/new, /clear) and a plain note (/export); set by the plugin, which knows the session folder. */
  createSessionNote: ((name: string | null) => Promise<TFile>) | null = null;
  createNote: ((name: string, content: string) => Promise<TFile>) | null = null;

  constructor(
    readonly app: App,
    readonly settings: () => Settings,
    readonly detect: () => Promise<Detected | null>,
    readonly setAuthStatus: (s: string) => void,
    readonly setRunStatus: (s: string) => void,
    readonly pluginVersion: string,
  ) {}

  // -------------------------------------------------------------------------
  // Bookkeeping

  noteUserEdit(path: string, docText: string): void {
    const lines = splitLines(docText);
    const b = indexDoc(lines).pending;
    if (b) this.authored.set(path, inputText(lines, b));
  }

  onRename(file: TFile, oldPath: string): void {
    if (this.authored.has(oldPath)) {
      this.authored.set(file.path, this.authored.get(oldPath)!);
      this.authored.delete(oldPath);
    }
    for (const set of [this.pendingUndo, this.starting]) if (set.delete(oldPath)) set.add(file.path);
    const link = this.attached.get(oldPath);
    if (link) {
      this.attached.delete(oldPath);
      this.attached.set(file.path, link);
    }
    const pend = this.pendingSyncs();
    if (pend[oldPath]) {
      pend[file.path] = pend[oldPath];
      delete pend[oldPath];
      this.app.saveLocalStorage(PENDING_SYNC_KEY, pend);
    }
    this.term?.rename(`note:${oldPath}`, `note:${file.path}`, file.basename);
    const q = this.queued.get(oldPath);
    if (q) {
      this.queued.delete(oldPath);
      this.queued.set(file.path, q);
    }
    const perms = this.notePermsAll();
    if (perms[oldPath]) {
      perms[file.path] = perms[oldPath];
      delete perms[oldPath];
      this.app.saveLocalStorage(NOTE_PERM_KEY, perms);
    }
    const a = this.active.get(oldPath);
    if (a) {
      this.active.delete(oldPath);
      this.active.set(file.path, a);
      this.panels.rekey(oldPath, file.path);
    }
  }

  onDelete(path: string): void {
    this.authored.delete(path);
    this.pendingUndo.delete(path);
    this.queued.delete(path);
    this.attached.delete(path);
    const pend = this.pendingSyncs();
    if (pend[path]) {
      delete pend[path];
      this.app.saveLocalStorage(PENDING_SYNC_KEY, pend);
    }
    if (this.active.get(path)) {
      new Notice(t("noteDeleted"));
      void this.abort(path);
    }
  }

  isRunning(path: string): boolean {
    return this.active.has(path);
  }
  isBusy(path: string): boolean {
    return this.isRunning(path) || this.starting.has(path) || this.attached.has(path);
  }

  /** Stop: turn/interrupt, then the whole process tree after 5 s (spec 9.1). */
  async abort(path: string): Promise<void> {
    const a = this.active.get(path);
    if (!a) return;
    a.panel.setPhase(t("aborting"));
    a.aborted = true;
    a.abortCtl.abort();
    const s = a.session;
    if (s) {
      const ok = await s.interrupt();
      window.setTimeout(() => {
        if (!s.server.exited) s.server.kill(1000);
      }, ok ? 5000 : 1000);
    }
  }

  abortAll(): void {
    // screens are closed the usual way; what they did is written in at the next run (spec 13.6 step 7)
    void this.term?.closeAll();
    for (const a of this.active.values()) {
      a.aborted = true;
      a.abortCtl.abort();
      a.session?.server.kill(1000);
      if (a.shellChild?.child) killTree(a.shellChild.child, 1000);
    }
  }

  async recover(file: TFile): Promise<void> {
    if (this.isBusy(file.path) || file.extension !== "md") return;
    const lines = await readLines(this.app, file);
    if (!lines.some((l) => l.includes("state=running"))) return;
    let recovered: number[] = [];
    await updateNote(this.app, file, (ls) => {
      if (this.isBusy(file.path)) return null;
      const r = recoverStaleRunning(ls, t("staleNote"));
      recovered = r.recovered;
      return r.recovered.length > 0 ? r.lines : null;
    });
    if (recovered.length > 0) new Notice(t("staleNotice", { note: file.basename, turns: recovered.join(t("listSep")) }));
  }

  // -------------------------------------------------------------------------
  // Running

  async runFile(file: TFile): Promise<void> {
    if (this.attached.has(file.path)) {
      new Notice(t("termBusyNote"), 8000);
      return;
    }
    if (this.isBusy(file.path)) {
      new Notice(t("alreadyRunning"));
      return;
    }
    const limit = this.settings().maxConcurrent;
    if (this.starting.size + this.active.size >= limit) {
      new Notice(t("tooManyRuns", { n: limit }));
      return;
    }
    this.starting.add(file.path);
    try {
      await this.runFileInner(file);
    } finally {
      this.starting.delete(file.path);
      if (!this.isBusy(file.path)) this.onIdle?.(file);
    }
  }

  // -------------------------------------------------------------------------
  // The interactive screen (spec 13)

  /** From a note's input ("--flags", "/codex", a screen command): open it and empty the block, or write why not. */
  private async openFromInput(file: TFile, turn: number, startedAt: string, req: ScreenRequest): Promise<void> {
    const err = await this.openInteractive(file, req);
    if (err) return this.writeImmediate(file, turn, startedAt, err);
    // the input went to the screen: nothing of it is left to run
    await updateNote(this.app, file, (ls) => {
      const b = findExecutableInput(ls);
      return b ? [...ls.slice(0, b.startLine), ...emptyInputBlock(), ...ls.slice(b.endLine + 1)] : null;
    });
    this.authored.set(file.path, "");
  }

  /** A Python that can run the pseudo-terminal, checked once (spec 13.2). */
  async python(env: NodeJS.ProcessEnv, force = false): Promise<PythonCheck> {
    const path = this.settings().pythonPath.trim();
    if (!force && this.pythonOk?.ok && (!path || this.pythonOk.path === path)) return this.pythonOk;
    this.pythonOk = await checkPython(path, env);
    return this.pythonOk;
  }

  forgetPython(): void {
    this.pythonOk = null;
  }

  /**
   * Open the interactive screen for a note (spec 13.4). Linked: on the note's thread (or a new one),
   * and written into the note when it ends. Plain ("/codex resume …"): Codex chooses. Returns the
   * reason when it could not be opened.
   */
  async openInteractive(file: TFile, req: ScreenRequest): Promise<string | null> {
    const host = this.term;
    if (!host) return t("termUnavailable");
    const linked = !("plain" in req);
    const key = linked ? `note:${file.path}` : `plain:${file.path}:${Date.now()}`;
    if (linked && host.isOpen(key)) {
      // already open: show it, and pass the command on
      host.reveal(key);
      if (req.typeWhenReady) host.typeInto(key, req.typeWhenReady);
      return null;
    }
    if (this.isRunning(file.path)) return t("alreadyRunning");
    if (linked && this.pendingSyncs()[file.path] && !this.attached.has(file.path)) await this.catchUp(file);
    const s = this.settings();
    const lines = await readLines(this.app, file);
    const fm = this.readFrontmatter(file, lines);
    const vaultRoot = this.vaultRoot();
    if (!vaultRoot) return t("noVault");
    const cwdInfo = await inspectCwd(fm[FM_CWD]?.trim() || s.defaultCwd.trim() || vaultRoot);
    if (!cwdInfo.exists) return t("cwdMissing", { cwd: cwdInfo.real });
    if (!(await this.ensureTrusted(cwdInfo))) return null;
    const d = await this.detect();
    if (!d) return t("codexMissing");
    const env = this.childEnv(d.env);
    const py = await this.python(env);
    if (!py.ok) return py.reason === "winpty" ? t("termNoWinpty") : t("termNoPython", { path: py.path, detail: py.detail });
    const typed = linked ? req.flags : req.plain;
    let config: Record<string, unknown> | null = null;
    if (choosesSandbox(typed)) {
      const ok = await confirmModal(this.app, { title: t("cliUnprotectedTitle"), paragraphs: [t("cliUnprotectedBody"), ...(planCli(["resume", ...typed]).unsandboxed ? [t("cliNoSandbox")] : [])], preformatted: ["codex", ...typed].join(" "), ok: t("continue"), defaultCancel: true });
      if (!ok) return null;
    } else {
      const prot = await this.protection(file, vaultRoot, cwdInfo.real, d.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), this.profileBase(file));
      if (!prot.result.ok) return this.profileError(prot);
      config = await this.screenConfig(d, prot);
    }
    const thread = linked ? fm[FM_THREAD]?.trim() || null : null;
    let args: string[];
    if (linked) {
      const plan: InteractivePlan = { thread, flags: req.flags, prompt: req.prompt, config, approvalPolicy: this.approvalFor(file) };
      const built = interactiveArgs(plan);
      if (built.configChars > MAX_CONFIG_CHARS) return t("termArgsTooLong", { n: built.configChars });
      args = built.args;
    } else {
      const pre = config ? interactiveArgs({ thread: null, flags: [], prompt: "", config, approvalPolicy: this.approvalFor(file) }).args.filter((x) => x !== "--no-daemon") : [];
      args = [...pre, ...plainArgs(req.plain)];
    }
    const since = Math.floor(Date.now() / 1000);
    const start: Omit<TermStart, "rows" | "cols"> = {
      python: py.path,
      argv: [d.launch.command, ...d.launch.prefix, ...args],
      cwd: cwdInfo.real,
      env: { ...env, ...d.launch.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
    };
    if (linked) {
      this.attached.set(file.path, { thread, cwd: cwdInfo.real, since });
      const pend = this.pendingSyncs();
      pend[file.path] = { thread, cwd: cwdInfo.real, since };
      this.app.saveLocalStorage(PENDING_SYNC_KEY, pend);
    }
    const opened = await host.open({
      key,
      title: t("termTitle", { note: file.basename }),
      notePath: linked ? file.path : null,
      start,
      typeWhenReady: linked ? req.typeWhenReady : undefined,
      onEnd: linked ? (screen, _e, now) => void this.afterScreen(now, screen) : () => void 0,
    });
    if (!opened && linked) {
      this.attached.delete(file.path);
      const pend = this.pendingSyncs();
      delete pend[file.path];
      this.app.saveLocalStorage(PENDING_SYNC_KEY, pend);
      return t("termUnavailable");
    }
    this.setRunStatus(t("termStatus", { note: file.basename }));
    return null;
  }

  /** The profile and its companions as -c values: the same as a note turn's thread config (spec 13.5). */
  private async screenConfig(d: Detected, prot: RunProtection): Promise<Record<string, unknown>> {
    if (!prot.result.ok) throw new Error("profile");
    const s = this.settings();
    if (s.useMcp) return threadConfig(prot.result.profile, { webSearch: s.webSearch || null });
    // the names of the MCP servers to turn off come from Codex's configuration
    const session = new CodexSession(d.launch, prot.cwdReal, this.childEnv(d.env), this.pluginVersion);
    try {
      await session.open({ allowNoAccount: true });
      return await this.threadConfigFor(session, prot);
    } finally {
      await session.close(0).catch(() => void 0);
    }
  }

  /** A linked screen has ended: write its turns into the note. */
  private async afterScreen(key: string, screen: string): Promise<void> {
    const path = key.slice("note:".length);
    // the note may have been renamed meanwhile; the key follows it (onRename)
    this.attached.delete(path);
    this.setRunStatus(this.active.size > 0 ? t("statusRunningN", { n: this.active.size }) : this.idleStatus);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    await this.catchUp(file, endedThread(screen));
    this.onIdle?.(file);
  }

  pendingSyncs(): Record<string, { thread: string | null; cwd: string; since: number }> {
    const v: unknown = this.app.loadLocalStorage(PENDING_SYNC_KEY);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, { thread: string | null; cwd: string; since: number }>) : {};
  }

  /**
   * Write the thread's turns that the note does not hold yet (spec 13.6). `ended`: the session the
   * screen named when it ended. Shows a notice for what happened; never throws.
   */
  async catchUp(file: TFile, ended: string | null = null): Promise<void> {
    const pend = this.pendingSyncs()[file.path] ?? null;
    const clear = () => {
      const all = this.pendingSyncs();
      if (all[file.path]) {
        delete all[file.path];
        this.app.saveLocalStorage(PENDING_SYNC_KEY, all);
      }
    };
    const d = await this.detect();
    if (!d) return void new Notice(t("codexMissing"));
    const lines0 = await readLines(this.app, file);
    const fm = this.readFrontmatter(file, lines0);
    const noted = fm[FM_THREAD]?.trim() || null;
    const cwd = pend?.cwd ?? (fm[FM_CWD]?.trim() || this.settings().defaultCwd.trim() || this.vaultRoot() || "");
    const where = await inspectCwd(cwd);
    const session = new CodexSession(d.launch, where.exists ? where.real : this.vaultRoot() ?? cwd, this.childEnv(d.env), this.pluginVersion);
    try {
      await session.open({ allowNoAccount: true });
      const req = <T,>(m: string, p: unknown) => session.server.request<T>(m, p, 30000);
      let thread = noted ?? pend?.thread ?? null;
      if (!thread && ended && (await session.threadExists(ended))) thread = ended;
      if (!thread && pend) {
        // the screen did not say: a session of Codex's screen made in that folder since it opened
        const r = await req<ThreadListResult | null>("thread/list", { limit: 20, cwd: pend.cwd });
        const made = (Array.isArray(r?.data) ? r.data : []).filter((x) => x?.originator === "codex-tui" && typeof x.createdAt === "number" && x.createdAt >= pend.since - 2);
        if (made.length === 1) thread = String(made[0].id);
      }
      if (!thread) {
        if (pend) new Notice(t("termSyncUnknown"), 10000);
        clear();
        return;
      }
      const rd = await req<ThreadReadResult | null>("thread/read", { threadId: thread, includeTurns: true });
      const turns: WireTurn[] = Array.isArray(rd?.thread?.turns) ? rd.thread.turns : [];
      let count = 0;
      let mismatch = false;
      await updateNote(this.app, file, (ls) => {
        const tids = noteTids(ls);
        // the note holds turns, but none of them is in this thread: writing all of it would repeat the history
        if (tids.size > 0 && !turns.some((tu) => tids.has(String(tu?.id)))) {
          mismatch = true;
          return null;
        }
        const fresh = newTurns(turns, tids);
        count = fresh.length;
        return insertTurns(ls, fresh, this.importOptions(cwd), noted ? null : thread);
      });
      if (mismatch) new Notice(t("termSyncMismatch", { id: thread }), 10000);
      else if (count > 0) new Notice(t("termSynced", { n: count, note: file.basename }), 5000);
      if (ended && ended !== thread) new Notice(t("termMovedThread", { id: ended }), 15000);
      clear();
      const after = await readLines(this.app, file);
      const b = findExecutableInput(after);
      if (b) this.authored.set(file.path, inputText(after, b));
    } catch (e) {
      new Notice(t("termSyncFailed", { msg: e instanceof Error ? e.message : String(e) }), 10000);
    } finally {
      await session.close(0).catch(() => void 0);
    }
  }

  private importOptions(cwd: string) {
    const s = this.settings();
    const pad = (n: number) => String(n).padStart(2, "0");
    return {
      cwd,
      footerTail: t("termFooter"),
      sanitize: (text: string) => sanitizeResponse(text, this.sanitizeOptions()).text,
      stateLabel: (st: "done" | "aborted") => (st === "done" ? t("stateDone") : t("stateStopped")),
      stamp: (sec: number | null) => {
        if (sec === null) return { heading: shownStamp("datetime"), time: shownStamp("time") };
        const dt = new Date(sec * 1000);
        const y = dt.getFullYear(), mo = pad(dt.getMonth() + 1), da = pad(dt.getDate()), hh = pad(dt.getHours()), mi = pad(dt.getMinutes());
        const uk = isBritish();
        return { heading: uk ? `${da}/${mo}/${y} ${hh}:${mi}` : `${y}-${mo}-${da} ${hh}:${mi}`, time: `${hh}:${mi}` };
      },
      toolLimit: s.toolRecordLimit,
      toolsOpen: s.toolsOpen,
    };
  }

  // -------------------------------------------------------------------------
  // While Codex is working: add to the turn (Enter) or keep for the next one (Tab)

  /** turn/steer. Returns null when Codex took the text, otherwise the reason to show. */
  async steer(path: string, text: string): Promise<string | null> {
    const a = this.active.get(path);
    const session = a?.session;
    if (!a || !session || a.aborted || a.summarizing || !session.currentTurnId) return t("steerNoTurn");
    const r = await session.steer(this.turnInput(text));
    if (!r.ok) return t("steerFailed", { msg: r.message });
    a.steers.push(text);
    return null;
  }

  queue(path: string, text: string): void {
    this.queued.set(path, [...(this.queued.get(path) ?? []), text]);
  }

  queuedCount(path: string): number {
    return this.queued.get(path)?.length ?? 0;
  }

  /** The oldest queued input of a note, removed from the queue. */
  takeQueued(path: string): string | null {
    const q = this.queued.get(path);
    if (!q || q.length === 0) return null;
    const next = q.shift()!;
    if (q.length === 0) this.queued.delete(path);
    return next;
  }

  /** Put an input back at the front (the turn before it failed, so it was not sent). */
  requeue(path: string, text: string): void {
    this.queued.set(path, [text, ...(this.queued.get(path) ?? [])]);
  }

  /** Ctrl+O and /copy: the last finished reply, on the clipboard. false when there is none. */
  async copyLastReply(file: TFile): Promise<boolean> {
    const lines = await readLines(this.app, file);
    const last = finalOutputs(lines).pop();
    const text = last ? replyLines(lines, last).join("\n").trim() : "";
    if (!text) return false;
    await navigator.clipboard.writeText(text);
    return true;
  }

  /** The working folder a note's runs use (frontmatter, then the default, then the vault). */
  cwdOf(file: TFile): string | null {
    const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>;
    return (typeof fm[FM_CWD] === "string" && fm[FM_CWD].trim()) || this.settings().defaultCwd.trim() || this.vaultRoot();
  }

  /**
   * Files of the working folder for "@" (paths relative to it, "/" separators). Hidden folders and
   * node_modules are skipped; at most 5000 files and 8 levels, cached for 30 seconds.
   */
  async filesForFile(file: TFile): Promise<string[]> {
    const cwd = this.cwdOf(file);
    if (!cwd) return [];
    const hit = this.fileListCache.get(cwd);
    if (hit && Date.now() - hit.at < 30000) return hit.list;
    const list: string[] = [];
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (list.length >= 5000 || depth > 8) return;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
      for (const e of entries) {
        if (list.length >= 5000) return;
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(join(dir, e.name), r, depth + 1);
        else if (e.isFile()) list.push(r);
      }
    };
    await walk(cwd, "", 0);
    this.fileListCache.set(cwd, { at: Date.now(), list });
    return list;
  }

  private async runFileInner(file: TFile): Promise<void> {
    // turns made in an interactive screen that could not be written in yet come first (spec 13.6 step 7)
    if (this.pendingSyncs()[file.path]) await this.catchUp(file);
    const s = this.settings();
    const lines = await readLines(this.app, file);
    const input = findExecutableInput(lines);
    if (!input) {
      new Notice(t("noInput"));
      return;
    }
    const content = inputText(lines, input);
    const parsed = parseInput(content);
    switch (parsed.kind) {
      case "empty":
        return;
      case "misplacedCommand":
        new Notice(t("misplacedCommand", { name: parsed.name }) + (parsed.name === "cwd" ? t("cwdExample") : ""));
        return;
      case "unknownSlash":
        new Notice(t("unknownSlash", { name: parsed.name }), 8000);
        return;
      case "misplacedSlash":
        new Notice(t("misplacedSlash", { name: parsed.name }));
        return;
      default:
        break;
    }
    if (this.authored.get(file.path) !== content) {
      const ok = await confirmModal(this.app, {
        title: t("unauthoredTitle"),
        paragraphs: [t("unauthoredP1"), t("unauthoredP2")],
        preformatted: content,
        ok: t("unauthoredOk"),
        defaultCancel: true,
      });
      if (!ok) return;
      this.authored.set(file.path, content);
    }
    if (this.sentInputs[this.sentInputs.length - 1] !== content) this.sentInputs.push(content);
    if (this.sentInputs.length > 200) this.sentInputs.splice(0, this.sentInputs.length - 200);
    const vaultRoot = this.vaultRoot();
    if (!vaultRoot) {
      new Notice(t("noVault"));
      return;
    }
    const fm = this.readFrontmatter(file, lines);
    const cwd = fm[FM_CWD]?.trim() || s.defaultCwd.trim() || vaultRoot;
    // A retry replaces the error block under the input block, so it keeps that block's number;
    // otherwise every failed attempt would leave a gap in the turn numbers.
    const retried = outputBlockAfter(lines, input);
    const turn = retried?.marker?.state === "error" ? retried.marker.turn : nextTurnNumber(lines);
    const startedAt = shownStamp("datetime");
    const threadId = fm[FM_THREAD]?.trim() || null;

    if (parsed.kind === "command" && parsed.command.name === "cwd") {
      await this.changeCwd(file, turn, startedAt, parsed.command.arg, cwd);
      return;
    }
    const cwdInfo = await inspectCwd(cwd);
    if (!cwdInfo.exists) {
      await this.writeImmediate(file, turn, startedAt, t("cwdMissing", { cwd }));
      return;
    }
    if (!(await this.ensureTrusted(cwdInfo))) return;

    if (parsed.kind === "command") {
      switch (parsed.command.name) {
        case "undo":
          await this.runUndo(file, lines, turn, startedAt, threadId);
          return;
        case "fork":
          await this.runFork(file, lines, turn, startedAt, parsed.command.turn, threadId, fm[FM_CWD]?.trim() || null, cwdInfo.real, vaultRoot);
          return;
        case "summary":
          await this.runSummary(file, lines, turn, startedAt, cwdInfo.real, vaultRoot, true);
          return;
      }
      return;
    }

    for (const other of this.active.values()) {
      if (samePath(other.cwd, cwdInfo.real)) {
        const ok = await confirmModal(this.app, { title: t("sameCwdTitle"), paragraphs: [t("sameCwdBody", { note: other.file.basename })], ok: t("continue"), defaultCancel: true });
        if (!ok) return;
        break;
      }
    }

    // "/" commands (spec 5.2, core/commands.ts). Only compact, review, init, plan and mention run as a
    // turn on this note's thread; everything else is answered here and writes its own block.
    let prompt = parsed.kind === "prompt" ? parsed : null;
    let slashTurn: { name: SlashName; arg: string } | null = null;
    let slashLabel: string | null = null;
    let forcedBase: ":read-only" | null = null;
    const extraRefs: Array<{ name: string; absPath: string }> = [];
    const extraNotes: string[] = [];
    if (parsed.kind === "slash") {
      const name = parsed.name;
      if (SLASH[name].kind !== "turn" || name === "side") {
        await this.runSlash(file, lines, turn, startedAt, name, parsed.arg, { threadId, fm, cwd: cwdInfo.real, cwdRaw: fm[FM_CWD]?.trim() || null, vaultRoot, dash: parsed.dash });
        return;
      }
      if (name === "compact" || name === "review") slashTurn = { name, arg: parsed.arg };
      else {
        slashLabel = `/${name}`;
        let text: string;
        if (name === "init") text = INIT_PROMPT;
        else if (name === "plan") {
          if (!parsed.arg.trim()) return void (await this.writeImmediate(file, turn, startedAt, t("slashNeedsArg", { name, hint: SLASH[name].hint ?? "" })));
          text = `${PLAN_PROMPT}\n\n${parsed.arg}`;
          forcedBase = ":read-only";
          extraNotes.push(t("planNote"));
        } else {
          // /mention <path> [instruction]
          const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*([\s\S]*)$/.exec(parsed.arg);
          const raw = m ? m[1] ?? m[2] ?? m[3] : "";
          if (!m || !raw || !m[4].trim()) return void (await this.writeImmediate(file, turn, startedAt, t("slashNeedsArg", { name, hint: SLASH[name].hint ?? "" })));
          const expanded = raw.replace(/^~(?=$|[\\/])/, homedir());
          const abs = isAbsolute(expanded) ? expanded : resolve(cwdInfo.real, expanded);
          const real = await realIfExists(abs);
          if (!real) return void (await this.writeImmediate(file, turn, startedAt, t("pathMissing", { path: abs })));
          extraRefs.push({ name: basename(abs), absPath: real.real });
          text = m[4].trim();
        }
        prompt = { kind: "prompt", shellLines: [], text, links: [], fullEmbeds: [], skills: [], warnings: [] };
      }
    }

    const shellViaCodex = s.attachShellResults;
    const agentNeeded = slashTurn !== null || (!!prompt && (prompt.text.trim() !== "" || prompt.links.length > 0 || prompt.fullEmbeds.length > 0));
    const d = await this.detect();
    if (!d && (agentNeeded || shellViaCodex)) {
      await this.writeImmediate(file, turn, startedAt, t("codexMissing"));
      return;
    }
    if (d?.version && compareVersions(d.version, MIN_CODEX_VERSION) < 0) {
      await this.writeImmediate(file, turn, startedAt, t("codexTooOld", { version: d.version, min: MIN_CODEX_VERSION }));
      return;
    }
    if (prompt && !agentNeeded && !shellViaCodex) {
      await this.runShellOnlyLocal(file, content, turn, startedAt, prompt.shellLines, prompt.warnings, cwdInfo.real, d?.env ?? process.env);
      return;
    }

    // Protection first: it decides which links may be sent (spec 6.1, 7.2).
    const env = defaultPathEnv(process.platform);
    const codexHomeGuess = d!.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const base = forcedBase ?? this.profileBase(file);
    let prot = await this.protection(file, vaultRoot, cwdInfo.real, codexHomeGuess, base);
    if (!prot.result.ok) {
      await this.writeImmediate(file, turn, startedAt, this.profileError(prot));
      return;
    }
    // a file named with /mention is subject to the same blocks as a link
    for (const ref of extraRefs) {
      const denied = prot.denied.lookup(ref.absPath);
      const rel = relativeTo(ref.absPath, prot.vaultReal, env);
      const why = denied ? reasonText(denied.reason) : rel ? blockedByPath(rel, this.blockConfig(), env) : null;
      if (why) return void (await this.writeImmediate(file, turn, startedAt, t("wBlocked", { label: ref.absPath, reason: why })));
    }
    const notes: string[] = [...(prompt?.warnings ?? []), ...extraNotes];
    let ctx = { references: [] as Array<{ name: string; absPath: string }>, embeds: [] as Array<{ path: string; section: string | null; content: string }>, warnings: [] as string[] };
    if (prompt && (prompt.links.length > 0 || prompt.fullEmbeds.length > 0)) {
      ctx = await resolveContext({
        app: this.app,
        note: file,
        vaultRoot,
        vaultReal: prot.vaultReal,
        links: prompt.links,
        fullEmbeds: prompt.fullEmbeds,
        block: this.blockConfig(),
        blockedTags: new BlockedTags(parseList(s.blockedTags)),
        blockedAbs: prot.blockedFolderAbs,
        env,
        denied: (ps) => {
          for (const p of ps) {
            const e = prot.denied.lookup(p);
            if (e) return reasonText(e.reason);
          }
          return null;
        },
      });
      notes.push(...ctx.warnings);
    }
    const undoNotice = this.pendingUndo.has(file.path);
    const promptText = prompt ? buildPrompt({ undoNotice, references: [...ctx.references, ...extraRefs], embeds: ctx.embeds, instruction: prompt.text }) : "";
    const tokens = estimateTokens(promptText);
    if (prompt && tokens > s.sizeThreshold) {
      const ok = await confirmModal(this.app, {
        title: t("sizeTitle"),
        paragraphs: [
          t("sizeP1", { tokens: tokens.toLocaleString(), threshold: s.sizeThreshold.toLocaleString() }),
          ...(ctx.embeds.length > 0 ? [t("sizeEmbeds", { list: ctx.embeds.map((e) => t("sizeEmbedItem", { path: `${e.path}${e.section ? "#" + e.section : ""}`, chars: [...e.content].length.toLocaleString() })).join(t("listSep")) })] : []),
        ],
        ok: t("send"),
        defaultCancel: true,
      });
      if (!ok) return;
    }

    const active = this.begin(file, cwdInfo.real);
    try {
      if (!(await this.writeRunning(file, content, turn, startedAt))) return;
      const failedTid = this.failedTurnBefore(lines, input);
      const revert = { done: false };
      const res = await this.execute(active, {
        d: d!,
        prot,
        threadId,
        fm,
        vaultRoot,
        failedTid,
        revert,
        shellLines: prompt?.shellLines ?? [],
        shellViaCodex,
        input: prompt && agentNeeded ? this.turnInput(promptText) : null,
        skills: prompt?.skills ?? [],
        slash: slashTurn,
        base,
        approvalPolicy: this.approvalFor(file),
        rebuild: async (codexHome) => (prot = await this.protection(file, vaultRoot, cwdInfo.real, codexHome, base)),
      });
      res.footerTail ??= slashLabel;
      notes.push(...res.notes);
      // Stopped by the user while Codex was still starting: the child was ended, which shows up as a
      // start-up failure. Report what happened, not the symptom.
      if (active.aborted && res.outcome.state === "error" && res.outcome.errorKind !== "interrupted") {
        res.outcome.errorKind = "interrupted";
        res.outcome.errorMessage = null;
      }
      // Once a ! line has run, a failure is "stopped", not a retryable error: a retry would run the
      // line again (spec 4.3). This also covers failures before Codex was reached (sign-in, profile).
      if (res.outcome.state === "error" && res.shell.some((r) => r.executed)) res.outcome.state = "aborted";
      // A retry that fails before Codex starts a turn keeps the earlier failed turn's ID, so the
      // next retry still removes it from the thread.
      if (res.outcome.state === "error" && !res.outcome.tid && failedTid && !revert.done) res.outcome.tid = failedTid;
      if (res.outcome.state !== "error" && undoNotice && prompt && agentNeeded) this.pendingUndo.delete(file.path);
      await this.finalize(active, turn, startedAt, res.outcome, { notes, shell: res.shell, tokens: prompt && agentNeeded ? tokens : null, footerTail: res.footerTail });
      // The automatic summary belongs to the run: the note stays busy, Esc stops it, and unloading the
      // plugin ends its Codex process. (Run in the background after the run, none of that held.)
      if (!active.aborted && res.outcome.state === "done" && s.autoSummary && s.autoSummaryEvery > 0 && turn % s.autoSummaryEvery === 0) {
        active.summarizing = true;
        this.setRunStatus(t("statusSummarizing", { note: file.basename }));
        const ls = await readLines(this.app, file).catch(() => null);
        if (ls && !active.aborted) await this.runSummary(file, ls, turn, startedAt, cwdInfo.real, vaultRoot, false, active).catch(() => void 0);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      new Notice(t("unexpected", { msg }));
      await this.finalize(active, turn, startedAt, null, { notes, shell: [], tokens: null }, msg);
    } finally {
      this.end(active);
    }
  }

  /** The tid of a failed turn to remove before this run (spec 4.3): the error block being retried. */
  private failedTurnBefore(lines: readonly string[], input: InputBlock): string | null {
    const after = outputBlockAfter(lines, input);
    return after?.marker?.state === "error" ? after.marker.tid : null;
  }

  private turnInput(text: string): unknown[] {
    return [{ type: "text", text, text_elements: [] }];
  }

  private profileError(prot: RunProtection): string {
    const r = prot.result;
    if (r.ok) return "";
    if (r.error === "tooManyDenies") return t("tooManyDenies", { count: r.count, limit: r.limit });
    return t("cwdBlocked", { reason: reasonText(r.entry.reason) });
  }

  private blockConfig() {
    const s = this.settings();
    return { folders: parseList(s.blockedFolders), tags: parseList(s.blockedTags), patterns: parseList(s.blockedPatterns) };
  }

  async protection(file: TFile | null, vaultRoot: string, cwd: string, codexHome: string, base?: ":read-only" | ":workspace"): Promise<RunProtection> {
    const s = this.settings();
    const block = this.blockConfig();
    const notes = collectNotes(this.app, new BlockedTags(block.tags));
    return buildRunProtection({
      env: defaultPathEnv(process.platform),
      vaultRoot,
      configDir: this.app.vault.configDir,
      cwd,
      home: homedir(),
      codexHome,
      sessionNote: file ? join(vaultRoot, file.path) : null,
      blockedFolders: block.folders,
      allNotes: notes.all,
      taggedNotes: notes.tagged,
      patterns: block.patterns,
      secrets: parseList(s.secrets),
      allowConfigRead: s.allowConfigRead,
      base: base ?? this.profileBase(file),
      network: s.network,
    });
  }

  /** The profile's base: the note's own choice (/permissions), else the setting. */
  private profileBase(file?: TFile | null): ":read-only" | ":workspace" {
    const own = file ? this.notePermsAll()[file.path]?.scope : undefined;
    return (own ?? this.settings().approvalScope) === "workspace" ? ":workspace" : ":read-only";
  }

  private approvalFor(file: TFile): "on-request" | "never" {
    return this.notePermsAll()[file.path]?.approval === "never" ? "never" : "on-request";
  }

  /**
   * Per-note choices made with /permissions. Kept in this device's local storage, not in the
   * note's properties: a note that arrives from elsewhere must not be able to widen its own permissions.
   */
  private notePermsAll(): Record<string, { scope?: "all" | "workspace"; approval?: "on-request" | "never" }> {
    const v: unknown = this.app.loadLocalStorage(NOTE_PERM_KEY);
    return v && typeof v === "object" ? { ...(v as Record<string, { scope?: "all" | "workspace"; approval?: "on-request" | "never" }>) } : {};
  }

  private async mcpNames(session: CodexSession, cwd: string): Promise<string[]> {
    try {
      const r = await session.request<ConfigReadResult | null>("config/read", { cwd, includeLayers: false }, 15000);
      const servers = r?.config?.mcp_servers;
      return servers && typeof servers === "object" ? Object.keys(servers) : [];
    } catch {
      return [];
    }
  }

  private async threadConfigFor(session: CodexSession, prot: RunProtection, opts: { forSummary?: boolean } = {}): Promise<Record<string, unknown>> {
    const s = this.settings();
    if (!prot.result.ok) throw new Error("profile");
    const disableMcp = opts.forSummary || !s.useMcp ? await this.mcpNames(session, prot.cwdReal) : [];
    const webSearch = opts.forSummary ? "disabled" : s.webSearch || null;
    return threadConfig(prot.result.profile, { webSearch, disableMcp });
  }

  /** The app-server part of a run: open, load the thread, revert, ! lines, the turn (spec 3.3). */
  private async execute(
    a: Active,
    o: {
      d: Detected;
      prot: RunProtection;
      threadId: string | null;
      fm: Record<string, string>;
      vaultRoot: string;
      failedTid: string | null;
      /** Set when the failed turn was removed from the thread. */
      revert: { done: boolean };
      shellLines: string[];
      shellViaCodex: boolean;
      input: unknown[] | null;
      skills: string[];
      slash: { name: SlashName; arg: string } | null;
      base: ":read-only" | ":workspace";
      approvalPolicy: "on-request" | "never";
      rebuild: (codexHome: string) => Promise<RunProtection>;
    },
  ): Promise<{ outcome: Outcome; shell: ShellResult[]; notes: string[]; footerTail: string | null }> {
    const s = this.settings();
    const notes: string[] = [];
    const shell: ShellResult[] = [];
    // ! lines without Codex (the setting is off): run them first, as Claude Note CLI did
    if (!o.shellViaCodex && o.shellLines.length > 0) {
      for (const command of o.shellLines) {
        if (a.aborted) break;
        a.panel.setPhase(t("phaseShell", { cmd: clipText(command, 60) }));
        const r = await runShellLine(command, { shell: s.shell, cwd: a.cwd, env: o.d.env, timeoutMs: s.shellTimeoutSec * 1000, maxChars: s.shellMaxChars, onSpawn: (c) => (a.shellChild = { child: c }) }, a.abortCtl.signal);
        shell.push({ ...r, executed: true });
        a.panel.upsertTool({ id: `shell-${shell.length}`, name: "!", summary: command, sub: false, decision: null, result: { isError: r.exitCode !== 0, text: r.output } });
      }
      if (a.aborted || !o.input) {
        const st = a.aborted ? "aborted" : "done";
        return { outcome: { ...emptyOutcome(st), receivedAnything: shell.length > 0 }, shell, notes, footerTail: o.input ? null : t("shellOnly") };
      }
    }

    const session = new CodexSession(o.d.launch, a.cwd, this.childEnv(o.d.env), this.pluginVersion);
    a.session = session;
    const recorders = new Map<string, TurnRecorder>();
    try {
      a.panel.setPhase(t("phaseStarting"));
      try {
        await session.open({ allowNoAccount: this.hasApiKey() });
      } catch (e) {
        return { outcome: this.setupOutcome(e, session), shell, notes, footerTail: null };
      }
      this.showAuth(session);
      this.warnIfNewer(session.version);
      let prot = o.prot;
      if (session.codexHome && !samePath(session.codexHome, o.d.env.CODEX_HOME?.trim() || join(homedir(), ".codex"))) {
        prot = await o.rebuild(session.codexHome);
        if (!prot.result.ok) return { outcome: { ...emptyOutcome("error"), errorKind: "profile", errorMessage: this.profileError(prot) }, shell, notes, footerTail: null };
      }
      const config = await this.threadConfigFor(session, prot);
      let threadId = o.threadId;
      if (threadId && !(await session.threadExists(threadId))) {
        const ok = await confirmModal(this.app, { title: t("sessionMissingTitle"), paragraphs: [t("sessionMissingP1"), t("sessionMissingP2")], ok: t("sessionMissingOk") });
        if (!ok) return { outcome: { ...emptyOutcome("error"), errorKind: "thread-missing", errorMessage: null }, shell, notes, footerTail: null };
        threadId = null;
        o.revert.done = true; // the failed turn stayed behind in the old thread
      }
      session.setHooks(this.hooks(a, prot), (turnId) => {
        if (!session.threadId) return null;
        let r = recorders.get(turnId);
        if (!r) recorders.set(turnId, (r = new TurnRecorder(session.threadId, turnId, a.cwd)));
        return r;
      });
      const base = o.base;
      let loaded;
      try {
        loaded = await session.loadThread({ threadId, cwd: a.cwd, config, base, approvalPolicy: o.approvalPolicy, developerInstructions: DEVELOPER_INSTRUCTIONS });
      } catch (e) {
        return { outcome: this.setupOutcome(e, session), shell, notes, footerTail: null };
      }
      if (!threadId || threadId !== loaded.threadId) {
        await updateNote(this.app, a.file, (ls) => setFrontmatterKey(setFrontmatterKey(ls, FM_KIND, "session"), FM_THREAD, loaded.threadId));
      }
      if (o.failedTid && threadId) {
        const err = await session.revert(o.failedTid);
        if (err) notes.push(t("revertFailed", { msg: err }));
        else o.revert.done = true;
      }
      if (a.aborted) return { outcome: { ...session.outcome(null), state: "error", errorKind: "interrupted" }, shell, notes, footerTail: null };

      // ! lines through thread/shellCommand, one Codex turn each (spec 5.3)
      let lastTid: string | null = null;
      if (o.shellViaCodex) {
        for (const command of o.shellLines) {
          if (a.aborted) break;
          a.panel.setPhase(t("phaseShell", { cmd: clipText(command, 60) }));
          const r = await session.shell(command, s.shellTimeoutSec * 1000);
          lastTid = r.turnId ?? lastTid;
          const trimmed = truncateTail(r.output, s.shellMaxChars);
          shell.push({ executed: r.accepted, command, exitCode: r.exitCode, killed: r.status === "interrupted", timedOut: r.timedOut, output: trimmed.text, omitted: trimmed.omitted });
        }
        if (!o.input && !o.slash) {
          const outcome = session.outcome({ status: a.aborted ? "interrupted" : "completed", id: lastTid ?? undefined }, { tidOverride: lastTid });
          outcome.tools = outcome.tools.filter((x) => x.name !== "!"); // the shell records are written from `shell`
          return { outcome, shell, notes, footerTail: shell.length > 0 ? t("shellOnlyCx") : null };
        }
      }
      if (a.aborted) {
        const outcome = session.outcome(null, { tidOverride: lastTid });
        outcome.tools = outcome.tools.filter((x) => x.name !== "!");
        return { outcome, shell, notes, footerTail: null };
      }

      a.panel.setPhase(t("phaseWaiting"));
      let turn: WireTurn | null;
      let footerTail: string | null = null;
      const model = o.fm[FM_MODEL]?.trim() || s.model.trim() || null;
      const effort = o.fm[FM_EFFORT]?.trim() || s.effort.trim() || null;
      if (o.slash?.name === "compact") {
        turn = await session.special("thread/compact/start", {});
        footerTail = "/compact";
      } else if (o.slash?.name === "review") {
        turn = await session.special("review/start", { target: reviewTarget(o.slash.arg), delivery: "inline" });
        footerTail = "/review";
      } else {
        const input = [...(o.input ?? [])];
        if (o.skills.length > 0) {
          const known = await this.skillsFor(session, a.cwd);
          for (const name of o.skills) {
            const hit = known.find((k) => k.name === name);
            if (hit) input.push({ type: "skill", name: hit.name, path: hit.path });
          }
        }
        a.panel.setPhase(t("phaseRunning"));
        turn = await session.turn(input, { model, effort, serviceTier: o.fm[FM_TIER]?.trim() || null });
      }
      const outcome = session.outcome(turn);
      outcome.tools = outcome.tools.filter((x) => x.name !== "!" || !o.shellViaCodex);
      if (outcome.usage && session.threadId) this.saveUsage(session.threadId, outcome.usage.contextPct, session.model);
      // keep undo records and the diff (spec 7.4, 5.2 /diff)
      await session.close();
      for (const r of recorders.values()) {
        const m = r.manifest();
        if (m) await this.undoStore.save(m).catch((e) => console.warn("[codex-note-cli] could not save undo record", e));
      }
      if (outcome.diff && session.threadId && outcome.tid) await this.saveDiff(session.threadId, outcome.tid, outcome.diff);
      return { outcome, shell, notes, footerTail };
    } finally {
      await session.close(0).catch(() => void 0);
      a.session = null;
    }
  }

  private setupOutcome(e: unknown, session: CodexSession): Outcome {
    const o = emptyOutcome("error");
    if (e instanceof SetupError) {
      o.errorKind = e.kind;
      if (e.kind === "version") o.errorMessage = t("codexTooOld", { version: e.message, min: MIN_CODEX_VERSION });
      else if (e.kind === "profile") o.errorMessage = e.message === "mismatch" ? t("profileMismatch") : t("profileFailed", { msg: e.detail ?? "" });
      else if (e.kind === "provider-mismatch") o.errorMessage = t("guideFailed", { msg: e.message });
      else o.errorMessage = e.message + (e.detail && e.kind === "spawn" ? `\n\nstderr:\n${e.detail.trim().slice(-1000)}` : "");
    } else {
      o.errorKind = "other";
      o.errorMessage = e instanceof Error ? e.message : String(e);
    }
    o.threadId = session.threadId;
    return o;
  }

  private showAuth(session: CodexSession): void {
    const a = session.account;
    if (a.type === "chatgpt") this.setAuthStatus(t("authChatgpt", { plan: a.planType ?? "?" }));
    else if (a.type === "apiKey") this.setAuthStatus(t("authApiKey"));
    else if (a.type === "none") this.setAuthStatus(t("authNone"));
    else this.setAuthStatus(t("authCustom"));
  }

  private warnIfNewer(v: string | null): void {
    if (v && !this.warnedNewer && compareVersions(v, MAX_TESTED_CODEX_VERSION) > 0) {
      this.warnedNewer = true;
      new Notice(t("codexNewerWarn", { version: v, tested: MAX_TESTED_CODEX_VERSION }), 8000);
    }
  }

  // -------------------------------------------------------------------------
  // Approvals (spec 7.1)

  private hooks(a: Active, prot: RunProtection) {
    const env = defaultPathEnv(process.platform);
    return {
      onText: (d: string) => a.panel.appendText(d),
      onTool: (r: ToolRecord) => a.panel.upsertTool(r),
      onReconnect: (n: number, max: number) => a.panel.setPhase(t("reconnecting", { n, max: max || "?" })),
      onWarning: (w: string) => this.setRunStatus(`Codex: ${clipText(w, 80)}`),
      onRateLimits: (primary: RateWindow | null, secondary: RateWindow | null) => (this.rate = { primary, secondary }),
      onUnhandled: (method: string, label: string) =>
        a.panel.upsertTool({ id: `req-${method}-${Date.now()}`, name: method, summary: "", sub: false, decision: label === "elicitation" ? t("decElicitation") : t("decUnsupported"), result: null }),
      approveCommand: (r: CommandApprovalRequest) => this.approveCommand(a, prot, env, r),
      approveFile: (r: FileApprovalRequest) => this.approveFile(a, prot, env, r),
      approvePermissions: async (r: { reason: string | null; permissions: { network: unknown; fileSystem: unknown } }) => {
        const card: Card = {
          kind: "approval",
          title: t("cardPermTitle"),
          rows: [[t("rowPermissions"), clipText(JSON.stringify({ network: r.permissions.network ?? undefined, fileSystem: r.permissions.fileSystem ?? undefined }), 600)]],
          body: null,
          reason: r.reason,
          warning: null,
          note: t("cardCmdNote"),
          sub: false,
          alwaysRules: null,
          alwaysNote: null,
          defaultToNo: true,
        };
        const ans = await this.present(a, card);
        const grant = ans.kind === "allow" || ans.kind === "allowAlways";
        return { grant, label: grant ? t("decAllow") : t("decDeny") };
      },
      ask: async (r: { questions: Extract<Card, { kind: "question" }>["questions"] }) => {
        const card: Card = { kind: "question", questions: r.questions };
        const ans = await this.present(a, card);
        return ans.kind === "answers" ? ans.answers : null;
      },
    };
  }

  private async approveCommand(a: Active, prot: RunProtection, env: PathEnv, r: CommandApprovalRequest): Promise<{ decision: "accept" | "decline"; label: string }> {
    // the guard comes first, before remembered rules (spec 7.1)
    const hit = prot.guard.matchCommand(`${r.command}\n${r.inner}`, r.cwd);
    if (hit) return { decision: "decline", label: t("decGuardDeclined", { reason: reasonText(hit.entry.reason) }) };
    if (!r.network && commandAllowed(this.alwaysAllowFor(a.cwd), r.inner, env)) return { decision: "accept", label: t("decAlwaysSaved") };
    const rows: Array<[string, string]> = [[t("rowCommand"), r.inner]];
    if (r.cwd) rows.push([t("rowCwd"), r.cwd]);
    if (r.network) rows.push([t("rowNetwork"), `${r.network.protocol} ${r.network.host}`.trim()]);
    const outside = r.cwd ? !isUnder(normalizePath(await realOrParent(r.cwd), env), normalizePath(a.cwd, env), env) : false;
    const rules = r.network ? [] : commandRules(r.inner);
    const card: Card = {
      kind: "approval",
      title: t("cardCmdTitle"),
      rows,
      body: null,
      reason: r.reason,
      warning: outside ? t("warnOutside") : null,
      note: t("cardCmdNote"),
      sub: false,
      alwaysRules: rules.length > 0 ? rules : null,
      alwaysNote: t("alwaysNoteCmd"),
      defaultToNo: false,
    };
    const ans = await this.present(a, card);
    if (ans.kind === "allowAlways") {
      this.addAlwaysAllow(a.cwd, rules);
      return { decision: "accept", label: t("decAlways") };
    }
    if (ans.kind === "allow") return { decision: "accept", label: t("decAllow") };
    return { decision: "decline", label: t("decDeny") };
  }

  private async approveFile(a: Active, prot: RunProtection, env: PathEnv, r: FileApprovalRequest): Promise<{ decision: "accept" | "decline"; label: string }> {
    const changes = r.changes;
    // every path as Codex named it and as it resolves (a symlink or a relative path must not slip past the checks)
    const named: string[] = [];
    const realByChange = new Map<FileChange, string[]>();
    for (const c of changes ?? []) {
      const reals: string[] = [];
      for (const p of [c.path, c.movePath].filter((x): x is string => !!x)) {
        const abs = isAbsolute(p) ? p : resolve(a.cwd, p);
        named.push(abs);
        reals.push(await realOrParent(abs));
      }
      realByChange.set(c, reals);
    }
    // a request may also ask for write access to a folder: it is checked like the files
    const grantReal = r.grantRoot ? await realOrParent(isAbsolute(r.grantRoot) ? r.grantRoot : resolve(a.cwd, r.grantRoot)) : null;
    if (r.grantRoot && grantReal) named.push(r.grantRoot, grantReal);
    const real = [...new Set([...realByChange.values()].flat())];
    const paths = [...named, ...real];
    const hit = prot.guard.matchPaths(paths);
    if (hit) return { decision: "decline", label: t("decGuardDeclined", { reason: reasonText(hit.entry.reason) }) };
    // blocked patterns are globs in the profile, not guard entries: check them here
    const vaultRoot = this.vaultRoot();
    const blockCfg = this.blockConfig();
    for (const p of paths) {
      const rel = relativeTo(p, prot.vaultReal, env) ?? (vaultRoot ? relativeTo(p, vaultRoot, env) : null);
      const why = rel !== null && rel !== "" ? blockedByPath(rel, blockCfg, env) : null;
      if (why) return { decision: "decline", label: t("decGuardDeclined", { reason: why }) };
      // patterns without a folder part also apply inside a working folder outside the vault (as in the profile)
      const inCwd = rel === null ? relativeTo(p, prot.cwdReal, env) : null;
      if (inCwd) {
        const pat = blockCfg.patterns.find((x) => (patternToGlobs(x)[0] ?? "").startsWith("**/") && matchesPattern(inCwd, x, env));
        if (pat) return { decision: "decline", label: t("decGuardDeclined", { reason: t("rBlockedPattern", { pattern: pat.trim() }) }) };
      }
    }
    if (changes && real.length > 0 && editsAllowed(this.alwaysAllowFor(a.cwd), real, env)) return { decision: "accept", label: t("decAlwaysSaved") };
    const outside = [...real, ...(grantReal ? [grantReal] : [])].some((p) => !isUnder(normalizePath(p, env), normalizePath(a.cwd, env), env));
    const warnings: string[] = [];
    if (!changes) warnings.push(t("cardFileNoDiff"));
    if (outside) warnings.push(t("warnOutside"));
    const vaultReal = normalizePath(prot.vaultReal, env);
    for (const c of changes ?? []) {
      if (c.kind !== "delete" && (realByChange.get(c) ?? []).some((rp) => isUnder(normalizePath(rp, env), vaultReal, env))) {
        const added = c.kind === "add" ? c.diff : c.diff.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n");
        if (added && sanitizeResponse(added, this.sanitizeOptions()).text !== added.replace(/\r\n?/g, "\n")) {
          warnings.push(t("warnVaultMarkup"));
          break;
        }
      }
    }
    const body = changes ? truncateTail(changes.map((c) => `${c.kind === "add" ? "+++" : c.kind === "delete" ? "---" : "***"} ${c.path}${c.movePath ? ` → ${c.movePath}` : ""}\n${c.diff}`).join("\n"), 4000).text : null;
    const rules = changes ? editRules(real, env) : [];
    const card: Card = {
      kind: "approval",
      title: t("cardFileTitle"),
      rows: [[t("rowFiles"), [...(changes ?? []).map((c) => c.path), ...(r.grantRoot ? [r.grantRoot] : [])].join("\n") || "?"]],
      body,
      reason: r.reason,
      warning: warnings.length > 0 ? warnings.join(" ") : null,
      note: null,
      sub: false,
      alwaysRules: changes && rules.length > 0 ? rules : null,
      alwaysNote: null,
      defaultToNo: !changes,
    };
    const ans = await this.present(a, card);
    if (ans.kind === "allowAlways") {
      this.addAlwaysAllow(a.cwd, rules);
      return { decision: "accept", label: t("decAlways") };
    }
    if (ans.kind === "allow") return { decision: "accept", label: t("decAllow") };
    return { decision: "decline", label: t("decDeny") };
  }

  /** In the note's panel; also a dialog when the note is not on screen. The first answer wins. */
  present(a: Active, card: Card): Promise<CardAnswer> {
    a.panel.setPhase(card.kind === "approval" ? t("phaseApproval") : t("phaseAnswer"));
    const p = a.panel.ask(card, a.abortCtl.signal, Math.max(0, this.settings().approvalTimeoutSec) * 1000);
    let modal: { close: () => void } | null = null;
    if (!a.abortCtl.signal.aborted && !this.panels.hasVisibleView(a.file.path)) {
      new Notice(card.kind === "approval" ? t("waitingApproval", { note: a.file.basename }) : t("waitingAnswer", { note: a.file.basename }));
      const pending = a.panel.pending.find((e) => e.card === card);
      if (pending) modal = cardModal(this.app, card, (ans: CardAnswer) => a.panel.answer(pending.id, ans), a.file.basename);
    }
    return p.finally(() => {
      modal?.close();
      a.panel.setPhase(t("phaseRunning"));
    });
  }

  // -------------------------------------------------------------------------
  // Writing

  begin(file: TFile, cwd: string): Active {
    const panel = new RunPanel(() => void this.abort(file.path));
    const active: Active = { file, cwd, panel, session: null, abortCtl: new AbortController(), aborted: false, shellChild: null, steers: [] };
    this.active.set(file.path, active);
    this.panels.set(file.path, panel);
    this.setRunStatus(t("statusRunning", { note: file.basename }));
    return active;
  }

  end(a: Active): void {
    a.panel.closeAll();
    if (this.active.get(a.file.path) === a) {
      this.active.delete(a.file.path);
      this.panels.delete(a.file.path);
    }
    this.setRunStatus(this.active.size > 0 ? t("statusRunningN", { n: this.active.size }) : this.idleStatus);
  }

  async writeRunning(file: TFile, content: string, turn: number, startedAt: string): Promise<boolean> {
    const ok = await updateNote(this.app, file, (ls) => {
      const cur = findExecutableInput(ls);
      if (!cur || inputText(ls, cur) !== content) return null;
      return insertRunningBlock(ls, cur, buildOutputBlock({ turn, state: "running", startedAt, body: t("runningBody") }));
    });
    if (!ok) new Notice(t("inputChanged"));
    else this.panels.refresh();
    return ok;
  }

  /** ! lines only, run by the plugin (the "through Codex" setting is off). */
  private async runShellOnlyLocal(file: TFile, content: string, turn: number, startedAt: string, commands: string[], warnings: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    const s = this.settings();
    const a = this.begin(file, cwd);
    try {
      if (!(await this.writeRunning(file, content, turn, startedAt))) return;
      const results: ShellResult[] = [];
      for (const command of commands) {
        if (a.aborted) break;
        a.panel.setPhase(t("phaseShell", { cmd: clipText(command, 60) }));
        const r = await runShellLine(command, { shell: s.shell, cwd, env, timeoutMs: s.shellTimeoutSec * 1000, maxChars: s.shellMaxChars, onSpawn: (c) => (a.shellChild = { child: c }) }, a.abortCtl.signal);
        results.push({ ...r, executed: true });
        a.panel.upsertTool({ id: `shell-${results.length}`, name: "!", summary: command, sub: false, decision: null, result: { isError: r.exitCode !== 0, text: r.output } });
      }
      const state = a.aborted ? "aborted" : "done";
      const body: string[] = [];
      if (warnings.length > 0) body.push(sanitizeText(warnings.map((w) => `- ${w}`).join("\n")), "");
      body.push(...formatShellBody(results));
      if (a.aborted && results.length < commands.length) body.push("", sanitizeText(t("shellRemaining", { n: commands.length - results.length })));
      const footer = [`${state === "done" ? t("stateDone") : t("stateStopped")} ${shownStamp("time")}`, t("shellOnly")].join(" · ");
      const block = buildOutputBlock({ turn, state, startedAt, body: body.join("\n"), footer });
      await updateNote(this.app, file, (ls) => ensureTrailingInput(replaceRunningBlock(ls, turn, block) ?? [...ls, "", ...block]));
      this.moveCursorToInput(file);
    } finally {
      this.end(a);
    }
  }

  /** :cwd (spec 5.1) */
  private async changeCwd(file: TFile, turn: number, startedAt: string, arg: string, current: string): Promise<void> {
    const expanded = arg.replace(/^~(?=$|[\\/])/, homedir());
    const target = isAbsolute(expanded) ? expanded : resolve(current, expanded);
    const info = await inspectCwd(target);
    if (!info.exists) {
      await this.writeImmediate(file, turn, startedAt, t("folderMissing", { path: target }));
      return;
    }
    if (!(await this.ensureTrusted(info))) return;
    await this.writeCommandResult(file, turn, startedAt, t("cwdChanged", { path: inlineLiteral(info.real) }), ":cwd", (ls) => setFrontmatterKey(setFrontmatterKey(ls, FM_KIND, "session"), FM_CWD, info.real));
  }

  /** Errors found before Codex runs: an error block, retryable. */
  async writeImmediate(file: TFile, turn: number, startedAt: string, message: string): Promise<void> {
    const block = buildOutputBlock({ turn, state: "error", startedAt, body: sanitizeText(message), footer: t("errorFooter", { time: shownStamp("time") }) });
    await updateNote(this.app, file, (ls) => {
      const cur = findExecutableInput(ls);
      return cur ? insertRunningBlock(ls, cur, block) : null;
    });
    new Notice(message.split("\n")[0]);
  }

  /** A done block written by the plugin (:undo, :fork, :summary, "/" information). No tid. */
  async writeCommandResult(file: TFile, turn: number, startedAt: string, body: string, footerTail: string, prepare?: (ls: string[]) => string[]): Promise<void> {
    const block = buildOutputBlock({ turn, state: "done", startedAt, body, footer: `${t("stateDone")} ${shownStamp("time")} · ${footerTail}` });
    await updateNote(this.app, file, (ls) => {
      const base = prepare ? prepare(ls) : ls;
      const cur = findExecutableInput(base);
      return cur ? ensureTrailingInput(insertRunningBlock(base, cur, block)) : prepare ? base : null;
    });
    this.moveCursorToInput(file);
  }

  guidance(o: Outcome, env: NodeJS.ProcessEnv = {}): string {
    const msg = redactEnv(o.errorMessage ?? "", { ...process.env, ...env });
    switch (o.errorKind) {
      case "auth":
        return t("guideAuth");
      case "thread-missing":
        return t("guideSessionMissing");
      case "limit":
        return t("guideLimit", { msg });
      case "context":
        return t("guideContext");
      case "spawn":
        return t("guideSpawn", { msg });
      case "interrupted":
        return o.state === "aborted" ? t("guideStopped") : t("guideStoppedEarly");
      case "version":
      case "profile":
        return msg;
      default:
        return t("guideFailed", { msg: msg || t("unknownError") });
    }
  }

  async finalize(a: Active, turn: number, startedAt: string, o: Outcome | null, extras: { notes: string[]; shell: ShellResult[]; tokens: number | null; footerTail?: string | null }, crash?: string): Promise<void> {
    const s = this.settings();
    const outcome = o ?? { ...emptyOutcome("error"), errorKind: "other" as const, errorMessage: crash ?? t("unknownError") };
    const sanitized = sanitizeResponse(outcome.text, this.sanitizeOptions()).text;
    const parts: string[] = [];
    if (extras.notes.length > 0) parts.push(sanitizeText(extras.notes.map((w) => `- ${t("notePrefix", { text: w })}`).join("\n")));
    if (a.steers.length > 0) parts.push(sanitizeText(a.steers.map((w) => `- ${t("steerNote", { text: w.replace(/\s*\n\s*/g, " ") })}`).join("\n")));
    if (extras.shell.length > 0 && !sanitized.trim() && outcome.state !== "error") parts.push(formatShellBody(extras.shell).join("\n"));
    if (sanitized.trim()) parts.push(sanitized);
    if (outcome.state !== "done") parts.push(sanitizeText(this.guidance(outcome, this.lastEnv)));
    const footer: string[] = [`${outcome.state === "done" ? t("stateDone") : outcome.state === "aborted" ? t("stateStopped") : t("stateError")} ${shownStamp("time")}`];
    if (extras.footerTail) footer.push(extras.footerTail);
    if (outcome.usage) footer.push(t("tokensFooter", { input: outcome.usage.input.toLocaleString(), cached: outcome.usage.cached.toLocaleString(), output: outcome.usage.output.toLocaleString() }));
    if (extras.tokens !== null) footer.push(t("sent", { tokens: extras.tokens.toLocaleString() }));
    if (outcome.state === "error") footer.push(t("retryable"));
    const shellInBody = extras.shell.length > 0 && !sanitized.trim() && outcome.state !== "error";
    const tools = [
      ...(shellInBody ? [] : extras.shell.map((r) => ({ name: "!", summary: r.command, sub: false, decision: null, result: { isError: r.exitCode !== 0, text: r.output } }))),
      ...outcome.tools,
    ];
    const toolLines = formatToolLines(tools, s.toolRecordLimit);
    const makeBlock = (extra: string[]) =>
      buildOutputBlock({ turn, state: outcome.state, startedAt, tid: outcome.tid, body: [...parts, ...extra].join("\n\n"), toolLines, toolCount: tools.length, toolsOpen: s.toolsOpen, footer: footer.join(" · ") });
    const block = makeBlock([]);
    await updateNote(this.app, a.file, (ls) => {
      let next = replaceRunningBlock(ls, turn, block);
      if (!next) {
        const inputs = indexDoc(ls).inputs.filter((b) => b.closed);
        const last = inputs[inputs.length - 1];
        const moved = makeBlock([sanitizeText(t("markerRewritten"))]);
        const rest = last ? ls.slice(last.endLine + 1) : [];
        next = last ? [...ls.slice(0, last.endLine + 1), "", ...moved, ...(rest.length > 0 && /^ {0,3}>/.test(rest[0]) ? [""] : []), ...rest] : [...ls, "", ...moved];
      }
      return outcome.state === "error" ? next : ensureTrailingInput(next);
    });
    if (outcome.state !== "error") this.moveCursorToInput(a.file);
    if (outcome.state === "done") new Notice(t("turnDone", { note: a.file.basename, turn }), 3000);
    await this.updateIdleStatus(a.file, outcome.usage?.contextPct ?? null);
  }

  private async updateIdleStatus(file: TFile, contextPct: number | null): Promise<void> {
    const status: string[] = [];
    if (typeof contextPct === "number") status.push(contextPct >= 80 ? t("contextHighStatus", { pct: contextPct }) : t("contextStatus", { pct: contextPct }));
    const size = new TextEncoder().encode((await readLines(this.app, file)).join("\n")).length;
    if (size > NOTE_SIZE_WARN_BYTES) status.push(t("noteLargeStatus", { kb: Math.round(size / 1024) }));
    const rl = this.rateText();
    if (rl) status.push(rl);
    this.idleStatus = status.join(" · ");
  }

  rateText(): string | null {
    const r = this.rate;
    if (!r || (!r.primary && !r.secondary)) return null;
    const fmt = (w: RateWindow) => `${w.windowMins ? (w.windowMins % 1440 === 0 ? `${w.windowMins / 1440}d` : w.windowMins % 60 === 0 ? `${w.windowMins / 60}h` : `${w.windowMins}m`) : ""} ${Math.round(w.usedPercent)}%`.trim();
    return t("rateStatus", { list: [r.primary, r.secondary].filter((x): x is RateWindow => !!x).map(fmt).join(" · ") });
  }

  // -------------------------------------------------------------------------
  // "/" commands that are not a turn on this note's thread (spec 5.2, core/commands.ts)

  private async runSlash(
    file: TFile,
    lines: string[],
    turn: number,
    startedAt: string,
    name: SlashName,
    arg: string,
    c: { threadId: string | null; fm: Record<string, string>; cwd: string; cwdRaw: string | null; vaultRoot: string; dash?: { flags: string[]; prompt: string; info: boolean; argv: string[] } },
  ): Promise<void> {
    const spec = SLASH[name];
    // an input that began with "--" is shown as it was typed
    const label = c.dash ? clipText(arg.split("\n")[0], 48) : `/${name}${arg ? " " + clipText(arg.split("\n")[0], 40) : ""}`;
    const fail = (msg: string) => this.writeImmediate(file, turn, startedAt, msg);
    const done = (body: string, prepare?: (ls: string[]) => string[]) => this.writeCommandResult(file, turn, startedAt, body, label, prepare);
    // the screen's own commands go to this note's interactive screen (spec 13.4); the IDE's have nowhere to go
    if (spec.kind === "screen" && spec.ideOnly) return done(sanitizeText(t("screenOnly", { name })));
    if (spec.kind === "screen") return this.openFromInput(file, turn, startedAt, { flags: [], prompt: "", typeWhenReady: `/${name}${arg.trim() ? " " + arg.trim() : ""}` });
    switch (name) {
      case "exit":
      case "raw": {
        // nothing is recorded: the input block is emptied, then the note is closed or its view switched
        await updateNote(this.app, file, (ls) => {
          const b = findExecutableInput(ls);
          return b ? [...ls.slice(0, b.startLine), ...emptyInputBlock(), ...ls.slice(b.endLine + 1)] : null;
        });
        this.authored.set(file.path, "");
        if (name === "exit") this.closeNote?.(file);
        else this.toggleRaw?.(file, /^on$/i.test(arg.trim()) ? "on" : /^off$/i.test(arg.trim()) ? "off" : undefined);
        return;
      }
      case "diff": {
        const last = finalOutputs(lines).filter((o) => o.marker?.tid).pop();
        const diff = c.threadId && last?.marker?.tid ? await this.loadDiff(c.threadId, last.marker.tid) : null;
        return done(diff ? fencedText(truncateTail(diff, 30000).text).join("\n").replace(/^(`+)text/, "$1diff") : sanitizeText(t("diffNone")));
      }
      case "copy": {
        try {
          if (!(await this.copyLastReply(file))) return fail(t("listEmpty"));
        } catch (e) {
          return fail(t("guideFailed", { msg: e instanceof Error ? e.message : String(e) }));
        }
        return done(sanitizeText(t("copied")));
      }
      case "export": {
        if (!this.createNote) return;
        const outputs = finalOutputs(lines);
        if (outputs.length === 0) return fail(t("listEmpty"));
        const inputs = indexDoc(lines).inputs.filter((b) => b.closed);
        const parts: string[] = [];
        for (const o of outputs) {
          const input = [...inputs].reverse().find((b) => b.endLine < o.headerLine);
          parts.push(`## Turn ${o.marker!.turn}`, "");
          if (input) parts.push(...fencedText(inputText(lines, input)), "");
          parts.push(replyLines(lines, o).join("\n").trim(), "");
        }
        const created = await this.createNote(arg.replace(/\.md$/i, "").trim() || `${file.basename} export ${shownStamp("name")}`, parts.join("\n"));
        return done(t("exported", { link: `[[${this.app.metadataCache.fileToLinktext(created, file.path)}]]` }));
      }
      case "recap":
        return this.runSummary(file, lines, turn, startedAt, c.cwd, c.vaultRoot, true);
      case "new":
      case "clear": {
        if (!this.createSessionNote) return;
        const created = await this.createSessionNote(arg.trim() || null);
        return done(t("newStarted", { link: `[[${this.app.metadataCache.fileToLinktext(created, file.path)}]]` }));
      }
      case "fork": {
        const n = arg.trim() === "" ? null : Number(arg.trim());
        if (n !== null && (!Number.isInteger(n) || n < 1)) return fail(t("slashNeedsArg", { name, hint: spec.hint ?? "" }));
        return this.runFork(file, lines, turn, startedAt, n, c.threadId, c.cwdRaw, c.cwd, c.vaultRoot);
      }
      case "cd":
        if (arg.trim()) return this.changeCwd(file, turn, startedAt, arg.trim(), c.cwd);
        return done(inlineLiteral(c.cwd));
      case "pwd":
        return done(inlineLiteral(c.cwd));
      case "app":
        if (process.platform !== "darwin" && process.platform !== "win32") return fail(t("notOnThisOs"));
        return this.runCodexCli(file, turn, startedAt, ["app", c.cwd], label, c);
      case "codex": {
        if (c.dash) {
          // "--help", "--version": Codex's own text, in the note
          if (c.dash.info) return this.runCodexCli(file, turn, startedAt, c.dash.argv, label, c);
          // "--flag … prompt": `codex [flags] [prompt]`, which is the interactive screen (spec 5.7, 13.4)
          return this.openFromInput(file, turn, startedAt, { flags: c.dash.flags, prompt: c.dash.prompt });
        }
        const argv = splitArgs(arg.replace(/\n/g, " "));
        if (argv === null) return fail(t("cliBadQuote"));
        // the full-screen commands open the interactive screen (spec 13.4)
        const linked = linkedCliArgs(argv);
        if (linked) return this.openFromInput(file, turn, startedAt, linked);
        if (planCli(argv).needsTerminal) return this.openFromInput(file, turn, startedAt, { plain: argv });
        return this.runCodexCli(file, turn, startedAt, argv, label, c);
      }
      case "side":
        return this.runSide(file, lines, turn, startedAt, arg, label, c);
      case "mcp":
        if (/^login\s+\S+/.test(arg)) return this.runCodexCli(file, turn, startedAt, ["mcp", "login", arg.replace(/^login\s+/, "").trim()], label, c);
        break;
      default:
        break;
    }
    return this.runInfoCommand(file, lines, turn, startedAt, name, arg, label, c);
  }

  /** "/" commands answered by the app-server without a model turn. */
  private async runInfoCommand(
    file: TFile,
    lines: string[],
    turn: number,
    startedAt: string,
    name: SlashName,
    arg: string,
    label: string,
    c: { threadId: string | null; fm: Record<string, string>; cwd: string; vaultRoot: string },
  ): Promise<void> {
    const { threadId, cwd } = c;
    const spec = SLASH[name];
    const needsThread = name === "goal" || name === "rename" || name === "archive" || name === "delete";
    if (needsThread && !threadId) return this.writeImmediate(file, turn, startedAt, t("needThread"));
    if (name === "rename" && !arg.trim()) return this.writeImmediate(file, turn, startedAt, t("slashNeedsArg", { name, hint: spec.hint ?? "" }));
    if (name === "delete" && !(await confirmModal(this.app, { title: t("confirmDeleteTitle"), paragraphs: [t("confirmDeleteBody")], ok: t("continue"), defaultCancel: true }))) return;
    if (name === "logout" && !(await confirmModal(this.app, { title: t("confirmLogoutTitle"), paragraphs: [t("confirmLogoutBody")], ok: t("continue"), defaultCancel: true }))) return;
    // /permissions only reads and writes this device's own record, unless it lists Codex's profiles
    const d = await this.detect();
    if (!d) return this.writeImmediate(file, turn, startedAt, t("codexMissing"));
    const a = this.begin(file, cwd);
    const session = new CodexSession(d.launch, cwd, this.childEnv(d.env), this.pluginVersion);
    a.session = session;
    let body = "";
    let error: string | null = null;
    let prepare: ((ls: string[]) => string[]) | undefined;
    const sep = useWidePunct() ? "：" : ": ";
    const json = (v: unknown) => fencedText(truncateTail(JSON.stringify(v, null, 2), 20000).text).join("\n").replace(/^(`+)text/, "$1json");
    const bullet = (items: string[]) => (items.length === 0 ? sanitizeText(t("listEmpty")) : items.map((x) => `- ${x}`).join("\n"));
    const onOff = (b: unknown) => (b ? "on" : "off");
    try {
      try {
        await session.open({ allowNoAccount: this.hasApiKey() });
      } catch (e) {
        // most of these work without a sign-in; the ones that need one report it themselves
        if (!(e instanceof SetupError && e.kind === "auth")) {
          error = this.guidance(this.setupOutcome(e, session));
          return;
        }
      }
      this.showAuth(session);
      const fm = this.readFrontmatter(file, lines);
      const noteModel = fm[FM_MODEL]?.trim() || this.settings().model.trim() || null;
      const wantsModels = name === "model" || name === "effort" || name === "reasoning" || name === "status" || name === "fast";
      const models = wantsModels ? await listModels(session) : [];
      const defaultModel = models.find((m) => m.isDefault)?.model ?? models[0]?.model ?? null;
      const effectiveModel = noteModel ?? defaultModel;
      const setFm = (key: string, value: string | null) => (ls: string[]) => (value === null ? deleteFrontmatterKey(ls, key) : setFrontmatterKey(setFrontmatterKey(ls, FM_KIND, "session"), key, value));
      const chain = (...fs: Array<((ls: string[]) => string[]) | undefined>) => (ls: string[]) => fs.reduce((acc, f) => (f ? f(acc) : acc), ls);
      /** Effort for a model, checked against what the model supports. */
      const checkEffort = (model: string | null, effort: string): string | null => {
        const allowed = models.find((x) => x.model === model)?.efforts ?? [];
        return allowed.length > 0 && !allowed.includes(effort) ? t("effortInvalid", { effort, model: model ?? "?", list: allowed.join(t("listSep")) }) : null;
      };
      /** A speed tier by ID or name; "off", "default" and "standard" mean none. */
      const findTier = (model: string | null, want: string): { id: string | null } | { error: string } => {
        if (/^(off|default|standard|none)$/i.test(want)) return { id: null };
        const tiers = models.find((x) => x.model === model)?.tiers ?? [];
        const hit = tiers.find((x) => x.id.toLowerCase() === want.toLowerCase() || x.name.toLowerCase() === want.toLowerCase());
        return hit ? { id: hit.id } : { error: t("badArg", { arg: want, list: [...tiers.map((x) => x.id), "off"].join(t("listSep")) }) };
      };
      /** Resume this note's thread (thread commands need it loaded). */
      const load = async (): Promise<boolean> => {
        const prot = await this.protection(file, c.vaultRoot, cwd, session.codexHome ?? (d.env.CODEX_HOME?.trim() || join(homedir(), ".codex")));
        if (!prot.result.ok) {
          error = this.profileError(prot);
          return false;
        }
        try {
          await session.loadThread({ threadId, cwd, config: await this.threadConfigFor(session, prot), base: this.profileBase(file), approvalPolicy: this.approvalFor(file), developerInstructions: DEVELOPER_INSTRUCTIONS });
          return true;
        } catch (e) {
          error = this.guidance(this.setupOutcome(e, session));
          return false;
        }
      };
      const req = <T = unknown>(method: string, params: unknown, ms = 30000) => session.request<T>(method, params, ms);
      switch (name) {
        case "model": {
          const { flags, rest } = splitSlashFlags(arg);
          if (!rest && Object.keys(flags).length === 0) {
            body = [`**${t("modelListTitle")}**`, "", ...models.map((m) => `- ${inlineLiteral(m.model)}${m.displayName && m.displayName !== m.model ? ` ${sanitizeText(m.displayName)}` : ""}${m.isDefault ? ` ${t("modelDefault")}` : ""}${m.model === noteModel ? " ←" : ""}`)].join("\n");
            break;
          }
          const unknown = Object.keys(flags).find((k) => !(spec.flags ?? []).includes(k));
          if (unknown) {
            error = t("badArg", { arg: `--${unknown}`, list: (spec.flags ?? []).map((f) => `--${f}`).join(t("listSep")) });
            break;
          }
          const hit = rest ? models.find((m) => m.model === rest || m.id === rest) : null;
          if (rest && models.length > 0 && !hit) {
            error = t("modelUnknown", { model: rest });
            break;
          }
          const chosen = rest ? hit?.model ?? rest : effectiveModel;
          const out: string[] = [];
          const steps: Array<(ls: string[]) => string[]> = [];
          if (rest) {
            out.push(t("modelSet", { model: chosen ?? rest }));
            steps.push(setFm(FM_MODEL, chosen ?? rest));
          }
          if (flags.reasoning !== undefined) {
            error = flags.reasoning ? checkEffort(chosen, flags.reasoning) : t("slashNeedsArg", { name, hint: "--reasoning=<level>" });
            if (error) break;
            out.push(t("effortSet", { effort: flags.reasoning }));
            steps.push(setFm(FM_EFFORT, flags.reasoning));
          }
          if (flags.speed !== undefined) {
            const tier = findTier(chosen, flags.speed);
            if ("error" in tier) {
              error = tier.error;
              break;
            }
            out.push(t("settingSet", { name: "--speed", value: tier.id ?? "off" }));
            steps.push(setFm(FM_TIER, tier.id));
          }
          body = sanitizeText(out.join("\n"));
          prepare = chain(...steps);
          break;
        }
        case "effort":
        case "reasoning": {
          if (!arg) {
            body = sanitizeText(t("effortList", { model: effectiveModel ?? "?", list: (models.find((x) => x.model === effectiveModel)?.efforts ?? []).join(t("listSep")) || "-" }));
            break;
          }
          error = checkEffort(effectiveModel, arg);
          if (error) break;
          body = sanitizeText(t("effortSet", { effort: arg }));
          prepare = setFm(FM_EFFORT, arg);
          break;
        }
        case "fast": {
          const cur = fm[FM_TIER]?.trim() || null;
          const want = arg.toLowerCase();
          if (want && want !== "on" && want !== "off") {
            error = t("badArg", { arg, list: ["on", "off"].join(t("listSep")) });
            break;
          }
          const turnOn = want ? want === "on" : !cur;
          const tiers = models.find((x) => x.model === effectiveModel)?.tiers ?? [];
          const fastTier = tiers.find((x) => /fast/i.test(x.name) || /fast|priority/i.test(x.id)) ?? null;
          if (turnOn && !fastTier) {
            error = t("badArg", { arg: "on", list: "off" });
            break;
          }
          body = sanitizeText(t("settingSet", { name: "/fast", value: turnOn ? "on" : "off" }));
          prepare = setFm(FM_TIER, turnOn ? fastTier!.id : null);
          break;
        }
        case "permissions": {
          const { flags, rest } = splitSlashFlags(arg);
          const perms = this.notePermsAll();
          const own = { ...(perms[file.path] ?? {}) };
          const SCOPES: Record<string, "all" | "workspace" | null> = { "read-only": "all", ":read-only": "all", all: "all", workspace: "workspace", ":workspace": "workspace", default: null };
          if (rest && !(rest in SCOPES)) {
            error = t("badArg", { arg: rest, list: ["read-only", "workspace", "default"].join(t("listSep")) });
            break;
          }
          const unknown = Object.keys(flags).find((k) => !(spec.flags ?? []).includes(k));
          if (unknown) {
            error = t("badArg", { arg: `--${unknown}`, list: (spec.flags ?? []).map((f) => `--${f}`).join(t("listSep")) });
            break;
          }
          if (flags["approval-policy"] !== undefined && !["on-request", "never"].includes(flags["approval-policy"])) {
            error = t("badArg", { arg: flags["approval-policy"], list: ["on-request", "never"].join(t("listSep")) });
            break;
          }
          // approvals stay with the person at the keyboard: an automatic reviewer would bypass the cards and the path check
          if (flags.reviewer !== undefined && flags.reviewer !== "user") {
            error = t("badArg", { arg: flags.reviewer, list: "user" });
            break;
          }
          if (rest) {
            const scope = SCOPES[rest];
            if (scope === null) delete own.scope;
            else own.scope = scope;
          }
          if (flags["approval-policy"]) own.approval = flags["approval-policy"] as "on-request" | "never";
          if (rest || flags["approval-policy"]) {
            if (Object.keys(own).length === 0) delete perms[file.path];
            else perms[file.path] = own;
            this.app.saveLocalStorage(NOTE_PERM_KEY, perms);
          }
          const profiles = await req<PermissionProfileListResult | null>("permissionProfile/list", { cwd }, 15000).catch(() => null);
          body = [
            `- ${t("setScope")}${sep}${inlineLiteral(this.profileBase(file) === ":workspace" ? "workspace" : "read-only")}`,
            `- approval-policy${sep}${inlineLiteral(this.approvalFor(file))}`,
            `- reviewer${sep}${inlineLiteral("user")}`,
            ...(Array.isArray(profiles?.data) ? [`- Codex${sep}${profiles.data.map((p) => inlineLiteral(String(p.id))).join(" ")}`] : []),
          ].join("\n");
          break;
        }
        case "status": {
          const acct = session.account;
          const auth = acct.type === "chatgpt" ? t("authChatgpt", { plan: acct.planType ?? "?" }) : acct.type === "apiKey" ? t("authApiKey") : acct.type === "none" ? t("authNone") : t("authCustom");
          const rl = await req<RateLimitsResult | null>("account/rateLimits/read", {}, 15000).catch(() => null);
          if (rl?.rateLimits) {
            const w = (x: WireRateWindow | null | undefined): RateWindow | null => (x && typeof x.usedPercent === "number" ? { usedPercent: x.usedPercent, windowMins: x.windowDurationMins ?? null, resetsAt: x.resetsAt ?? null } : null);
            this.rate = { primary: w(rl.rateLimits.primary), secondary: w(rl.rateLimits.secondary) };
          }
          const usage = threadId ? this.loadUsage(threadId) : null;
          const effort = fm[FM_EFFORT]?.trim() || this.settings().effort.trim() || "-";
          body = [
            `- ${auth}`,
            `- ${t("setModel")}${sep}${inlineLiteral(effectiveModel ?? "-")}`,
            `- ${t("setEffort")}${sep}${inlineLiteral(effort)}`,
            ...(fm[FM_TIER]?.trim() ? [`- /fast${sep}${inlineLiteral(fm[FM_TIER].trim())}`] : []),
            `- ${t("setScope")}${sep}${inlineLiteral(this.profileBase(file) === ":workspace" ? "workspace" : "read-only")}`,
            `- ${inlineLiteral(cwd)}`,
            ...(threadId ? [`- ${inlineLiteral(threadId)}`] : []),
            ...(typeof usage?.pct === "number" ? [`- ${t("contextStatus", { pct: usage.pct })}`] : []),
            ...(this.rateText() ? [`- ${this.rateText()}`] : []),
            `- Codex CLI ${inlineLiteral(session.version ?? "?")}`,
          ].join("\n");
          break;
        }
        case "usage": {
          const r = await req<Record<string, unknown> | null>("account/usage/read", {}, 30000);
          const part = arg.toLowerCase();
          if (part && !["daily", "weekly", "cumulative"].includes(part)) {
            error = t("badArg", { arg, list: ["daily", "weekly", "cumulative"].join(t("listSep")) });
            break;
          }
          body = json(part && r && typeof r === "object" && part in r ? r[part] : r);
          break;
        }
        case "debug-config": {
          // names and sources only: values can hold tokens (MCP headers, provider keys)
          const r = await req<ConfigReadResult | null>("config/read", { cwd, includeLayers: true }, 30000);
          const reqs = await req<ConfigRequirementsResult | null>("configRequirements/read", {}, 15000).catch(() => null);
          const layers = Array.isArray(r?.layers) ? r.layers : [];
          const config = r?.config ?? {};
          const requirements = reqs?.requirements;
          body = [
            ...layers.map((l) => `- ${inlineLiteral(clipText(JSON.stringify(l.name ?? l.source ?? "?"), 200))}${sep}${Object.keys(l.config ?? {}).map((k) => inlineLiteral(k)).join(" ") || "-"}`),
            `- config${sep}${Object.keys(config).filter((k) => config[k] !== null).map((k) => inlineLiteral(k)).join(" ") || "-"}`,
            `- requirements${sep}${requirements ? Object.keys(requirements).filter((k) => requirements[k] !== null).map((k) => inlineLiteral(k)).join(" ") || "-" : "-"}`,
          ].join("\n");
          break;
        }
        case "warnings": {
          await new Promise((r) => window.setTimeout(r, 300)); // warnings arrive as notifications right after the handshake
          body = bullet(session.warnings.map((w) => sanitizeText(w.replace(/\n/g, " "))));
          break;
        }
        case "goal": {
          if (!(await load())) break;
          const a0 = arg.trim();
          const show = (g: GoalResult["goal"]) => (g ? `- ${sanitizeText(String(g.objective))}\n- ${inlineLiteral(String(g.status))}` : sanitizeText(t("listEmpty")));
          if (a0 === "" || a0 === "edit") body = show((await req<GoalResult>("thread/goal/get", { threadId })).goal);
          else if (a0 === "clear") {
            await req("thread/goal/clear", { threadId, origin: "user" });
            body = sanitizeText(t("settingSet", { name: "/goal", value: "-" }));
          } else if (a0 === "pause" || a0 === "resume") body = show((await req<GoalResult>("thread/goal/set", { threadId, status: a0 === "pause" ? "paused" : "active", origin: "user" })).goal);
          else body = show((await req<GoalResult>("thread/goal/set", { threadId, objective: a0, status: "active", origin: "user" })).goal);
          break;
        }
        case "rename": {
          if (!(await load())) break;
          await req("thread/name/set", { threadId, name: arg.trim() });
          body = sanitizeText(t("settingSet", { name: "/rename", value: arg.trim() }));
          break;
        }
        case "archive": {
          await req("thread/archive", { threadId });
          body = sanitizeText(t("threadArchived", { id: threadId! }));
          break;
        }
        case "delete": {
          await req("thread/delete", { threadId });
          body = sanitizeText(t("threadDeleted"));
          prepare = (ls) => deleteFrontmatterKey(ls, FM_THREAD);
          break;
        }
        case "resume": {
          const id = arg.trim();
          if (!id) {
            const r = await req<ThreadListResult | null>("thread/list", { limit: 20, cwd }, 30000);
            const rows = Array.isArray(r?.data) ? r.data : [];
            body = bullet(rows.map((x) => `${inlineLiteral(String(x.id))} ${sanitizeText(clipText(String(x.name ?? x.preview ?? "").replace(/\s+/g, " "), 80))}${x.id === threadId ? " ←" : ""}`));
            break;
          }
          if (!(await session.threadExists(id))) {
            error = t("resumeUnknown");
            break;
          }
          if (!this.createForkNote) break;
          const created = await this.createForkNote(["---", `${FM_KIND}: session`, `${FM_THREAD}: ${yamlScalar(id)}`, ...(fm[FM_CWD] ? [`${FM_CWD}: ${yamlScalar(fm[FM_CWD])}`] : []), `${FM_CREATED}: ${stampNow("YYYY-MM-DD")}`, "---"], []);
          body = t("resumeMade", { link: `[[${this.app.metadataCache.fileToLinktext(created, file.path)}]]` });
          break;
        }
        case "logout": {
          await req("account/logout", undefined, 30000);
          this.setAuthStatus(t("authNone"));
          body = sanitizeText(t("loggedOut"));
          break;
        }
        case "skills": {
          const skills = await this.skillsFor(session, cwd);
          body = skills.length === 0 ? sanitizeText(t("skillsNone")) : skills.map((sk) => `- ${inlineLiteral("$" + sk.name)} ${sanitizeText(firstSentence(sk.description))}`).join("\n");
          break;
        }
        case "mcp": {
          const verbose = arg.trim() === "verbose";
          if (arg.trim() && !verbose) {
            error = t("badArg", { arg, list: ["verbose", "login <name>"].join(t("listSep")) });
            break;
          }
          const r = await req<McpStatusResult | null>("mcpServerStatus/list", { detail: "toolsAndAuthOnly" }).catch(() => req<McpStatusResult | null>("mcpServerStatus/list", {})).catch(() => null);
          const list = Array.isArray(r?.data) ? r.data : [];
          body =
            list.length === 0
              ? sanitizeText(t("mcpNone"))
              : list
                  .map((m) => {
                    const tools = Object.keys(m.tools ?? {});
                    const head = `- ${inlineLiteral(String(m.name))} ${inlineLiteral(String(m.runtimeStatus ?? m.authStatus ?? "?"))} ${sanitizeText(t("mcpTools", { n: tools.length }))}`;
                    return verbose && tools.length > 0 ? `${head}\n${tools.map((x) => `    - ${inlineLiteral(x)}`).join("\n")}` : head;
                  })
                  .join("\n");
          break;
        }
        case "plugins": {
          const r = await req<PluginInstalledResult | null>("plugin/installed", { cwds: [cwd] });
          const rows: string[] = [];
          for (const m of Array.isArray(r?.marketplaces) ? r.marketplaces : []) for (const p of Array.isArray(m?.plugins) ? m.plugins : []) rows.push(`${inlineLiteral(String(p.id ?? p.name))} ${inlineLiteral(onOff(p.enabled))}`);
          body = bullet(rows);
          break;
        }
        case "apps": {
          const r = await req<AppListResult | null>("app/list", { limit: 100 });
          body = bullet((Array.isArray(r?.data) ? r.data : []).map((x) => `${inlineLiteral("$" + String(x.id ?? x.name))} ${sanitizeText(String(x.name ?? ""))} ${inlineLiteral(onOff(x.isEnabled))}`));
          break;
        }
        case "hooks": {
          const r = await req<HooksListResult | null>("hooks/list", { cwds: [cwd] });
          const rows: string[] = [];
          for (const e of Array.isArray(r?.data) ? r.data : []) for (const h of Array.isArray(e?.hooks) ? e.hooks : []) rows.push(`${inlineLiteral(String(h.eventName ?? "?"))} ${inlineLiteral(clipText(String(h.command ?? h.sourcePath ?? h.handlerType ?? ""), 120))} ${inlineLiteral(onOff(h.enabled))}`);
          body = bullet(rows);
          break;
        }
        case "experimental": {
          const rows: string[] = [];
          let cursor: string | null = null;
          for (let page = 0; page < 10; page++) {
            const r: ExperimentalFeatureListResult | null = await req<ExperimentalFeatureListResult | null>("experimentalFeature/list", { cursor, limit: 100 });
            for (const f of Array.isArray(r?.data) ? r.data : []) if (f.stage === "beta" || f.stage === "experimental" || f.enabled !== f.defaultEnabled) rows.push(`${inlineLiteral(String(f.name))} ${inlineLiteral(onOff(f.enabled))}${f.displayName ? ` ${sanitizeText(String(f.displayName))}` : ""}`);
            cursor = r?.nextCursor ?? null;
            if (!cursor) break;
          }
          body = bullet(rows);
          break;
        }
        case "memories": {
          const r = await req<ConfigReadResult | null>("config/read", { cwd, includeLayers: false });
          body = json(r?.config?.memories ?? {});
          break;
        }
        case "import": {
          const r = await req<ExternalAgentConfigResult | null>("externalAgentConfig/detect", { includeHome: true, cwds: [cwd] });
          body = bullet((Array.isArray(r?.items) ? r.items : []).map((x) => `${inlineLiteral(String(x.itemType ?? "?"))} ${sanitizeText(String(x.description ?? ""))}`));
          break;
        }
        default:
          error = t("screenOnly", { name });
          break;
      }
    } catch (e) {
      error = this.guidance({ ...emptyOutcome("error"), errorKind: e instanceof Error && /authentication|401|sign in|logged in/i.test(e.message) ? "auth" : "other", errorMessage: e instanceof Error ? e.message : String(e) });
    } finally {
      await session.close(0).catch(() => void 0);
      this.end(a);
      if (error !== null) await this.writeImmediate(file, turn, startedAt, error);
    }
    if (error !== null) return;
    await this.writeCommandResult(file, turn, startedAt, body, label, prepare);
  }

  /**
   * /side (/btw): a question on a throw-away copy of the thread. The copy is ephemeral, read-only
   * and never asks for approval; nothing is added to this note's thread.
   */
  private async runSide(file: TFile, lines: string[], turn: number, startedAt: string, question: string, label: string, c: { threadId: string | null; fm: Record<string, string>; cwd: string; vaultRoot: string }): Promise<void> {
    if (!question.trim()) return this.writeImmediate(file, turn, startedAt, t("slashNeedsArg", { name: "side", hint: SLASH.side.hint ?? "" }));
    const d = await this.detect();
    if (!d) return this.writeImmediate(file, turn, startedAt, t("codexMissing"));
    const content = inputText(lines, findExecutableInput(lines)!);
    const a = this.begin(file, c.cwd);
    const session = new CodexSession(d.launch, c.cwd, this.childEnv(d.env), this.pluginVersion);
    a.session = session;
    let outcome: Outcome | null = null;
    let crash: string | undefined;
    let started = false;
    try {
      if (!(await this.writeRunning(file, content, turn, startedAt))) return;
      started = true;
      await session.open({ allowNoAccount: this.hasApiKey() });
      const prot = await this.protection(file, c.vaultRoot, c.cwd, session.codexHome ?? (d.env.CODEX_HOME?.trim() || join(homedir(), ".codex")), ":read-only");
      if (!prot.result.ok) throw new Error(this.profileError(prot));
      session.setHooks(this.hooks(a, prot));
      const load = { cwd: c.cwd, config: await this.threadConfigFor(session, prot), base: ":read-only", approvalPolicy: "never" as const, developerInstructions: DEVELOPER_INSTRUCTIONS, ephemeral: true };
      const last = finalOutputs(lines).filter((o) => o.marker?.tid).pop()?.marker?.tid ?? null;
      if (c.threadId && (await session.threadExists(c.threadId))) await session.fork(c.threadId, last, load, { adopt: true });
      else await session.loadThread({ ...load, threadId: null });
      a.panel.setPhase(t("phaseRunning"));
      const res = await session.turn(this.turnInput(question), { model: c.fm[FM_MODEL]?.trim() || this.settings().model.trim() || null, effort: c.fm[FM_EFFORT]?.trim() || this.settings().effort.trim() || null });
      outcome = session.outcome(res);
      // not a turn of this note's thread: no ID to fork from, revert to or undo
      outcome.tid = null;
      outcome.threadId = null;
    } catch (e) {
      if (e instanceof SetupError) outcome = this.setupOutcome(e, session);
      else crash = e instanceof Error ? e.message : String(e);
    } finally {
      await session.close(0).catch(() => void 0);
      a.session = null;
      if (started) await this.finalize(a, turn, startedAt, outcome, { notes: [t("sideNote")], shell: [], tokens: null, footerTail: label }, crash);
      this.end(a);
    }
  }

  /**
   * /codex <command> …: the user's own Codex CLI command line, started directly (no shell).
   * - Commands that open the full-screen interface are not started (there is no terminal).
   * - Commands that run an agent (exec, review) get this note's permission profile through "-c",
   *   unless the command line chooses a sandbox itself; then the user is asked first, because the
   *   blocked folders, tags and patterns would not apply (checked: with "--sandbox" the profile is ignored).
   */
  private async runCodexCli(file: TFile, turn: number, startedAt: string, argv: string[], label: string, c: { cwd: string; vaultRoot: string }): Promise<void> {
    const plan = planCli(argv);
    if (plan.needsTerminal) return this.writeImmediate(file, turn, startedAt, t("cliNeedsTerminal", { cmd: ["codex", ...argv].join(" ") }));
    if (plan.readsStdin) return this.writeImmediate(file, turn, startedAt, t("cliNeedsStdin"));
    const d = await this.detect();
    if (!d) return this.writeImmediate(file, turn, startedAt, t("codexMissing"));
    let args = argv;
    if (plan.runsAgent) {
      if (plan.ownSandbox) {
        const ok = await confirmModal(this.app, { title: t("cliUnprotectedTitle"), paragraphs: [t("cliUnprotectedBody"), ...(plan.unsandboxed ? [t("cliNoSandbox")] : [])], preformatted: ["codex", ...argv].join(" "), ok: t("continue"), defaultCancel: true });
        if (!ok) return;
      } else {
        const prot = await this.protection(file, c.vaultRoot, c.cwd, d.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
        if (!prot.result.ok) return this.writeImmediate(file, turn, startedAt, this.profileError(prot));
        args = ["-c", `default_permissions=${toToml(PROFILE_ID)}`, "-c", `permissions.${PROFILE_ID}=${toToml(prot.result.profile)}`, ...argv];
      }
    }
    const now = await readLines(this.app, file);
    const input = findExecutableInput(now);
    if (!input) return;
    const content = inputText(now, input);
    const a = this.begin(file, c.cwd);
    try {
      if (!(await this.writeRunning(file, content, turn, startedAt))) return;
      const shown = `codex ${argv.join(" ")}`;
      a.panel.setPhase(t("phaseShell", { cmd: clipText(shown, 60) }));
      const env = this.childEnv(d.env);
      const r = await runProgram(d.launch.command, [...d.launch.prefix, ...args], { cwd: c.cwd, env: { ...env, ...d.launch.env }, maxChars: this.settings().shellMaxChars, onSpawn: (child) => (a.shellChild = { child }), onData: (x) => a.panel.appendText(x) }, a.abortCtl.signal);
      const state = a.aborted ? "aborted" : "done";
      const result = { executed: true, command: shown, exitCode: r.exitCode, killed: r.killed, timedOut: false, output: redactEnv(stripAnsi(r.output), { ...process.env, ...env }), omitted: r.omitted };
      const footer = [`${state === "done" ? t("stateDone") : t("stateStopped")} ${shownStamp("time")}`, label].join(" · ");
      const block = buildOutputBlock({ turn, state, startedAt, body: formatShellBody([result]).join("\n"), footer });
      await updateNote(this.app, file, (ls) => ensureTrailingInput(replaceRunningBlock(ls, turn, block) ?? [...ls, "", ...block]));
      this.moveCursorToInput(file);
    } finally {
      this.end(a);
    }
  }

  private skillCache = new Map<string, { at: number; list: Array<{ name: string; description: string; path: string }> }>();

  async skillsFor(session: CodexSession, cwd: string): Promise<Array<{ name: string; description: string; path: string }>> {
    try {
      const r = await session.request<SkillsListResult | null>("skills/list", { cwds: [cwd] }, 30000);
      const list: Array<{ name: string; description: string; path: string }> = [];
      for (const e of Array.isArray(r?.data) ? r.data : []) for (const sk of Array.isArray(e?.skills) ? e.skills : []) if (sk?.enabled !== false && typeof sk?.name === "string") list.push({ name: sk.name, description: String(sk.shortDescription ?? sk.description ?? ""), path: String(sk.path ?? "") });
      this.skillCache.set(cwd, { at: Date.now(), list });
      return list;
    } catch {
      return this.skillCache.get(cwd)?.list ?? [];
    }
  }

  /** Completion candidates for "$" (cached for 10 minutes; asks Codex only in trusted folders). */
  async skillsForFile(file: TFile): Promise<Array<{ name: string; description: string }>> {
    const vaultRoot = this.vaultRoot();
    const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>;
    const cwd = (typeof fm[FM_CWD] === "string" && fm[FM_CWD].trim()) || this.settings().defaultCwd.trim() || vaultRoot;
    if (!cwd) return [];
    const info = await inspectCwd(cwd);
    const hit = this.skillCache.get(info.real);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
    if (!info.exists || !this.trusted().some((p) => samePath(p, info.real))) return hit?.list ?? [];
    const d = await this.detect();
    if (!d) return hit?.list ?? [];
    const session = new CodexSession(d.launch, info.real, this.childEnv(d.env), this.pluginVersion);
    try {
      await session.open().catch((e) => {
        if (!(e instanceof SetupError && e.kind === "auth")) throw e;
      });
      return await this.skillsFor(session, info.real);
    } catch {
      return hit?.list ?? [];
    } finally {
      await session.close(0).catch(() => void 0);
    }
  }

  // -------------------------------------------------------------------------
  // :undo (spec 7.4)

  private async runUndo(file: TFile, lines: string[], turn: number, startedAt: string, threadId: string | null): Promise<void> {
    // The previous turn is the last finished block that has a Codex turn. Blocks the plugin wrote
    // itself (/status, :cwd, an earlier :undo) have none and change no files, so they are skipped.
    const last = finalOutputs(lines).filter((o) => o.marker?.tid).pop();
    const manifest = threadId && last?.marker?.tid ? await this.undoStore.load(threadId, last.marker.tid) : null;
    if (!manifest || manifest.undone) {
      await this.writeImmediate(file, turn, startedAt, t("undoNoPoint"));
      return;
    }
    const plan = await planUndo(manifest);
    const reasonOf: Record<CannotReason, string> = { changed: t("undoWhyChanged"), tooLarge: t("undoWhyTooLarge"), patch: t("undoWhyPatch"), noRecord: t("undoWhyMissing") };
    const listing = [
      ...plan.items.map((i) => `${i.action === "delete" ? "−" : "↺"} ${i.path}`),
      ...(plan.cannot.length > 0 ? ["", t("undoCannot"), ...plan.cannot.map((c) => `✕ ${c.path} (${reasonOf[c.reason]})`)] : []),
    ].join("\n");
    if (plan.items.length === 0) {
      await this.writeImmediate(file, turn, startedAt, [t("undoNoPoint"), listing].join("\n\n"));
      return;
    }
    const ok = await confirmModal(this.app, {
      title: t("undoTitle"),
      paragraphs: [t("undoBody", { n: plan.items.length }), t("undoWarn")],
      preformatted: listing,
      ok: t("undoOk"),
      defaultCancel: true,
    });
    if (!ok) return;
    const env = defaultPathEnv(process.platform);
    const vaultRoot = this.vaultRoot();
    const vaultReal = vaultRoot ? (await realIfExists(vaultRoot))?.real ?? vaultRoot : null;
    const done: string[] = [];
    const failed: string[] = [];
    for (const item of plan.items) {
      try {
        if (item.action === "write") {
          await fsp.mkdir(resolve(item.path, ".."), { recursive: true });
          await fsp.writeFile(item.path, item.content!);
        } else {
          const rel = vaultReal ? relativeInside(item.path, vaultReal, env) : null;
          const tf = rel ? this.app.vault.getAbstractFileByPath(rel) : null;
          if (tf instanceof TFile) await this.app.fileManager.trashFile(tf);
          else await fsp.rm(item.path, { force: true });
        }
        done.push(item.path);
      } catch (e) {
        failed.push(`${item.path} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    await this.undoStore.markUndone(manifest);
    this.pendingUndo.add(file.path);
    const list = done.map((f) => `- ${inlineLiteral(f)}`).join("\n");
    const rest = [...plan.cannot.map((c) => `- ${inlineLiteral(c.path)} — ${reasonOf[c.reason]}`), ...failed.map((f) => `- ${inlineLiteral(f)}`)];
    await this.writeCommandResult(file, turn, startedAt, [sanitizeText(t("undoDone", { n: done.length })), list, rest.length > 0 ? `${sanitizeText(t("undoCannot"))}\n${rest.join("\n")}` : ""].filter(Boolean).join("\n\n"), ":undo");
  }

  // -------------------------------------------------------------------------
  // :fork (spec 6.5)

  /** A new session note on a fork of the thread through `through`, with the note up to `target` folded in. */
  private async forkThrough(file: TFile, lines: string[], target: OutputBlock, through: string | null, threadId: string, cwdRaw: string | null, cwd: string, vaultRoot: string, draft?: string): Promise<{ created: TFile } | { error: string }> {
    const d = await this.detect();
    if (!d) return { error: t("codexMissing") };
    const prot = await this.protection(null, vaultRoot, cwd, d.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), this.profileBase(file));
    if (!prot.result.ok) return { error: this.profileError(prot) };
    const session = new CodexSession(d.launch, cwd, this.childEnv(d.env), this.pluginVersion);
    let newId: string;
    try {
      await session.open({ allowNoAccount: this.hasApiKey() });
      const config = await this.threadConfigFor(session, prot);
      newId = await session.fork(threadId, through, { cwd, config, base: this.profileBase(file), approvalPolicy: "on-request", developerInstructions: DEVELOPER_INSTRUCTIONS });
    } catch (e) {
      return { error: this.guidance(this.setupOutcome(e, session)) };
    } finally {
      await session.close(0).catch(() => void 0);
    }
    const bodySlice = stripFrontmatterLines(lines.slice(0, target.endLine + 1));
    const inherited = [
      `> [!note]- ${sanitizeText(t("forkInheritedTitle", { note: file.basename, turn: target.marker!.turn }))}`,
      ...quoteLines(bodySlice.join("\n"), 1),
      "",
      `> [!info] ${t("forkCaveatTitle")}`,
      ...quoteLines(t("forkCaveatBody"), 1),
    ];
    const created = await this.createForkNote!(this.childFrontmatter(file, lines, cwdRaw, newId), inherited, draft);
    return { created };
  }

  /** Frontmatter of a note that continues from this one (a fork, or a fresh start when threadId is null). */
  private childFrontmatter(file: TFile, lines: readonly string[], cwdRaw: string | null, threadId: string | null): string[] {
    const fm = this.readFrontmatter(file, lines);
    return [
      "---",
      `${FM_KIND}: session`,
      ...(threadId ? [`${FM_THREAD}: ${yamlScalar(threadId)}`] : []),
      ...(cwdRaw ? [`${FM_CWD}: ${yamlScalar(cwdRaw)}`] : []),
      `${FM_PARENT}: ${yamlScalar(`[[${this.app.metadataCache.fileToLinktext(file, "")}]]`)}`,
      ...(fm[FM_MODEL] ? [`${FM_MODEL}: ${yamlScalar(fm[FM_MODEL])}`] : []),
      ...(fm[FM_EFFORT] ? [`${FM_EFFORT}: ${yamlScalar(fm[FM_EFFORT])}`] : []),
      `${FM_CREATED}: ${stampNow("YYYY-MM-DD")}`,
      "---",
    ];
  }

  /**
   * Esc Esc on an empty input block: the previous message, ready to edit, in a new note whose thread
   * is a fork from just before that message. This note and its thread are left as they are.
   * Returns a message to show when it cannot be done, otherwise null.
   */
  async editPrevious(file: TFile): Promise<string | null> {
    if (this.isBusy(file.path) || !this.createForkNote) return null;
    const lines = await readLines(this.app, file);
    const idx = indexDoc(lines);
    // the last input that became a Codex turn ("/status", ":cwd" and the like are not messages)
    const lastIn = [...idx.inputs].reverse().find((b) => b.closed && b.endLine <= idx.finalBoundary && !!outputBlockAfter(lines, b)?.marker?.tid);
    if (!lastIn) return t("editPrevNone");
    const draft = inputText(lines, lastIn);
    const fm = this.readFrontmatter(file, lines);
    const cwdRaw = fm[FM_CWD]?.trim() || null;
    const threadId = fm[FM_THREAD]?.trim() || null;
    // the fork point: the last Codex turn that finished before that message was sent
    const earlier = finalOutputs(lines).filter((o) => o.endLine < lastIn.startLine && o.marker?.tid);
    const target = earlier[earlier.length - 1];
    if (!threadId || !target) {
      // nothing of the thread precedes the message: a fresh session with the same settings
      await this.createForkNote(this.childFrontmatter(file, lines, cwdRaw, null), [], draft);
      return null;
    }
    const vaultRoot = this.vaultRoot();
    if (!vaultRoot) return t("noVault");
    const cwdInfo = await inspectCwd(cwdRaw || this.settings().defaultCwd.trim() || vaultRoot);
    if (!cwdInfo.exists) return t("cwdMissing", { cwd: cwdInfo.real });
    // the fork starts Codex in that folder, which reads its AGENTS.md, hooks and MCP settings
    if (!(await this.ensureTrusted(cwdInfo))) return null;
    this.starting.add(file.path);
    try {
      const r = await this.forkThrough(file, lines, target, target.marker!.tid, threadId, cwdRaw, cwdInfo.real, vaultRoot, draft);
      return "error" in r ? r.error : null;
    } finally {
      this.starting.delete(file.path);
    }
  }

  private async runFork(file: TFile, lines: string[], turn: number, startedAt: string, targetTurn: number | null, threadId: string | null, cwdRaw: string | null, cwd: string, vaultRoot: string): Promise<void> {
    const outputs = finalOutputs(lines);
    if (!threadId || outputs.length === 0) {
      await this.writeImmediate(file, turn, startedAt, t("forkNoSession"));
      return;
    }
    const withTid = outputs.filter((o) => o.marker?.tid);
    const target = targetTurn !== null ? outputs.find((o) => o.marker?.turn === targetTurn) : outputs[outputs.length - 1];
    if (!target?.marker) {
      await this.writeImmediate(file, turn, startedAt, targetTurn !== null ? t("forkTurnNotFound", { turn: targetTurn }) : t("forkNoSession"));
      return;
    }
    if (targetTurn !== null && !target.marker.tid) {
      const prev = [...withTid].reverse().find((o) => o.marker!.turn < target.marker!.turn);
      await this.writeImmediate(file, turn, startedAt, t("forkNoAid", { turn: target.marker.turn, prev: prev?.marker?.turn ?? "-" }));
      return;
    }
    if (!this.createForkNote) return;
    // Fork through the target's Codex turn. Without a number, that is the last finished turn that has
    // one, so a failed turn still in the thread (an error block not yet retried) is left behind.
    const through = targetTurn !== null ? target.marker.tid : withTid.length > 0 ? withTid[withTid.length - 1].marker!.tid : null;
    const r = await this.forkThrough(file, lines, target, through, threadId, cwdRaw, cwd, vaultRoot);
    if ("error" in r) {
      await this.writeImmediate(file, turn, startedAt, r.error);
      return;
    }
    const link = `[[${this.app.metadataCache.fileToLinktext(r.created, file.path)}]]`;
    await this.writeCommandResult(file, turn, startedAt, t("forkDone", { link }), `:fork ${target.marker.turn}`);
  }

  // -------------------------------------------------------------------------
  // :summary (spec 6.4): an ephemeral thread, read-only, no approvals, no web search, no MCP

  async runSummary(file: TFile, lines: string[], turn: number, startedAt: string, cwd: string, vaultRoot: string, writeBlock: boolean, owner: Active | null = null): Promise<void> {
    const d = await this.detect();
    if (!d) {
      if (writeBlock) await this.writeImmediate(file, turn, startedAt, t("codexMissing"));
      return;
    }
    const fm = this.readFrontmatter(file, lines);
    const prevSummary = fm[FM_SUMMARY] ?? "";
    const prevTurn = Number(fm[FM_SUMMARY_TURN] ?? "0") || 0;
    const latestTurn = finalOutputs(lines).reduce((mx, o) => Math.max(mx, o.marker!.turn), 0);
    if (latestTurn === 0) {
      if (writeBlock) await this.writeImmediate(file, turn, startedAt, t("summaryNoTurns"));
      return;
    }
    const transcript = clipTailText(stripFrontmatterLines(lines).join("\n"), 40000);
    const prompt = [
      "Summarize this Codex session concisely (3-6 sentences) so another note can reference its decisions, files changed, and current state.",
      "Do not use any tools. Write in the primary language used in the session.",
      prevSummary ? `Previous summary (up to Turn ${prevTurn}):\n${prevSummary}` : "",
      `Session record:\n<note path="${file.path}">\n${transcript.replace(/<(\/?)note\b/gi, "&lt;$1note")}\n</note>`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const prot = await this.protection(file, vaultRoot, cwd, d.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), ":read-only");
    if (!prot.result.ok) {
      if (writeBlock) await this.writeImmediate(file, turn, startedAt, this.profileError(prot));
      return;
    }
    // stopped while the profile was being prepared: no process is started at all
    if (owner?.aborted) return;
    const session = new CodexSession(d.launch, cwd, this.childEnv(d.env), this.pluginVersion);
    // so that stopping the run (Esc, unloading the plugin) reaches this session too
    if (owner) owner.session = session;
    let summary = "";
    try {
      await session.open({ allowNoAccount: this.hasApiKey() });
      if (owner?.aborted) throw new Error("stopped");
      session.setHooks({
        onText: () => void 0,
        onTool: () => void 0,
        onReconnect: () => void 0,
        onWarning: () => void 0,
        onUnhandled: () => void 0,
        approveCommand: async () => ({ decision: "decline", label: "" }),
        approveFile: async () => ({ decision: "decline", label: "" }),
        approvePermissions: async () => ({ grant: false, label: "" }),
        ask: async () => null,
      });
      const config = await this.threadConfigFor(session, prot, { forSummary: true });
      await session.loadThread({ threadId: null, cwd, config, base: ":read-only", approvalPolicy: "never", developerInstructions: null, ephemeral: true });
      const model = fm[FM_MODEL]?.trim() || this.settings().model.trim() || null;
      const turnRes = await session.turn([{ type: "text", text: prompt, text_elements: [] }], { model });
      const o = session.outcome(turnRes);
      summary = o.state === "done" ? o.text.trim() : "";
    } catch {
      summary = "";
    } finally {
      await session.close(0).catch(() => void 0);
      if (owner?.session === session) owner.session = null;
    }
    // stopped by the user: nothing is written, nothing is reported
    if (owner?.aborted) return;
    if (!summary) {
      if (writeBlock) await this.writeImmediate(file, turn, startedAt, t("summaryFailed"));
      return;
    }
    const setFm = (ls: string[]) => setFrontmatterKey(setFrontmatterKey(ls, FM_SUMMARY, summary.replace(/\s+/g, " ").trim()), FM_SUMMARY_TURN, String(latestTurn));
    if (!writeBlock) {
      await updateNote(this.app, file, (ls) => setFm(ls));
      return;
    }
    await this.writeCommandResult(file, turn, startedAt, sanitizeResponse(summary, this.sanitizeOptions()).text, t("summaryFooter", { turn: latestTurn }), setFm);
  }

  // -------------------------------------------------------------------------
  // Helpers

  lastEnv: NodeJS.ProcessEnv = {};

  hasApiKey(): boolean {
    return !!this.childEnvKey();
  }

  private childEnvKey(): string | null {
    const name = this.settings().apiKeySecret.trim();
    if (!name) return null;
    try {
      return this.app.secretStorage.getSecret(name) || null;
    } catch {
      return null;
    }
  }

  /** The child's environment. A key from Obsidian's secret storage goes in as CODEX_API_KEY (spec 7.6). */
  childEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = { ...base };
    const key = this.childEnvKey();
    if (key) env.CODEX_API_KEY = key;
    this.lastEnv = env;
    return env;
  }

  readFrontmatter(file: TFile, lines: readonly string[]): Record<string, string> {
    const fromText = parseFrontmatter(lines);
    if (Object.keys(fromText).length > 0) return fromText;
    const cached = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(cached)) if (typeof v === "string" || typeof v === "number") out[k] = String(v);
    return out;
  }

  blockedExecLangs(): Set<string> {
    if (this.settings().keepExecutableLangs) return new Set();
    const enabled = enabledPluginIds(this.app);
    const out = new Set<string>();
    for (const [id, langs] of Object.entries(EXEC_CODE_PLUGINS)) if (enabled.has(id)) for (const l of langs) out.add(l);
    return out;
  }

  sanitizeOptions() {
    return { allowMermaid: this.settings().allowMermaid, blockedLangs: this.blockedExecLangs() };
  }

  vaultRoot(): string | null {
    const ad = this.app.vault.adapter;
    return ad instanceof FileSystemAdapter ? ad.getBasePath() : null;
  }

  trusted(): string[] {
    const v: unknown = this.app.loadLocalStorage(TRUST_KEY);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  }
  trustedFolders(): string[] {
    return this.trusted();
  }
  untrust(path: string): void {
    this.app.saveLocalStorage(TRUST_KEY, this.trusted().filter((p) => p !== path));
  }

  async ensureTrusted(info: CwdInfo): Promise<boolean> {
    if (this.trusted().some((p) => samePath(p, info.real))) return true;
    const found = [info.hasAgents ? t("trustAgents") : null, info.hasCodex ? t("trustCodexDir") : null, info.hasMcp ? t("trustMcp") : null].filter(Boolean) as string[];
    const ok = await confirmModal(this.app, {
      title: t("trustTitle"),
      paragraphs: [t("trustFolder", { path: info.real }), t("trustP1"), found.length > 0 ? t("trustFound", { items: found.join(t("listSep")) }) : t("trustNone"), t("trustP2")],
      ok: t("trustOk"),
      defaultCancel: found.length > 0,
    });
    if (ok) this.app.saveLocalStorage(TRUST_KEY, [...this.trusted(), info.real]);
    return ok;
  }

  alwaysAllowAll(): Record<string, string[]> {
    const v: unknown = this.app.loadLocalStorage(ALWAYS_KEY);
    if (!v || typeof v !== "object") return {};
    const out: Record<string, string[]> = {};
    for (const [k, rs] of Object.entries(v as Record<string, unknown>)) if (Array.isArray(rs)) out[k] = rs.filter((x) => typeof x === "string");
    return out;
  }
  alwaysAllowFor(cwd: string): string[] {
    return Object.entries(this.alwaysAllowAll())
      .filter(([k]) => samePath(k, cwd))
      .flatMap(([, v]) => v);
  }
  addAlwaysAllow(cwd: string, rules: string[]): void {
    if (rules.length === 0) return;
    const all = this.alwaysAllowAll();
    const key = Object.keys(all).find((k) => samePath(k, cwd)) ?? cwd;
    all[key] = [...new Set([...(all[key] ?? []), ...rules])];
    this.app.saveLocalStorage(ALWAYS_KEY, all);
  }
  removeAlwaysAllow(cwd: string, rule: string): void {
    const all = this.alwaysAllowAll();
    if (!all[cwd]) return;
    all[cwd] = all[cwd].filter((r) => r !== rule);
    if (all[cwd].length === 0) delete all[cwd];
    this.app.saveLocalStorage(ALWAYS_KEY, all);
  }

  private saveUsage(threadId: string, pct: number | null, model: string | null): void {
    const v = { ...((this.app.loadLocalStorage(USAGE_KEY) as Record<string, unknown>) ?? {}) };
    delete v[threadId];
    v[threadId] = { pct, model, at: Date.now() };
    const keys = Object.keys(v);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete v[k];
    this.app.saveLocalStorage(USAGE_KEY, v);
  }
  private loadUsage(threadId: string): { pct: number | null; model: string | null } | null {
    const v = (this.app.loadLocalStorage(USAGE_KEY) as Record<string, { pct: number | null; model: string | null } | undefined> | null) ?? {};
    return v[threadId] ?? null;
  }

  private diffPath(threadId: string): string {
    return join(this.undoStoreRoot(), "diff", `${threadId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  }
  private undoStoreRoot(): string {
    return resolve(this.undoStore.root ?? "", "..");
  }
  private async saveDiff(threadId: string, turnId: string, diff: string): Promise<void> {
    const f = this.diffPath(threadId);
    await fsp.mkdir(resolve(f, ".."), { recursive: true }).catch(() => void 0);
    await fsp.writeFile(f, JSON.stringify({ turnId, diff: diff.slice(0, 2_000_000) }), "utf8").catch(() => void 0);
  }
  private async loadDiff(threadId: string, turnId: string): Promise<string | null> {
    try {
      const v = JSON.parse(await fsp.readFile(this.diffPath(threadId), "utf8")) as { turnId?: unknown; diff?: unknown } | null;
      return v?.turnId === turnId && typeof v.diff === "string" && v.diff.trim() ? v.diff : null;
    } catch {
      return null;
    }
  }

  moveCursorToInput(file: TFile): void {
    const cm = editorsFor(this.app, file)[0];
    if (!cm || !cm.hasFocus) return;
    const lines = splitLines(cm.state.doc.toString());
    const exec = findExecutableInput(lines);
    if (!exec) return;
    const head = cm.state.doc.lineAt(cm.state.selection.main.head).number - 1;
    if (head > exec.startLine) return;
    const line = cm.state.doc.line(Math.min(exec.contentStart + 1, cm.state.doc.lines));
    cm.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
  }
}

// ---------------------------------------------------------------------------

function emptyOutcome(state: Outcome["state"]): Outcome {
  return { state, text: "", tools: [], threadId: null, tid: null, errorKind: null, errorMessage: null, receivedAnything: false, usage: null, diff: null };
}

/** "/review", "/review base main", "/review commit abc123", or free instructions (spec 5.2). */
export function reviewTarget(arg: string): Record<string, unknown> {
  const a = arg.trim();
  if (!a) return { type: "uncommittedChanges" };
  const base = /^base\s+(\S+)\s*$/.exec(a);
  if (base) return { type: "baseBranch", branch: base[1] };
  const commit = /^commit\s+([0-9a-fA-F]{4,64})\s*$/.exec(a);
  if (commit) return { type: "commit", sha: commit[1], title: null };
  return { type: "custom", instructions: a };
}

interface ModelInfo {
  id: string;
  model: string;
  displayName: string;
  isDefault: boolean;
  efforts: string[];
  /** Speed tiers: `id` is what Codex accepts as the service tier ("priority"), `name` what it shows ("Fast"). */
  tiers: Array<{ id: string; name: string }>;
}

async function listModels(session: CodexSession): Promise<ModelInfo[]> {
  const out: ModelInfo[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const r: ModelListResult | null = await session.request<ModelListResult | null>("model/list", { cursor, limit: 100 }, 30000).catch(() => null);
    if (!r) break;
    for (const m of Array.isArray(r.data) ? r.data : []) {
      if (m?.hidden) continue;
      out.push({ id: String(m.id), model: String(m.model ?? m.id), displayName: String(m.displayName ?? ""), isDefault: m.isDefault === true, efforts: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e) => String(e.reasoningEffort)) : [], tiers: Array.isArray(m.serviceTiers) ? m.serviceTiers.filter((x) => x && typeof x.id === "string").map((x) => ({ id: String(x.id), name: String(x.name ?? x.id) })) : [] });
    }
    cursor = r.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

function firstSentence(text: string, max = 80): string {
  const s0 = text.replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?。！？।۔])(?:\s|$)/.exec(s0);
  const s = m ? m[1] : s0;
  return [...s].length > max ? [...s].slice(0, max - 1).join("") + "…" : s;
}

function clipTailText(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(chars.length - max).join("");
}

function relativeInside(abs: string, root: string, env: PathEnv): string | null {
  const a = normalizePath(abs, env);
  const r = normalizePath(root, env);
  if (!isUnder(a, r, env) || a === r) return null;
  return a.slice(r.length + 1);
}

export interface CwdInfo {
  real: string;
  exists: boolean;
  hasAgents: boolean;
  hasCodex: boolean;
  hasMcp: boolean;
}

export async function inspectCwd(cwd: string): Promise<CwdInfo> {
  try {
    const real = await fsp.realpath(cwd);
    const st = await fsp.stat(real);
    if (!st.isDirectory()) return { real, exists: false, hasAgents: false, hasCodex: false, hasMcp: false };
    const exists = (p: string) => fsp.stat(p).then(() => true, () => false);
    return { real, exists: true, hasAgents: await exists(resolve(real, "AGENTS.md")), hasCodex: await exists(resolve(real, ".codex")), hasMcp: await exists(resolve(real, ".mcp.json")) };
  } catch {
    return { real: cwd, exists: false, hasAgents: false, hasCodex: false, hasMcp: false };
  }
}

export function samePath(a: string, b: string): boolean {
  const env = defaultPathEnv(process.platform);
  const x = normalizePath(a, env);
  const y = normalizePath(b, env);
  return env.caseInsensitive ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export { UNDO_NOTICE };

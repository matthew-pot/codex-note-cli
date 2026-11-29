/**
 * What the rest of the plugin uses to run Codex (spec 10.0): open a session, load a thread with
 * the permission profile, run shell lines and turns, answer approvals, and end with an outcome.
 * The wire protocol stays in codex.ts; this module knows threads, turns and items.
 */
import { AppServer, ClosedError, MethodNotHandled, RpcError, SpawnSpec, initialize, versionFromUserAgent } from "./codex";

/** How the child is started (tests pass a fake). */
type SpawnSpecFn = ConstructorParameters<typeof AppServer>[1];
import { Launch, MIN_CODEX_VERSION, compareVersions } from "./proc";
import { FileChange, TurnRecorder } from "./undo";
import { isOurProfile } from "../core/protect";
import type { TurnState } from "../core/marker";
import type { AccountReadResult, ThreadLoadResult, TurnStartResult, WireFileChange, WireItem, WireNotification, WireRateWindow, WireServerRequest, WireTurn } from "./wire";

export type ErrorKind = "auth" | "limit" | "context" | "spawn" | "version" | "thread-missing" | "provider-mismatch" | "profile" | "interrupted" | "other";

export interface ToolRecord {
  id: string;
  name: string;
  summary: string;
  sub: boolean;
  decision: string | null;
  result: { isError: boolean; text: string } | null;
}

export interface Usage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  total: number;
  contextWindow: number | null;
  contextPct: number | null;
}

export interface RateWindow {
  usedPercent: number;
  windowMins: number | null;
  resetsAt: number | null;
}

export interface Outcome {
  state: TurnState;
  text: string;
  tools: ToolRecord[];
  threadId: string | null;
  /** The last Codex turn of this note turn (marker tid). */
  tid: string | null;
  errorKind: ErrorKind | null;
  errorMessage: string | null;
  receivedAnything: boolean;
  usage: Usage | null;
  diff: string | null;
}

export interface CommandApprovalRequest {
  itemId: string;
  turnId: string;
  command: string;
  /** The command inside "bash -lc '…'" (what the model wrote). */
  inner: string;
  cwd: string | null;
  reason: string | null;
  network: { host: string; protocol: string } | null;
  proposedRule: string[] | null;
}

export interface FileApprovalRequest {
  itemId: string;
  turnId: string;
  changes: FileChange[] | null;
  reason: string | null;
  grantRoot: string | null;
}

export interface PermissionsApprovalRequest {
  itemId: string;
  reason: string | null;
  permissions: { network: unknown; fileSystem: unknown };
}

export interface QuestionRequest {
  questions: Array<{ id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: Array<{ label: string; description: string }> | null }>;
}

export interface RunHooks {
  onText(delta: string): void;
  onTool(rec: ToolRecord): void;
  onReconnect(n: number, max: number): void;
  onWarning(text: string): void;
  approveCommand(r: CommandApprovalRequest, rec: ToolRecord): Promise<{ decision: "accept" | "decline"; label: string }>;
  approveFile(r: FileApprovalRequest, rec: ToolRecord): Promise<{ decision: "accept" | "decline"; label: string }>;
  approvePermissions(r: PermissionsApprovalRequest): Promise<{ grant: boolean; label: string }>;
  ask(r: QuestionRequest): Promise<Record<string, string[]> | null>;
  /** A request this plugin does not handle; it is declined and recorded. */
  onUnhandled(method: string, label: string): void;
  onRateLimits?(primary: RateWindow | null, secondary: RateWindow | null, planType: string | null): void;
}

export interface ThreadLoad {
  threadId: string | null;
  cwd: string;
  config: Record<string, unknown>;
  base: string;
  approvalPolicy: "on-request" | "never";
  developerInstructions: string | null;
  ephemeral?: boolean;
}

/** Thrown before any turn starts; the run becomes `error` (retryable). */
export class SetupError extends Error {
  constructor(readonly kind: ErrorKind, message: string, readonly detail: string | null = null) {
    super(message);
  }
}

export interface AccountInfo {
  type: "apiKey" | "chatgpt" | "amazonBedrock" | "gcp" | "custom" | "none";
  planType: string | null;
}

const RECONNECT_RE = /(\d+)\s*\/\s*(\d+)/;

/** "/bin/bash -lc 'cmd'" → "cmd" (single quotes as the shell would read them). */
export function unwrapShell(command: string): string {
  const m = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+([\s\S]+)$/.exec(command);
  if (!m) return command;
  const arg = m[1].trim();
  if (arg.startsWith("'") && arg.endsWith("'") && arg.length >= 2) {
    // 'a'\''b' → a'b
    let out = "";
    let i = 0;
    while (i < arg.length) {
      if (arg[i] === "'") {
        const end = arg.indexOf("'", i + 1);
        if (end < 0) return command;
        out += arg.slice(i + 1, end);
        i = end + 1;
      } else if (arg[i] === "\\" && i + 1 < arg.length) {
        out += arg[i + 1];
        i += 2;
      } else return command;
    }
    return out;
  }
  if (arg.startsWith('"') && arg.endsWith('"') && arg.length >= 2) {
    const inner = arg.slice(1, -1);
    // an unescaped quote inside means the argument is not one double-quoted word
    if (/(^|[^\\])(\\\\)*"/.test(inner)) return command;
    return inner.replace(/\\(["\\$`])/g, "$1");
  }
  // a bare argument is unwrapped only when it is one plain word; anything else is shown as sent
  return /^[^\s'"\\;&|<>()$`]+$/.test(arg) ? arg : command;
}

function toChanges(raw: unknown): FileChange[] {
  if (!Array.isArray(raw)) return [];
  const out: FileChange[] = [];
  for (const c of raw as Array<WireFileChange | null>) {
    if (!c || typeof c.path !== "string") continue;
    const kind = c.kind?.type === "add" || c.kind?.type === "delete" ? c.kind.type : "update";
    out.push({ path: c.path, kind, movePath: typeof c.kind?.move_path === "string" ? c.kind.move_path : null, diff: typeof c.diff === "string" ? c.diff : "" });
  }
  return out;
}

function errorKindOf(info: unknown, message: string): ErrorKind {
  if (typeof info === "string") {
    if (info === "unauthorized") return "auth";
    if (info === "contextWindowExceeded") return "context";
    if (/Exceeded$|LimitExceeded$|usageLimit|rateLimit|Budget/i.test(info)) return "limit";
  } else if (info && typeof info === "object") {
    const v = Object.values(info as Record<string, unknown>)[0] as { httpStatusCode?: unknown } | null | undefined;
    if (v && typeof v === "object" && v.httpStatusCode === 401) return "auth";
    if (v && typeof v === "object" && v.httpStatusCode === 429) return "limit";
  }
  if (/\b401\b|unauthori[sz]ed|not logged in|sign in/i.test(message)) return "auth";
  return "other";
}

export function summarizeItem(item: WireItem, cwd: string): { name: string; summary: string; sub: boolean } | null {
  const rel = (p: string) => (p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p);
  switch (item.type) {
    case "commandExecution":
      return { name: item.source === "userShell" ? "!" : "exec", summary: unwrapShell(String(item.command ?? "")), sub: false };
    case "fileChange":
      return { name: "patch", summary: (Array.isArray(item.changes) ? item.changes : []).map((c) => `${c.kind?.type ?? "update"} ${rel(String(c.path))}`).join(", "), sub: false };
    case "mcpToolCall":
      return { name: `mcp:${String(item.server)}`, summary: `${String(item.tool)} ${clip(JSON.stringify(item.arguments ?? {}), 160)}`, sub: false };
    case "dynamicToolCall":
      return { name: String(item.tool ?? "tool"), summary: clip(JSON.stringify(item.arguments ?? {}), 160), sub: false };
    case "webSearch":
      return { name: "web_search", summary: String(item.query ?? ""), sub: false };
    case "imageView":
      return { name: "view_image", summary: rel(String(item.path ?? "")), sub: false };
    case "collabAgentToolCall":
      return { name: `agent:${String(item.tool)}`, summary: clip(String(item.prompt ?? ""), 160), sub: true };
    case "contextCompaction":
      return { name: "compact", summary: "", sub: false };
    case "imageGeneration":
      return { name: "image_generation", summary: "", sub: false };
    default:
      return null;
  }
}

export function itemResult(item: WireItem): { isError: boolean; text: string } | null {
  switch (item.type) {
    case "commandExecution": {
      const st = String(item.status);
      const text = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
      return { isError: st !== "completed" || (typeof item.exitCode === "number" && item.exitCode !== 0), text: text + (st === "declined" ? "" : "") };
    }
    case "fileChange":
      return { isError: item.status !== "completed", text: "" };
    case "mcpToolCall": {
      if (item.error) return { isError: true, text: String(item.error.message ?? "") };
      const parts = Array.isArray(item.result?.content) ? item.result.content.map((c) => (c?.type === "text" ? String(c.text) : `[${String(c?.type)}]`)) : [];
      return { isError: item.status === "failed", text: parts.join("\n") };
    }
    case "dynamicToolCall":
      return { isError: item.success === false, text: Array.isArray(item.contentItems) ? item.contentItems.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n") : "" };
    case "webSearch":
    case "imageView":
    case "contextCompaction":
    case "imageGeneration":
    case "collabAgentToolCall":
      return { isError: false, text: "" };
    default:
      return null;
  }
}

/**
 * A ! line that ran into `timeoutMs`. Codex 0.172.0 reports it as a failed item whose output is the
 * debug form of its error ("execution error: Sandbox(Timeout { output: … aggregated_output:
 * StreamOutput { text: "…" … } })") with exit code -1. The text the command printed is taken out
 * of that form when it can be read; otherwise the whole string is shown.
 */
export function parseShellTimeout(status: string, output: string): { output: string } | null {
  if (status !== "failed" || !/^execution error: Sandbox\(Timeout\b/.test(output)) return null;
  const m = /aggregated_output: StreamOutput \{ text: ("(?:[^"\\]|\\.)*")/.exec(output);
  if (!m) return { output };
  try {
    // Rust's debug escapes are JSON's, except \u{…} and \'. One pass, so that "\\u{41}" (a literal backslash) stays as it is.
    const json = m[1].replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|([\s\S]))/g, (all, hex: string | undefined, ch: string | undefined) =>
      hex !== undefined ? JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1) : ch === "'" ? "'" : all,
    );
    return { output: JSON.parse(json) as string };
  } catch {
    return { output };
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "\u2026" : s;
}

interface TurnCollector {
  turnId: string | null;
  acceptStarted: boolean;
  done: Promise<WireTurn | null>;
  resolve: (turn: WireTurn | null) => void;
}

/**
 * One app-server process for one run (spec 3.4). Usage:
 *   open() → loadThread() → [revert()] → shell()* → turn() → close()
 */
export class CodexSession {
  readonly server: AppServer;
  version: string | null = null;
  codexHome: string | null = null;
  threadId: string | null = null;
  model: string | null = null;
  account: AccountInfo = { type: "none", planType: null };
  private hooks: RunHooks | null = null;
  private collector: TurnCollector | null = null;
  private readonly tools = new Map<string, ToolRecord>();
  private readonly fileItems = new Map<string, FileChange[]>();
  /** Finished agent messages of the current turn, in order. */
  private texts: string[] = [];
  /** Agent messages still streaming, by item ID (normally one; kept apart so that an interrupted message is not lost). */
  private readonly partials = new Map<string, string>();
  /** The last Codex turn this session started; survives the collector, for the marker of a turn that never completed. */
  private lastTurnId: string | null = null;
  private reviewText: string | null = null;
  private received = false;
  private usage: Usage | null = null;
  private lastDiff: string | null = null;
  private lastError: { kind: ErrorKind; message: string } | null = null;
  private interruptRequested = false;
  /** Configuration warnings Codex reported while this session was open (/warnings). */
  readonly warnings: string[] = [];
  recorder: TurnRecorder | null = null;
  private recorderFor: (turnId: string) => TurnRecorder | null = () => null;
  private readonly recorders = new Map<string, TurnRecorder>();
  private cwd = "";
  private pendingWork: Promise<unknown>[] = [];

  constructor(private readonly launch: Launch, private readonly cwdForSpawn: string, env: NodeJS.ProcessEnv, private readonly pluginVersion: string, spawnFn?: SpawnSpecFn) {
    const spec: SpawnSpec = { command: launch.command, args: [...launch.prefix, "app-server"], cwd: cwdForSpawn, env: { ...env, ...launch.env } };
    this.server = new AppServer(spec, spawnFn);
  }

  get interrupted(): boolean {
    return this.interruptRequested;
  }

  /** Start the child, handshake, check the version and the sign-in (spec 3.3 step 4, 7.7). */
  async open(opts: { allowNoAccount?: boolean } = {}): Promise<void> {
    this.server.start();
    this.server.onNotification((m, p) => this.onNotification(m, p as WireNotification | null));
    this.server.onServerRequest((m, p) => this.onServerRequest(m, p as WireServerRequest | null));
    let init;
    try {
      init = await initialize(this.server, this.pluginVersion);
    } catch (e) {
      throw new SetupError("spawn", e instanceof Error ? e.message : String(e), this.server.stderrTail);
    }
    this.version = versionFromUserAgent(init.userAgent);
    this.codexHome = init.codexHome;
    if (!this.version) throw new SetupError("version", `Could not read the Codex version from "${init.userAgent}".`);
    if (compareVersions(this.version, MIN_CODEX_VERSION) < 0) throw new SetupError("version", this.version);
    const acct = await this.server.request<AccountReadResult | null>("account/read", { refreshToken: false }, 15000).catch(() => null);
    if (acct) {
      const a = acct.account;
      if (a && typeof a.type === "string") this.account = { type: a.type as AccountInfo["type"], planType: typeof a.planType === "string" ? a.planType : null };
      else this.account = { type: acct.requiresOpenaiAuth ? "none" : "custom", planType: null };
      // An API key passed as CODEX_API_KEY is not reported by account/read (Codex 0.172.0), so it is not an error then.
      if (!a && acct.requiresOpenaiAuth && !opts.allowNoAccount) throw new SetupError("auth", "not signed in");
      if (!a && acct.requiresOpenaiAuth && opts.allowNoAccount) this.account = { type: "apiKey", planType: null };
    }
  }

  setHooks(h: RunHooks, recorderFor?: (turnId: string) => TurnRecorder | null): void {
    this.hooks = h;
    if (recorderFor) this.recorderFor = recorderFor;
  }

  /** thread/start or thread/resume with the profile; the profile must be the one in effect (spec 7.2). */
  async loadThread(l: ThreadLoad): Promise<{ threadId: string; model: string | null; resumed: boolean }> {
    this.cwd = l.cwd;
    const common: Record<string, unknown> = { cwd: l.cwd, approvalPolicy: l.approvalPolicy, config: l.config };
    if (l.developerInstructions) common.developerInstructions = l.developerInstructions;
    let r: ThreadLoadResult | null;
    try {
      if (l.threadId) r = await this.server.request<ThreadLoadResult | null>("thread/resume", { threadId: l.threadId, excludeTurns: true, ...common }, 60000);
      else r = await this.server.request<ThreadLoadResult | null>("thread/start", { ...common, ...(l.ephemeral ? { ephemeral: true } : {}) }, 60000);
    } catch (e) {
      throw this.classifyLoadError(e, !!l.threadId);
    }
    if (!isOurProfile(r?.activePermissionProfile, l.base)) {
      throw new SetupError("profile", "mismatch", JSON.stringify(r?.activePermissionProfile ?? null));
    }
    this.threadId = String(r?.thread?.id ?? l.threadId);
    this.model = typeof r?.model === "string" ? r.model : null;
    return { threadId: this.threadId, model: this.model, resumed: !!l.threadId };
  }

  /** thread/fork through a turn (spec 6.5). */
  async fork(threadId: string, lastTurnId: string | null, l: Omit<ThreadLoad, "threadId">, opts: { adopt?: boolean } = {}): Promise<string> {
    const p: Record<string, unknown> = { threadId, cwd: l.cwd, approvalPolicy: l.approvalPolicy, config: l.config, excludeTurns: true };
    if (l.ephemeral) p.ephemeral = true;
    if (lastTurnId) p.lastTurnId = lastTurnId;
    if (l.developerInstructions) p.developerInstructions = l.developerInstructions;
    let r: ThreadLoadResult | null;
    try {
      r = await this.server.request<ThreadLoadResult | null>("thread/fork", p, 60000);
    } catch (e) {
      throw this.classifyLoadError(e, true);
    }
    if (!isOurProfile(r?.activePermissionProfile, l.base)) throw new SetupError("profile", "mismatch", JSON.stringify(r?.activePermissionProfile ?? null));
    if (opts.adopt) {
      // turns of this session now run on the fork (a side question on a throw-away copy)
      this.threadId = String(r!.thread!.id);
      this.cwd = l.cwd;
      this.model = typeof r!.model === "string" ? r!.model : null;
    }
    return String(r!.thread!.id);
  }

  private classifyLoadError(e: unknown, resuming: boolean): SetupError {
    if (e instanceof RpcError) {
      if (e.dataType === "modelProviderMismatch") return new SetupError("provider-mismatch", e.message);
      if (resuming && /not (?:found|loaded)|no rollout|does not exist/i.test(e.message)) return new SetupError("thread-missing", e.message);
      if (/permission|sandbox|profile|deny|bwrap|symlink|Argument list/i.test(e.message)) return new SetupError("profile", "failed", e.message);
      return new SetupError("other", e.message);
    }
    if (e instanceof ClosedError) return new SetupError("spawn", e.message, this.server.stderrTail);
    return new SetupError("other", e instanceof Error ? e.message : String(e));
  }

  /** Whether a thread exists (spec 9.2: thread/read before resuming). */
  async threadExists(threadId: string): Promise<boolean> {
    try {
      await this.server.request("thread/read", { threadId, includeTurns: false }, 20000);
      return true;
    } catch (e) {
      if (e instanceof RpcError) return false;
      throw e;
    }
  }

  /** Remove a failed turn from the history before retrying (spec 4.3). */
  async revert(beforeTurnId: string): Promise<string | null> {
    try {
      await this.server.request("thread/revert", { threadId: this.threadId, beforeTurnId }, 30000);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Text and error state belong to one model turn. `received` is kept: an executed ! line still counts (spec 4.3). */
  private resetTurnState(): void {
    this.texts = [];
    this.partials.clear();
    this.reviewText = null;
    this.lastError = null;
  }

  /**
   * One ! line through thread/shellCommand (spec 5.3). Runs outside the sandbox.
   * The request is answered at once ({}), the command then runs as a turn of its own; `timeoutMs`
   * is enforced by Codex (checked with 0.172.0), so the request itself needs no long timeout.
   * A request that Codex rejects is reported as a failed line and does not throw: the lines and
   * the instruction after it still run, as they do after a command that exits with an error.
   */
  async shell(command: string, timeoutMs: number): Promise<{ accepted: boolean; turnId: string | null; exitCode: number | null; output: string; status: string; timedOut: boolean }> {
    const col = this.beginTurn(null, true);
    let itemOut = "";
    let exit: number | null = null;
    let status = "failed";
    let seen = false;
    let accepted = false;
    const off = this.server.onNotification((m, raw) => {
      const p = raw as WireNotification | null;
      const item = p?.item;
      if (m === "item/completed" && item?.type === "commandExecution" && item.source === "userShell" && (!col.turnId || p?.turnId === col.turnId)) {
        seen = true;
        itemOut = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
        exit = typeof item.exitCode === "number" ? item.exitCode : null;
        status = String(item.status);
      }
    });
    try {
      await this.server.request("thread/shellCommand", { threadId: this.threadId, command, timeoutMs }, 30000);
      this.received = true;
      accepted = true;
      const turn = await col.done;
      const timeout = seen ? parseShellTimeout(status, itemOut) : null;
      if (timeout) return { accepted, turnId: col.turnId ?? turn?.id ?? null, exitCode: null, output: timeout.output, status: "failed", timedOut: true };
      // the server went away before the command finished: there is no exit code to report
      if (!turn) return { accepted, turnId: col.turnId, exitCode: null, output: itemOut, status: this.interruptRequested ? "interrupted" : "failed", timedOut: false };
      return { accepted, turnId: col.turnId ?? turn.id ?? null, exitCode: exit, output: itemOut, status: turn.status === "completed" ? status : String(turn.status ?? status), timedOut: false };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { accepted, turnId: col.turnId, exitCode: null, output: itemOut || msg, status: "failed", timedOut: false };
    } finally {
      off();
      this.collector = null;
    }
  }

  /** A model turn (spec 3.3 step 6). Resolves when turn/completed arrives (or the server exits). */
  async turn(input: unknown[], opts: { model?: string | null; effort?: string | null; serviceTier?: string | null }): Promise<WireTurn | null> {
    this.resetTurnState();
    const col = this.beginTurn(null, false);
    const params: Record<string, unknown> = { threadId: this.threadId, input };
    if (opts.model) params.model = opts.model;
    if (opts.effort) params.effort = opts.effort;
    // the ID of one of the model's service tiers; applies to this turn only (other values are ignored by Codex)
    if (opts.serviceTier) params.serviceTierForTurn = opts.serviceTier;
    try {
      const r = await this.server.request<TurnStartResult | null>("turn/start", params, 60000);
      if (!col.turnId && r?.turn?.id) this.setTurnId(col, r.turn.id);
      return await col.done;
    } catch (e) {
      if (e instanceof RpcError) this.lastError = { kind: errorKindOf(null, e.message), message: e.message };
      return null;
    } finally {
      this.collector = null;
    }
  }

  /** /compact (thread/compact/start) and /review (review/start) run as turns too. */
  async special(method: "thread/compact/start" | "review/start", params: Record<string, unknown>): Promise<WireTurn | null> {
    this.resetTurnState();
    const col = this.beginTurn(null, true);
    try {
      const r = await this.server.request<TurnStartResult | null>(method, { threadId: this.threadId, ...params }, 60000);
      if (!col.turnId && r?.turn?.id) this.setTurnId(col, r.turn.id);
      return await col.done;
    } catch (e) {
      if (e instanceof RpcError) this.lastError = { kind: "other", message: e.message };
      return null;
    } finally {
      this.collector = null;
    }
  }

  /**
   * Add instructions to the turn in progress (turn/steer). Codex refuses when the turn named is not
   * the active one any more (it just ended) or when the turn takes no input (a review, a compaction).
   */
  async steer(input: unknown[]): Promise<{ ok: true } | { ok: false; message: string }> {
    const tid = this.collector?.turnId;
    if (!tid || !this.threadId) return { ok: false, message: "no active turn" };
    try {
      await this.server.request("turn/steer", { threadId: this.threadId, input, expectedTurnId: tid }, 30000);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  private beginTurn(turnId: string | null, acceptStarted: boolean): TurnCollector {
    let resolve!: (v: WireTurn | null) => void;
    const done = new Promise<WireTurn | null>((r) => (resolve = r));
    const col: TurnCollector = { turnId, acceptStarted, done, resolve };
    this.collector = col;
    // the server may exit before turn/completed
    void this.server.waitExit(24 * 3600 * 1000).then(() => col.resolve(null));
    return col;
  }

  private setTurnId(col: TurnCollector, id: string): void {
    col.turnId = id;
    this.lastTurnId = id;
  }

  get currentTurnId(): string | null {
    return this.collector?.turnId ?? null;
  }

  /** Stop the current turn (spec 9.1). Returns false if no turn is running. */
  async interrupt(): Promise<boolean> {
    this.interruptRequested = true;
    const tid = this.collector?.turnId;
    if (!tid || !this.threadId) return false;
    try {
      await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: tid }, 5000);
      return true;
    } catch {
      return false;
    }
  }

  /** Read the remaining notifications briefly, then close stdin and wait for the exit (spec 3.3 steps 7, 9). */
  async close(drainMs = 500): Promise<void> {
    await Promise.allSettled(this.pendingWork);
    if (!this.server.exited) await new Promise((r) => window.setTimeout(r, drainMs));
    await this.server.shutdown(2000);
    // notifications read while draining may have started more work (undo records)
    await Promise.allSettled(this.pendingWork);
  }

  outcome(turn: WireTurn | null, extra: { tidOverride?: string | null } = {}): Outcome {
    // finished messages, then whatever was still streaming when the turn stopped
    const messages = [...this.texts, ...[...this.partials.values()].filter((x) => x.length > 0)];
    const text = messages.length > 0 ? messages.join("\n\n") : this.reviewText ?? "";
    const status = turn?.status;
    let state: TurnState;
    let errorKind: ErrorKind | null = null;
    let errorMessage: string | null = null;
    if (this.interruptRequested) {
      state = this.received ? "aborted" : "error";
      errorKind = "interrupted";
    } else if (status === "completed") {
      state = "done";
    } else {
      state = this.received ? "aborted" : "error";
      const err = turn?.error;
      if (err) {
        errorKind = errorKindOf(err.codexErrorInfo, String(err.message ?? ""));
        errorMessage = [err.message, err.additionalDetails].filter(Boolean).join(" ");
      } else if (this.lastError) {
        errorKind = this.lastError.kind;
        errorMessage = this.lastError.message;
      } else if (!turn) {
        errorKind = this.server.spawnError ? "spawn" : "other";
        errorMessage = this.server.spawnError?.message ?? (this.server.exited ? `app-server exited (code ${this.server.exitCode ?? "?"})` : "no result");
      } else if (status === "interrupted") {
        errorKind = "interrupted";
      } else errorKind = "other";
    }
    return {
      state,
      text,
      tools: [...this.tools.values()],
      threadId: this.threadId,
      tid: extra.tidOverride ?? turn?.id ?? this.collector?.turnId ?? (turn ? null : this.lastTurnId),
      errorKind,
      errorMessage,
      receivedAnything: this.received,
      usage: this.usage,
      diff: this.lastDiff,
    };
  }

  get gotAnything(): boolean {
    return this.received;
  }

  markReceived(): void {
    this.received = true;
  }

  // -------------------------------------------------------------------------

  private onNotification(method: string, p: WireNotification | null): void {
    const col = this.collector;
    switch (method) {
      case "turn/started":
        if (col && !col.turnId && p?.turn?.id) this.setTurnId(col, p.turn.id);
        return;
      case "turn/completed":
        if (col && p?.turn && (!col.turnId || p.turn.id === col.turnId)) {
          if (!col.turnId) this.setTurnId(col, p.turn.id as string);
          col.resolve(p.turn);
        }
        return;
      case "item/agentMessage/delta":
        if (typeof p?.delta === "string" && p.delta) {
          const id = String(p.itemId ?? "");
          const prev = this.partials.get(id);
          // a new message starts a new paragraph in the live view, as it will in the note
          const sep = prev === undefined && (this.texts.length > 0 || this.partials.size > 0) ? "\n\n" : "";
          this.received = true;
          this.partials.set(id, (prev ?? "") + p.delta);
          this.hooks?.onText(sep + p.delta);
        }
        return;
      case "item/started":
      case "item/completed":
        this.onItem(method === "item/completed", p?.item, p?.turnId);
        return;
      case "thread/tokenUsage/updated": {
        const u = p?.tokenUsage;
        if (!u?.last) return;
        const win = typeof u.modelContextWindow === "number" ? u.modelContextWindow : null;
        this.usage = {
          input: u.last.inputTokens ?? 0,
          cached: u.last.cachedInputTokens ?? 0,
          output: u.last.outputTokens ?? 0,
          reasoning: u.last.reasoningOutputTokens ?? 0,
          total: u.total?.totalTokens ?? 0,
          contextWindow: win,
          contextPct: win && win > 0 ? Math.round(((u.last.totalTokens ?? 0) / win) * 100) : null,
        };
        return;
      }
      case "turn/diff/updated":
        if (typeof p?.diff === "string") this.lastDiff = p.diff;
        return;
      case "error": {
        const msg = String(p?.error?.message ?? "");
        if (p?.willRetry) {
          const m = RECONNECT_RE.exec(msg);
          this.hooks?.onReconnect(m ? Number(m[1]) : 0, m ? Number(m[2]) : 0);
        } else this.lastError = { kind: errorKindOf(p?.error?.codexErrorInfo, msg), message: msg };
        return;
      }
      case "account/rateLimits/updated": {
        const rl = p?.rateLimits;
        const w = (x: WireRateWindow | null | undefined): RateWindow | null => (x && typeof x.usedPercent === "number" ? { usedPercent: x.usedPercent, windowMins: x.windowDurationMins ?? null, resetsAt: x.resetsAt ?? null } : null);
        this.hooks?.onRateLimits?.(w(rl?.primary), w(rl?.secondary), typeof rl?.planType === "string" ? rl.planType : null);
        return;
      }
      case "configWarning":
        if (p?.summary) {
          this.warnings.push([p.summary, p.details].filter((x) => typeof x === "string" && x).join("\n"));
          this.hooks?.onWarning(String(p.summary));
        }
        return;
      default:
        return; // unknown notifications are skipped (spec 3.4)
    }
  }

  private onItem(completed: boolean, item: WireItem | undefined, turnId: string | undefined): void {
    if (!item || typeof item.type !== "string" || item.type === "userMessage" || item.type === "hookPrompt") return;
    // A ! line counts as "executed" once Codex accepted it (shell() sets the flag), not through its items.
    if (!(item.type === "commandExecution" && item.source === "userShell")) this.received = true;
    if (item.type === "agentMessage") {
      if (!completed) return;
      const id = String(item.id ?? "");
      const streamed = this.partials.get(id);
      this.partials.delete(id);
      const text = typeof item.text === "string" && item.text ? item.text : streamed ?? "";
      if (!text) return;
      // a message that arrived whole (no deltas) still has to appear in the live view
      if (streamed === undefined) this.hooks?.onText((this.texts.length > 0 || this.partials.size > 0 ? "\n\n" : "") + text);
      this.texts.push(text);
      return;
    }
    if (item.type === "exitedReviewMode" && completed && typeof item.review === "string") {
      this.reviewText = item.review;
      return;
    }
    // every item Codex sends carries an id
    const itemId = item.id as string;
    if (item.type === "fileChange") {
      const changes = toChanges(item.changes);
      this.fileItems.set(itemId, changes);
      if (completed && turnId) {
        const rec = this.recorderFor(turnId);
        if (rec) this.pendingWork.push(rec.onCompleted(itemId, String(item.status), changes).catch(() => void 0));
      }
    }
    const s = summarizeItem(item, this.cwd);
    if (!s) return;
    const prev = this.tools.get(itemId);
    const rec: ToolRecord = { id: itemId, name: s.name, summary: s.summary || prev?.summary || "", sub: s.sub, decision: prev?.decision ?? null, result: completed ? itemResult(item) : prev?.result ?? null };
    if (completed && item.type === "commandExecution" && item.status === "declined" && !rec.decision) rec.decision = "declined";
    this.tools.set(itemId, rec);
    this.hooks?.onTool(rec);
  }

  private toolFor(itemId: string, name: string, summary: string): ToolRecord {
    let rec = this.tools.get(itemId);
    if (!rec) {
      rec = { id: itemId, name, summary, sub: false, decision: null, result: null };
      this.tools.set(itemId, rec);
    }
    return rec;
  }

  private noteDecision(rec: ToolRecord, label: string): void {
    rec.decision = label;
    this.hooks?.onTool(rec);
  }

  private async waitFileItem(itemId: string, ms: number): Promise<FileChange[] | null> {
    const hit = this.fileItems.get(itemId);
    if (hit) return hit;
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await new Promise((r) => window.setTimeout(r, 25));
      const h = this.fileItems.get(itemId);
      if (h) return h;
    }
    return null;
  }

  private async onServerRequest(method: string, p: WireServerRequest | null): Promise<unknown> {
    const h = this.hooks;
    if (!h) throw new MethodNotHandled(method);
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const command = String(p?.command ?? "");
        const actions = Array.isArray(p?.commandActions) ? p.commandActions.map((a) => a?.command).filter((x): x is string => typeof x === "string") : [];
        const inner = unwrapShell(command) || actions.join(" && ");
        const net = p?.networkApprovalContext;
        const rec = this.toolFor(String(p?.itemId), "exec", inner);
        const ans = await h.approveCommand(
          {
            itemId: String(p?.itemId),
            turnId: String(p?.turnId),
            command,
            inner,
            cwd: typeof p?.cwd === "string" ? p.cwd : null,
            reason: typeof p?.reason === "string" ? p.reason : null,
            network: net && typeof net.host === "string" ? { host: net.host, protocol: String(net.protocol ?? "") } : null,
            proposedRule: Array.isArray(p?.proposedExecpolicyAmendment) ? p.proposedExecpolicyAmendment.map(String) : null,
          },
          rec,
        );
        this.noteDecision(rec, ans.label);
        // never acceptForSession or a rule amendment (spec 7.1)
        return { decision: ans.decision };
      }
      case "item/fileChange/requestApproval": {
        const itemId = String(p?.itemId);
        const changes = await this.waitFileItem(itemId, 500);
        const rec = this.toolFor(itemId, "patch", (changes ?? []).map((c) => `${c.kind} ${c.path}`).join(", "));
        const ans = await h.approveFile({ itemId, turnId: String(p?.turnId), changes, reason: typeof p?.reason === "string" ? p.reason : null, grantRoot: typeof p?.grantRoot === "string" ? p.grantRoot : null }, rec);
        if (ans.decision === "accept" && changes) {
          const recd = this.recorderFor(String(p?.turnId));
          if (recd) await recd.beforeAccept(itemId, changes).catch(() => void 0);
        }
        this.noteDecision(rec, ans.label);
        return { decision: ans.decision };
      }
      case "item/permissions/requestApproval": {
        const ans = await h.approvePermissions({ itemId: String(p?.itemId), reason: typeof p?.reason === "string" ? p.reason : null, permissions: { network: p?.permissions?.network ?? null, fileSystem: p?.permissions?.fileSystem ?? null } });
        const granted: Record<string, unknown> = {};
        if (ans.grant) {
          if (p?.permissions?.network) granted.network = p.permissions.network;
          if (p?.permissions?.fileSystem) granted.fileSystem = p.permissions.fileSystem;
        }
        const rec = this.toolFor(String(p?.itemId), "permissions", ans.grant ? JSON.stringify(granted) : "");
        this.noteDecision(rec, ans.label);
        return { permissions: granted, scope: "turn" };
      }
      case "item/tool/requestUserInput": {
        const qs = Array.isArray(p?.questions) ? p.questions : [];
        const answers = await h.ask({
          questions: qs.map((q) => ({ id: String(q.id), header: String(q.header ?? ""), question: String(q.question ?? ""), isOther: q.isOther === true, isSecret: q.isSecret === true, options: Array.isArray(q.options) ? q.options.map((o) => ({ label: String(o.label ?? ""), description: String(o.description ?? "") })) : null })),
        });
        const out: Record<string, { answers: string[] }> = {};
        for (const q of qs) out[String(q.id)] = { answers: answers?.[String(q.id)] ?? [] };
        return { answers: out };
      }
      case "mcpServer/elicitation/request":
        h.onUnhandled(method, "elicitation");
        return { action: "decline", content: null, _meta: null };
      default:
        h.onUnhandled(method, "unsupported");
        throw new MethodNotHandled(method);
    }
  }

  // -------------------------------------------------------------------------
  // Plain requests used by the "/" commands

  /** T is the expected shape of the result (wire.ts); it is not checked. */
  request<T = unknown>(method: string, params: unknown, timeoutMs = 30000): Promise<T> {
    return this.server.request<T>(method, params, timeoutMs);
  }
}

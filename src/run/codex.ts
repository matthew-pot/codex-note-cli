/**
 * The app-server client (spec 3.3–3.5, 10.0): JSON-RPC 2.0 over the child's standard input and
 * output, one JSON object per line. This is the only module that knows the wire protocol.
 *
 * The protocol types come from `codex app-server generate-ts` (Codex CLI 0.172.0, without
 * --experimental) and are used as type declarations only, so main.js contains no Codex code.
 */
import { ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killTree, platform } from "./proc";
import type { InitializeResult } from "./wire";

export const CLIENT_NAME = "codex_note_cli";
export const CLIENT_TITLE = "Codex Note CLI";

export interface RpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "RpcError";
  }
  /** `data.type` of a -32600 error, e.g. "modelProviderMismatch" (spec 9.2). */
  get dataType(): string | null {
    const d = this.data as { type?: unknown } | undefined;
    return d && typeof d.type === "string" ? d.type : null;
  }
}

export class ClosedError extends Error {
  constructor(method: string) {
    super(`app-server exited before answering ${method}`);
    this.name = "ClosedError";
  }
}

/** `params` is whatever Codex sent; each handler reads the fields it knows (see wire.ts). */
export type ServerRequestHandler = (method: string, params: unknown, id: number | string) => Promise<unknown>;
export type NotificationHandler = (method: string, params: unknown) => void;

/** One line from the app-server: a response, a request or a notification. */
interface WireMessage {
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: string; data?: unknown } | null;
}

/** JSON-RPC "method not found": the answer to requests this plugin does not handle (spec 3.4). */
export class MethodNotHandled extends Error {
  readonly code = -32601;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const STDERR_TAIL = 4096;
const MAX_LINE = 64 * 1024 * 1024;

/** One `codex app-server` child. Created per run (spec 3.4). */
export class AppServer {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number | string, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number | null }>();
  private buf = "";
  private readonly decoder = new StringDecoder("utf8");
  private notifyHandlers: NotificationHandler[] = [];
  private requestHandler: ServerRequestHandler | null = null;
  private exitWaiters: Array<() => void> = [];
  stderrTail = "";
  exitCode: number | null = null;
  signal: NodeJS.Signals | null = null;
  exited = false;
  spawnError: Error | null = null;

  constructor(private readonly spec: SpawnSpec, private readonly spawnFn: typeof spawn = spawn) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get childProcess(): ChildProcess | null {
    return this.child;
  }

  start(): void {
    // No shell: the executable is started directly (spec 3.5). detached → its own process group for killTree.
    const child = this.spawnFn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      env: this.spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.on("data", (d: Buffer) => this.onData(this.decoder.write(d)));
    child.stderr?.on("data", (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString("utf8")).slice(-STDERR_TAIL);
    });
    child.stdin?.on("error", () => void 0); // EPIPE after exit is reported through "exit"
    child.on("error", (e) => {
      this.spawnError = e;
      this.onExit(null, null);
    });
    child.on("exit", (code, sig) => this.onExit(code, sig));
  }

  onNotification(h: NotificationHandler): () => void {
    this.notifyHandlers.push(h);
    return () => {
      this.notifyHandlers = this.notifyHandlers.filter((x) => x !== h);
    };
  }

  onServerRequest(h: ServerRequestHandler): void {
    this.requestHandler = h;
  }

  /** T is the expected shape of the result (wire.ts); it is not checked. */
  request<T = unknown>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    if (this.exited || !this.child?.stdin?.writable) return Promise.reject(this.spawnError ?? new ClosedError(method));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs) : null;
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  /** Close standard input: the app-server finishes and exits by itself (spec 3.3 step 7). */
  endInput(): void {
    try {
      this.child?.stdin?.end();
    } catch {
      /* already closed */
    }
  }

  /** Wait for the exit; after `graceMs`, stop the process tree (spec 3.3 step 9). */
  async shutdown(graceMs = 2000): Promise<void> {
    if (!this.child || this.exited) return;
    this.endInput();
    const ok = await this.waitExit(graceMs);
    if (!ok && this.child) killTree(this.child, 1000);
  }

  kill(graceMs = 1000): void {
    if (this.child && !this.exited) killTree(this.child, graceMs);
  }

  waitExit(ms: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        resolve(true);
      };
      const timer = window.setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      this.exitWaiters.push(done);
    });
  }

  // -------------------------------------------------------------------------

  private write(msg: unknown): void {
    try {
      this.child?.stdin?.write(JSON.stringify(msg) + "\n");
    } catch {
      /* reported through exit */
    }
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > MAX_LINE && this.buf.indexOf("\n") < 0) {
      // a runaway line: drop it rather than grow without bound
      this.buf = "";
      return;
    }
    let start = 0;
    for (let nl = this.buf.indexOf("\n", start); nl >= 0; nl = this.buf.indexOf("\n", start)) {
      const line = this.buf.slice(start, nl);
      start = nl + 1;
      if (line.trim()) this.onLine(line);
    }
    this.buf = this.buf.slice(start);
  }

  private onLine(line: string): void {
    let msg: WireMessage | null;
    try {
      msg = JSON.parse(line) as WireMessage | null;
    } catch {
      return; // not JSON (should not happen on stdout); ignore
    }
    if (!msg || typeof msg !== "object") return;
    const id = msg.id;
    const hasId = id !== undefined && id !== null;
    if (hasId && typeof msg.method === "string") {
      void this.answer(id, msg.method, msg.params);
      return;
    }
    if (hasId) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (p.timer) window.clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(p.method, Number(msg.error.code), String(msg.error.message ?? "error"), msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string") {
      for (const h of this.notifyHandlers) {
        try {
          h(msg.method, msg.params);
        } catch (e) {
          console.warn("[codex-note-cli] notification handler failed", e);
        }
      }
    }
  }

  /** Every server request gets an answer; an unknown one gets "method not found", never an approval. */
  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.requestHandler) throw new MethodNotHandled(method);
      const result = await this.requestHandler(method, params, id);
      this.write({ id, result });
    } catch (e) {
      const code = e instanceof MethodNotHandled ? -32601 : -32603;
      this.write({ id, error: { code, message: e instanceof Error ? e.message : String(e) } });
    }
  }

  private onExit(code: number | null, sig: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signal = sig;
    const tail = this.decoder.end();
    if (tail) this.onData(tail + "\n");
    for (const [id, p] of this.pending) {
      if (p.timer) window.clearTimeout(p.timer);
      p.reject(this.spawnError ?? new ClosedError(p.method));
      this.pending.delete(id);
    }
    for (const w of this.exitWaiters.splice(0)) w();
  }
}

/** Codex version in `initialize`'s userAgent ("codex_note_cli/0.172.0 (…)"). */
export function versionFromUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const m = /\/(\d+\.\d+\.\d+)/.exec(ua);
  return m ? m[1] : null;
}

/** Standard handshake (spec 3.3 step 4). `experimentalApi` stays off. */
export async function initialize(server: AppServer, version: string, timeoutMs = 20000): Promise<{ userAgent: string; codexHome: string | null; platformOs: string | null }> {
  const r = await server.request<InitializeResult | null>(
    "initialize",
    { clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version }, capabilities: { experimentalApi: false, requestAttestation: false } },
    timeoutMs,
  );
  server.notify("initialized");
  return { userAgent: String(r?.userAgent ?? ""), codexHome: typeof r?.codexHome === "string" ? r.codexHome : null, platformOs: typeof r?.platformOs === "string" ? r.platformOs : null };
}

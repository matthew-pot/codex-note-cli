/**
 * One program in a pseudo-terminal (spec 13.2): the Python helper (pty_helper.py) is started with
 * `python -c`, and bytes go in and out through its standard streams. Nothing here touches the DOM,
 * so the integration tests drive the real Codex screen through it.
 */
import { spawn, ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import HELPER from "./pty_helper.py";

export interface TermStart {
  python: string;
  /** The program and its arguments. */
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  rows: number;
  cols: number;
}

export type TermEnd = { code: number | null; error: string | null };

export class TermSession {
  private proc: ChildProcess | null = null;
  private statusBuf = "";
  private ended: TermEnd | null = null;
  private readonly endWaiters: Array<(e: TermEnd) => void> = [];
  /** The last 64 KB of the screen output, for reading what Codex printed when it ended. */
  private tail = "";
  private readonly decoder = new TextDecoder("utf-8");
  pid: number | null = null;
  /** Milliseconds since the epoch of the last output (for "the screen is ready"). */
  lastOutputAt = 0;
  startedAt = 0;

  constructor(
    private readonly onData: (chunk: Uint8Array) => void,
    private readonly onEnd: (e: TermEnd) => void = () => void 0,
  ) {}

  start(o: TermStart): void {
    this.startedAt = Date.now();
    const p = spawn(o.python, ["-c", HELPER, String(o.rows), String(o.cols), o.cwd, ...o.argv], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = p;
    p.stdout.on("data", (d: Buffer) => {
      this.lastOutputAt = Date.now();
      this.tail = (this.tail + this.decoder.decode(d, { stream: true })).slice(-65536);
      this.onData(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
    });
    p.stderr.on("data", (d: Buffer) => this.readStatus(d.toString("utf8")));
    for (const s of [p.stdin, p.stdio[3]]) s?.on("error", () => void 0);
    p.on("error", (e) => this.finish({ code: null, error: e.message }));
    p.on("exit", (code) => {
      // the helper reports the program's own exit code on stderr; this is the helper's
      window.setTimeout(() => this.finish({ code: this.reportedCode ?? code, error: this.reportedError }), 50);
    });
  }

  private reportedCode: number | null = null;
  private reportedError: string | null = null;

  private readStatus(s: string): void {
    this.statusBuf += s;
    let i: number;
    while ((i = this.statusBuf.indexOf("\n")) >= 0) {
      const line = this.statusBuf.slice(0, i).trim();
      this.statusBuf = this.statusBuf.slice(i + 1);
      if (!line) continue;
      try {
        const m = JSON.parse(line) as { pid?: unknown; exit?: unknown; error?: unknown };
        if (typeof m.pid === "number") this.pid = m.pid;
        if ("exit" in m) this.reportedCode = typeof m.exit === "number" ? m.exit : null;
        if (typeof m.error === "string") this.reportedError = m.error;
      } catch {
        // Python's own error before the helper ran (a syntax error, a missing module)
        this.reportedError = (this.reportedError ? this.reportedError + "\n" : "") + line;
      }
    }
  }

  private finish(e: TermEnd): void {
    if (this.ended) return;
    this.ended = e;
    this.proc = null;
    this.onEnd(e);
    for (const w of this.endWaiters.splice(0)) w(e);
  }

  get running(): boolean {
    return this.proc !== null && !this.ended;
  }

  /** What the screen printed last, without escape sequences (for "codex resume <ID>"). */
  screenTail(): string {
    return stripTerminal(this.tail);
  }

  write(data: string | Uint8Array): void {
    if (!this.running) return;
    this.proc!.stdin!.write(typeof data === "string" ? Buffer.from(data, "utf8") : data);
  }

  /**
   * A line as if typed: the text, then Enter a moment later. Sent at once, Codex's screen takes the
   * Enter as part of a paste and does not run the line (found with /theme).
   */
  typeLine(text: string): void {
    if (!this.running) return;
    this.write(text);
    window.setTimeout(() => this.write("\r"), 250);
  }

  resize(rows: number, cols: number): void {
    if (!this.running || rows < 1 || cols < 1) return;
    this.control()?.write(JSON.stringify({ rows, cols }) + "\n");
  }

  signal(name: "INT" | "TERM" | "HUP" | "KILL"): void {
    if (!this.running) return;
    this.control()?.write(JSON.stringify({ signal: name }) + "\n");
  }

  /** The helper's control pipe (fd 3): window size and signals. */
  private control(): Writable | null {
    const s = this.proc?.stdio[3];
    return s && typeof (s as Partial<Writable>).write === "function" ? (s as Writable) : null;
  }

  waitEnd(ms: number): Promise<TermEnd | null> {
    if (this.ended) return Promise.resolve(this.ended);
    return new Promise((res) => {
      const timer = window.setTimeout(() => res(null), ms);
      this.endWaiters.push((e) => {
        window.clearTimeout(timer);
        res(e);
      });
    });
  }

  /**
   * Close the way a person would (spec 13.7): Ctrl+C three times (stop a turn, clear the input, quit),
   * then SIGTERM, then SIGKILL. Resolves when the program has ended.
   */
  async close(): Promise<TermEnd> {
    for (let i = 0; i < 3 && this.running; i++) {
      this.write("\x03");
      if (await this.waitEnd(300)) break;
    }
    let e = await this.waitEnd(3000);
    if (!e && this.running) {
      this.signal("TERM");
      e = await this.waitEnd(2000);
    }
    if (!e && this.running) {
      this.signal("KILL");
      e = await this.waitEnd(2000);
    }
    if (!e && this.proc) {
      // the helper itself does not answer
      this.proc.kill("SIGKILL");
      e = await this.waitEnd(2000);
    }
    return e ?? this.ended ?? { code: null, error: "not ended" };
  }

  /** Resolves once the screen has printed something and then been quiet for `quietMs`. */
  async ready(quietMs = 800, maxMs = 20000): Promise<boolean> {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      if (!this.running) return false;
      if (this.lastOutputAt > 0 && Date.now() - this.lastOutputAt >= quietMs) return true;
      await new Promise((r) => window.setTimeout(r, 100));
    }
    return false;
  }
}

/** Screen output as text: escape sequences removed, line endings kept. */
export function stripTerminal(s: string): string {
  return s
    /* eslint-disable no-control-regex -- terminal escape sequences start with ESC (0x1b) and may end with BEL (0x07) */
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][0-9A-Za-z]/g, "")
    .replace(/\x1b[=>78DEHMc]/g, "")
    /* eslint-enable no-control-regex -- the escape sequences end here */
    .replace(/\r\n?/g, "\n");
}

/** The session Codex names when it ends ("To continue this session, run: codex resume <ID>"); the last one wins. */
export function endedThread(screen: string): string | null {
  const all = [...screen.matchAll(/codex resume ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g)];
  return all.length > 0 ? all[all.length - 1][1] : null;
}

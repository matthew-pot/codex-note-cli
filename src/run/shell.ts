/** ! lines run by the plugin itself (when "Run ! lines through Codex" is off; spec 5.3). */
import { spawn, ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { t } from "../i18n";
import { killTree, platform } from "./proc";
import { isHighSurrogate, isLowSurrogate } from "./writer";
export function shellCommand(command, shell, env, plat = platform) {
  const s2 = shell.trim();
  if (plat === "win32") {
    const file2 = s2 || "powershell.exe";
    if (/(^|[\\/])cmd(\.exe)?$/i.test(file2)) return { file: file2, args: ["/d", "/s", "/c", command] };
    return { file: file2, args: ["-NoProfile", "-NonInteractive", "-Command", command] };
  }
  const file = s2 || env.SHELL || process.env.SHELL || "/bin/sh";
  return { file, args: ["-c", command] };
}
export class HeadTail {
  constructor(max) {
    this.max = max;
  }
  max;
  head = "";
  tail = "";
  dropped = 0;
  headDone = false;
  push(s2) {
    const half = Math.ceil(this.max / 2);
    if (!this.headDone) {
      let take = half - this.head.length;
      if (take >= s2.length) {
        this.head += s2;
        return;
      }
      if (take > 0 && isHighSurrogate(s2.charCodeAt(take - 1))) take--;
      this.head += s2.slice(0, take);
      s2 = s2.slice(take);
      this.headDone = true;
    }
    if (!s2) return;
    this.tail += s2;
    const keep = this.max - half;
    if (this.tail.length > keep) {
      let cut = this.tail.length - keep;
      if (cut < this.tail.length && isLowSurrogate(this.tail.charCodeAt(cut))) cut++;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }
  result() {
    if (this.dropped === 0) return { text: this.head + this.tail, omitted: 0 };
    return { text: `${this.head}
${t("omittedMiddle", { n: this.dropped })}
${this.tail}`, omitted: this.dropped };
  }
};
export function runShellLine(command: string, o3: any, signal?: AbortSignal): Promise<{ command: string; exitCode: number | null; killed: boolean; timedOut: boolean; output: string; omitted: number }> {
  return new Promise((resolve5) => {
    const { file, args } = shellCommand(command, o3.shell, o3.env);
    const buf = new HeadTail(Math.max(0, o3.maxChars));
    let killed = false;
    let timedOut = false;
    let settled = false;
    let child: any = null;
    let timer;
    const stop = () => {
      killed = true;
      if (child) killTree(child);
    };
    const onAbort = () => stop();
    const finish = (exitCode: number | null, extra?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (extra) buf.push(extra);
      const r2 = buf.result();
      resolve5({ command, exitCode, killed, timedOut, output: r2.text, omitted: r2.omitted });
    };
    if (signal?.aborted) {
      killed = true;
      finish(null);
      return;
    }
    try {
      child = spawn(file, args, {
        cwd: o3.cwd,
        env: o3.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: platform !== "win32",
        windowsHide: true
      });
    } catch (e2) {
      finish(null, t("shellSpawnFailed", { msg: e2 instanceof Error ? e2.message : String(e2) }));
      return;
    }
    const c2 = child as ChildProcess;
    o3.onSpawn?.(c2);
    const dec = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
    c2.stdout?.on("data", (d3) => buf.push(dec.out.write(d3)));
    c2.stderr?.on("data", (d3) => buf.push(dec.err.write(d3)));
    c2.on("error", (e2) => finish(null, "\n" + t("shellSpawnFailed", { msg: e2.message })));
    c2.on("close", (code) => {
      buf.push(dec.out.end() + dec.err.end());
      finish(code);
    });
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1e3, o3.timeoutMs));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Start a program directly (no shell) and collect what it prints. No time limit: the caller's
 * abort signal stops it. Used for the user's own `codex …` command lines.
 */
export function runProgram(
  file: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; maxChars: number; onSpawn?: (c: ChildProcess) => void; onData?: (text: string) => void },
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; killed: boolean; output: string; omitted: number }> {
  return new Promise((resolve) => {
    const buf = new HeadTail(Math.max(0, o.maxChars));
    let killed = false;
    let settled = false;
    let child: ChildProcess | null = null;
    const onAbort = () => {
      killed = true;
      if (child) killTree(child);
    };
    const finish = (exitCode: number | null, extra?: string) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (extra) buf.push(extra);
      const r = buf.result();
      resolve({ exitCode, killed, output: r.text, omitted: r.omitted });
    };
    if (signal?.aborted) {
      killed = true;
      finish(null);
      return;
    }
    try {
      child = spawn(file, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], detached: platform !== "win32", windowsHide: true });
    } catch (e) {
      finish(null, t("shellSpawnFailed", { msg: e instanceof Error ? e.message : String(e) }));
      return;
    }
    o.onSpawn?.(child);
    const dec = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
    const take = (text: string) => {
      if (!text) return;
      buf.push(text);
      o.onData?.(text);
    };
    child.stdout?.on("data", (d) => take(dec.out.write(d)));
    child.stderr?.on("data", (d) => take(dec.err.write(d)));
    child.on("error", (e) => finish(null, "\n" + t("shellSpawnFailed", { msg: e.message })));
    child.on("close", (code) => {
      take(dec.out.end() + dec.err.end());
      finish(code);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

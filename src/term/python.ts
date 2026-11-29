/** Finding a Python that can run the pseudo-terminal helper (spec 13.2). */
import { spawn } from "node:child_process";

export type PythonCheck = { ok: true; path: string; version: string } | { ok: false; path: string; reason: "missing" | "old" | "pty" | "winpty"; detail: string };

const PROBE = [
  "import sys",
  "v = '%d.%d.%d' % sys.version_info[:3]",
  "ok = sys.version_info >= (3, 8)",
  "mod = 'winpty' if sys.platform == 'win32' else 'pty'",
  "try:\n    __import__(mod)\n    found = True\nexcept Exception:\n    found = False",
  "print(v, 'ok' if ok else 'old', 'found' if found else 'missing')",
].join("\n");

export function defaultPython(): string {
  return process.platform === "win32" ? "python" : "python3";
}

export function checkPython(path: string, env: NodeJS.ProcessEnv): Promise<PythonCheck> {
  const exe = path.trim() || defaultPython();
  return new Promise((res) => {
    let out = "";
    let err = "";
    let done = false;
    const finish = (r: PythonCheck) => {
      if (!done) {
        done = true;
        res(r);
      }
    };
    try {
      const p = spawn(exe, ["-c", PROBE], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const timer = window.setTimeout(() => {
        p.kill();
        finish({ ok: false, path: exe, reason: "missing", detail: "timed out" });
      }, 10000);
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => {
        window.clearTimeout(timer);
        finish({ ok: false, path: exe, reason: "missing", detail: e.message });
      });
      p.on("exit", () => {
        window.clearTimeout(timer);
        const m = /^(\d+\.\d+\.\d+) (ok|old) (found|missing)/m.exec(out);
        if (!m) return finish({ ok: false, path: exe, reason: "missing", detail: (err || out).trim().slice(0, 200) || "no answer" });
        if (m[2] === "old") return finish({ ok: false, path: exe, reason: "old", detail: m[1] });
        if (m[3] === "missing") return finish({ ok: false, path: exe, reason: process.platform === "win32" ? "winpty" : "pty", detail: m[1] });
        finish({ ok: true, path: exe, version: m[1] });
      });
    } catch (e) {
      finish({ ok: false, path: exe, reason: "missing", detail: e instanceof Error ? e.message : String(e) });
    }
  });
}

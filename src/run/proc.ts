/**
 * Finding and starting the user's `codex` (spec 2, 3.5, 9.2). The login-shell environment, the
 * process-tree kill and the secret redaction are carried over from Claude Note CLI 0.5.1.
 */
import { ChildProcess, execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const platform = process.platform;

/** Oldest Codex CLI this build accepts, and the newest it was tested with (spec 2). */
export const MIN_CODEX_VERSION = "0.172.0";
export const MAX_TESTED_CODEX_VERSION = "0.172.0";

const BEGIN = "__CXCLI_ENV_BEGIN__";
const END = "__CXCLI_ENV_END__";

export interface ShellEnv {
  env: NodeJS.ProcessEnv;
  shell: string | null;
  ms: number;
  noise: boolean;
  error: string | null;
}

/** PATH and other variables as a login shell sees them (Obsidian started from the Dock has neither). */
export async function loadLoginShellEnv(timeoutMs = 8000): Promise<ShellEnv> {
  const started = Date.now();
  if (platform === "win32") return { env: { ...process.env }, shell: null, ms: 0, noise: false, error: null };
  const shell = process.env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const script = `printf '%s' '${BEGIN}'; env -0; printf '%s' '${END}'`;
  const tryFlags = (flags: string[]) =>
    new Promise<{ env: NodeJS.ProcessEnv | null; noise: boolean; error: string | null }>((resolve) => {
      try {
        const child = execFile(shell, [...flags, script], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", env: process.env }, (err, stdout) => {
          const b = stdout.indexOf(BEGIN);
          const e = stdout.lastIndexOf(END);
          if (b < 0 || e < 0 || e < b) {
            resolve({ env: null, noise: stdout.length > 0, error: err ? String(err.message) : "marker missing" });
            return;
          }
          const env: NodeJS.ProcessEnv = {};
          for (const entry of stdout.slice(b + BEGIN.length, e).split("\0")) {
            const eq = entry.indexOf("=");
            if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
          }
          const noise = stdout.slice(0, b).trim().length > 0 || stdout.slice(e + END.length).trim().length > 0;
          resolve({ env, noise, error: null });
        });
        child.stdin?.end();
      } catch (e) {
        resolve({ env: null, noise: false, error: e instanceof Error ? e.message : String(e) });
      }
    });
  let res = await tryFlags(["-l", "-i", "-c"]);
  if (!res.env) res = await tryFlags(["-l", "-c"]);
  return { env: res.env ?? { ...process.env }, shell, ms: Date.now() - started, noise: res.noise, error: res.env ? null : res.error };
}

function commonLocations(): string[] {
  const home = homedir();
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [join(appData, "npm", "codex.cmd"), join(local, "Programs", "codex", "codex.exe"), join(home, ".codex", "bin", "codex.exe")];
  }
  return [join(home, ".local", "bin", "codex"), join(home, ".codex", "bin", "codex"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/usr/bin/codex", join(home, ".npm-global", "bin", "codex"), join(home, ".bun", "bin", "codex")];
}

/** Every `codex` on the login PATH and in the usual places, without duplicates. */
export function findAllCodex(env: NodeJS.ProcessEnv): string[] {
  const sep = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!existsSync(p)) return;
    let key = p;
    try {
      key = realpathSync(p);
    } catch {
      /* keep p */
    }
    if (seen.has(key)) return;
    seen.add(key);
    found.push(p);
  };
  for (const dir of (env.PATH ?? env.Path ?? "").split(sep)) {
    if (dir) for (const n of names) add(join(dir, n));
  }
  for (const p of commonLocations()) add(p);
  return found;
}

const TRIPLES: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
};

export interface Launch {
  /** What to start (the native binary whenever it can be found). */
  command: string;
  /** Arguments before "app-server" (e.g. the script path when node runs the JS launcher). */
  prefix: string[];
  /** Variables the npm launcher would set. */
  env: Record<string, string>;
  how: "native" | "npm-native" | "node-script";
}

/**
 * npm installs `codex` as a JS launcher (and `codex.cmd` on Windows) that only finds and starts a
 * native binary. Starting that binary directly needs neither a shell nor node on the PATH (spec 3.5).
 */
export function resolveLaunch(found: string, env: NodeJS.ProcessEnv = process.env): Launch {
  let real = found;
  try {
    real = realpathSync(found);
  } catch {
    /* keep */
  }
  const isCmd = platform === "win32" && /\.(?:cmd|bat)$/i.test(found);
  const isJs = /\.m?js$/i.test(real);
  if (!isCmd && !isJs) return { command: found, prefix: [], env: {}, how: "native" };
  const pkgRoot = isCmd ? join(dirname(found), "node_modules", "@openai", "codex") : dirname(dirname(real));
  const triple = TRIPLES[`${platform}-${process.arch}`];
  const exe = platform === "win32" ? "codex.exe" : "codex";
  if (triple) {
    const plat = `codex-${platform}-${process.arch}`;
    const candidates = [
      join(pkgRoot, "node_modules", "@openai", plat, "vendor", triple, "bin", exe),
      join(dirname(pkgRoot), plat, "vendor", triple, "bin", exe),
      join(pkgRoot, "vendor", triple, "bin", exe),
    ];
    for (const c of candidates) {
      if (existsSync(c)) {
        let root = pkgRoot;
        try {
          root = realpathSync(pkgRoot);
        } catch {
          /* keep */
        }
        return { command: c, prefix: [], env: { CODEX_MANAGED_PACKAGE_ROOT: root, CODEX_MANAGED_BY_NPM: "1" }, how: "npm-native" };
      }
    }
  }
  const script = isCmd ? join(pkgRoot, "bin", "codex.js") : real;
  const node = findOnPath(platform === "win32" ? "node.exe" : "node", env);
  return { command: node ?? "node", prefix: [script], env: {}, how: "node-script" };
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of (env.PATH ?? env.Path ?? "").split(sep)) {
    if (!dir) continue;
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

export function codexVersion(launch: Launch, env: NodeJS.ProcessEnv): Promise<{ version: string | null; raw: string; error: string | null }> {
  return new Promise((resolve) => {
    try {
      execFile(launch.command, [...launch.prefix, "--version"], { timeout: 15000, env: { ...env, ...launch.env }, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
        const raw = `${stdout}${stderr}`.trim();
        const m = /(\d+\.\d+\.\d+)/.exec(raw);
        resolve({ version: m ? m[1] : null, raw, error: err ? err.message : null });
      });
    } catch (e) {
      resolve({ version: null, raw: "", error: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** -1, 0, 1. Missing parts count as 0; pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const part = (s: string) => Number.parseInt(/^\s*(\d+)/.exec(s)?.[1] ?? "0", 10);
  const pa = a.split(".").map(part);
  const pb = b.split(".").map(part);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Stop a child and everything it started (SIGTERM, then SIGKILL; taskkill /T on Windows). */
export function killTree(child: ChildProcess, graceMs = 3000): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => void 0);
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* gone */
    }
  }
  const timer: unknown = window.setTimeout(() => {
    try {
      process.kill(-pid, 0);
      process.kill(-pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }, graceMs);
  // under Node (the tests) the timer is an object that must not keep the process alive; in Obsidian it is a number
  (timer as { unref?: () => void }).unref?.();
}

const SENSITIVE_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION/i;
const TRIVIAL_VALUES = new Set(["true", "false", "null", "none", "default", "user", "yes", "no"]);

/** Replace values of secret-looking variables in text (longest first). */
export function redactEnv(text: string, env: NodeJS.ProcessEnv): string {
  const pairs = Object.entries(env)
    .filter(([k, v]) => !!v && v.length >= 6 && !TRIVIAL_VALUES.has(v.toLowerCase()) && SENSITIVE_KEY_RE.test(k))
    .sort((a, b) => (b[1] as string).length - (a[1] as string).length) as Array<[string, string]>;
  let out = text;
  for (const [k, v] of pairs) out = out.split(v).join(`［${k}］`);
  return out;
}

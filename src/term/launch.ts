/** The command line of the interactive screen (spec 13.4, 13.5). Pure: no processes, no files. */
import { planCli, toToml } from "../core/commands";

export interface InteractivePlan {
  /** The note's thread to resume; null starts a new session. */
  thread: string | null;
  /** Flags typed by the user ("--model x --search"), already split into words. */
  flags: readonly string[];
  /** The first instruction, sent as the session starts ("" for none). */
  prompt: string;
  /** threadConfig(): the note's permission profile and its companions. null when the user chose a sandbox. */
  config: Record<string, unknown> | null;
  approvalPolicy: "on-request" | "never";
}

/** Above these, the profile does not fit on a command line (13.5; Windows' limit is lower). */
export const MAX_CONFIG_CHARS = process.platform === "win32" ? 30000 : 256000;

/** Whether the typed flags choose the sandbox or approvals themselves (then the note's profile is not passed). */
export function choosesSandbox(flags: readonly string[]): boolean {
  return planCli(["resume", ...flags]).ownSandbox;
}

/**
 * The arguments after the codex program:
 *   resume [--no-daemon] [-c …] [flags] -- <thread> [prompt]
 *   [--no-daemon] [-c …] [flags] [-- prompt]
 * "--" keeps a prompt that starts with "-" or names a sub-command from being read as either.
 */
export function interactiveArgs(p: InteractivePlan): { args: string[]; configChars: number } {
  const own = new Set(p.flags.map((f) => f.split("=")[0]));
  const config: string[] = [];
  if (p.config) {
    for (const [k, v] of Object.entries(p.config)) config.push("-c", `${k}=${toToml(v)}`);
    if (!own.has("-a") && !own.has("--ask-for-approval")) config.push("-c", `approval_policy=${toToml(p.approvalPolicy)}`);
  }
  // without it, Codex connects to a background server that outlives the screen (13.4)
  const daemon = own.has("--remote") || own.has("--no-daemon") ? [] : ["--no-daemon"];
  const head = [...(p.thread ? ["resume"] : []), ...daemon, ...config, ...p.flags];
  const tail = p.thread ? ["--", p.thread, ...(p.prompt ? [p.prompt] : [])] : p.prompt ? ["--", p.prompt] : [];
  return { args: [...head, ...tail], configChars: config.reduce((n, s) => n + s.length + 1, 0) };
}

/** Which "/codex …" lines open the screen linked to the note (13.4): no command word, only flags. */
export function linkedCliArgs(argv: readonly string[]): { flags: string[]; prompt: string } | null {
  const plan = planCli(argv);
  if (!plan.needsTerminal || plan.path !== "") return null;
  // "codex [flags] [prompt]": the words after the flags (and their values) are the prompt
  const flags: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i];
    if (w === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (w.startsWith("-") && words.length === 0) {
      flags.push(w);
      if (!w.includes("=") && takesValueWord(w) && i + 1 < argv.length) flags.push(argv[++i]);
    } else words.push(w);
  }
  return { flags, prompt: words.join(" ") };
}

function takesValueWord(w: string): boolean {
  // a flag that takes a value makes planCli read the next word as that value; asking it is the simplest check
  const asFlag = planCli([w, "x", "exec"]).path;
  return asFlag === "exec";
}

/**
 * "/codex resume …", "/codex fork …" as typed, plus "--no-daemon" so that nothing outlives the screen
 * (13.4). "agents" and "cloud" are left as typed: they are Codex's tools for its background sessions.
 */
export function plainArgs(argv: readonly string[]): string[] {
  const path = planCli(argv).path;
  if (path !== "resume" && path !== "fork") return [...argv];
  if (argv.includes("--remote") || argv.some((a) => a.startsWith("--remote=")) || argv.includes("--no-daemon")) return [...argv];
  const dd = argv.indexOf("--");
  return dd < 0 ? [...argv, "--no-daemon"] : [...argv.slice(0, dd), "--no-daemon", ...argv.slice(dd)];
}

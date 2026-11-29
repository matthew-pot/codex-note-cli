// Bundles each test file with esbuild ("obsidian" is replaced by a small fake) and runs node --test.
import esbuild from "esbuild";
import { readdirSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";

const which = process.argv[2] ?? "unit";
const dir = join("test", which);
const out = join(".test-out", which);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const files = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
await esbuild.build({
  entryPoints: files.map((f) => join(dir, f)),
  bundle: true,
  loader: { ".py": "text" },
  platform: "node",
  format: "cjs",
  target: "node22",
  outdir: out,
  outExtension: { ".js": ".cjs" },
  alias: { obsidian: "./test/fakes/obsidian.ts", "@codemirror/state": "./test/fakes/codemirror.ts", "@codemirror/view": "./test/fakes/codemirror.ts" },
  external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  logLevel: "warning",
});
const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...files.map((f) => join(out, f.replace(/\.ts$/, ".cjs")))], { stdio: "inherit" });
process.exit(r.status ?? 1);

import esbuild from "esbuild";
import { builtinModules } from "node:module";
const prod = process.argv[2] === "production";
const banner = "/*! Codex Note CLI - Copyright (c) 2026 Matthew. Released under the MIT License (see LICENSE). */";
await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  loader: { ".py": "text" },
  format: "cjs",
  platform: "node",
  target: "es2022",
  charset: "utf8",
  outfile: "main.js",
  banner: { js: banner },
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  sourcemap: prod ? false : "inline",
  minify: false,
  treeShaking: true,
  logLevel: "info",
  // keeps the licence comments of bundled libraries (xterm.js) in main.js
  legalComments: "eof",
  // xterm.js ships a smaller ES module build
  mainFields: ["module", "main"],
});

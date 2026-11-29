/**
 * Output sanitising (spec 7.5). Carried over from Claude Note CLI 0.5.1. The callout escape also
 * covers Claude Note CLI's own identifiers (ncli), so a reply cannot fake that plugin's records either.
 */
import { FenceBlock, scanTopLevelFences, splitLines } from "./fence";
import { CodeSpan, codeSpans, codeSpansIn, toSafeCodeSpan, EVALUATED_INLINE_RE } from "./inline";
import { t } from "../i18n";
export const EXEC_CODE_PLUGINS: Record<string, string[]> = {
  "execute-code": [
    "js",
    "javascript",
    "ts",
    "typescript",
    "py",
    "python",
    "sh",
    "bash",
    "zsh",
    "fish",
    "shell",
    "powershell",
    "ps1",
    "cmd",
    "bat",
    "r",
    "rb",
    "ruby",
    "php",
    "pl",
    "perl",
    "lua",
    "c",
    "cpp",
    "cxx",
    "cs",
    "csharp",
    "java",
    "kotlin",
    "kt",
    "scala",
    "swift",
    "go",
    "rust",
    "rs",
    "dart",
    "hs",
    "haskell",
    "ocaml",
    "ml",
    "fsharp",
    "clojure",
    "lisp",
    "scheme",
    "sql",
    "groovy",
    "julia",
    "prolog",
    "octave"
  ],
  jupyter: ["py", "python"],
  "obsidian-jupyter": ["py", "python"],
  customjs: ["js", "javascript"]
};
export const KNOWN_LANGS = new Set([
  "text",
  "txt",
  "plain",
  "plaintext",
  "ts",
  "typescript",
  "tsx",
  "js",
  "javascript",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "py",
  "python",
  "rb",
  "ruby",
  "php",
  "pl",
  "perl",
  "lua",
  "r",
  "sh",
  "bash",
  "zsh",
  "fish",
  "shell",
  "console",
  "shellsession",
  "powershell",
  "ps1",
  "bat",
  "cmd",
  "html",
  "xml",
  "svg",
  "css",
  "scss",
  "sass",
  "less",
  "sql",
  "graphql",
  "gql",
  "yaml",
  "yml",
  "toml",
  "ini",
  "env",
  "properties",
  "diff",
  "patch",
  "md",
  "markdown",
  "c",
  "h",
  "cpp",
  "cc",
  "hpp",
  "cxx",
  "cs",
  "csharp",
  "java",
  "kotlin",
  "kt",
  "scala",
  "swift",
  "objc",
  "go",
  "rust",
  "rs",
  "zig",
  "dart",
  "elixir",
  "ex",
  "erlang",
  "haskell",
  "hs",
  "ocaml",
  "ml",
  "fsharp",
  "clojure",
  "lisp",
  "scheme",
  "nix",
  "vue",
  "svelte",
  "astro",
  "dockerfile",
  "docker",
  "makefile",
  "make",
  "cmake",
  "gradle",
  "groovy",
  "hcl",
  "terraform",
  "tf",
  "latex",
  "tex",
  "csv",
  "tsv",
  "log",
  "http",
  "proto",
  "protobuf",
  "asm",
  "wasm",
  "vb",
  "vba"
]);
export const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"]);
export const BARE_DANGEROUS_RE = /^(?:(?:obsidian|file):|(?:javascript|vbscript|data|app):(?=\S))/i;
export interface SanitizeOptions {
  blockedLangs?: ReadonlySet<string>;
  allowMermaid?: boolean;
}
export function escapePunct(s2: string): string {
  return s2.replace(/[\\`*_{}[\]()#+\-.!<>|~=$%&]/g, "\\$&");
}
export function decodeEntities(s2: string): string {
  return s2.replace(/&#[xX]([0-9a-fA-F]+);?/g, (m3: string, h4: string) => fromCp(Number.parseInt(h4, 16), m3)).replace(/&#([0-9]+);?/g, (m3: string, d3: string) => fromCp(Number.parseInt(d3, 10), m3)).replace(/&colon;/gi, ":").replace(/&tab;/gi, "	").replace(/&newline;/gi, "\n");
}
export function fromCp(cp2: number, fallback: string): string {
  return Number.isFinite(cp2) && cp2 >= 0 && cp2 <= 1114111 ? String.fromCodePoint(cp2) : fallback;
}
export function schemeOf(dest: string): string | null {
  // eslint-disable-next-line no-control-regex -- control characters are removed on purpose before the scheme is read
  const d3 = decodeEntities(dest).replace(/[\u0000-\u0020\u007f]+/g, "");
  const m3 = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(d3);
  return m3 ? m3[1].toLowerCase() : null;
}
export function isAllowedDestination(dest: string): boolean {
  if (dest.includes("`")) return false;
  if (/&[A-Za-z][A-Za-z0-9]*;/.test(dest.replace(/&(?:colon|tab|newline|amp);/gi, ""))) return false;
  const s2 = schemeOf(dest);
  if (s2 === null) return true;
  return ALLOWED_SCHEMES.has(s2);
}
export function sanitizeResponse(markdown: string, opts: SanitizeOptions = {}): { text: string; closedFence: boolean; changedLangs: string[] } {
  const lines = splitLines(markdown);
  const fences = scanTopLevelFences(lines, { lenientClose: true });
  const out: string[] = [];
  const changedLangs: string[] = [];
  let closedFence = false;
  let cursor = 0;
  const flushText = (from: number, to4: number) => {
    if (to4 <= from) return;
    out.push(...sanitizeText(lines.slice(from, to4).join("\n")).split("\n"));
  };
  for (const f3 of fences) {
    flushText(cursor, f3.startLine);
    const r2 = rewriteFence(lines, f3, opts);
    if (r2.changedFrom) changedLangs.push(r2.changedFrom);
    if (r2.addedClose) closedFence = true;
    out.push(...r2.lines);
    cursor = f3.endLine + 1;
  }
  flushText(cursor, lines.length);
  return { text: out.join("\n"), closedFence, changedLangs };
}
export function rewriteFence(lines: readonly string[], f3: FenceBlock, opts: SanitizeOptions): { lines: string[]; changedFrom: string | null; addedClose: boolean } {
  const run = f3.fenceChar.repeat(f3.fenceLen);
  const lang = f3.lang;
  let newLang = lang;
  let changedFrom: string | null = null;
  if (lang !== "") {
    const lower = lang.toLowerCase();
    const blocked = opts.blockedLangs?.has(lower) === true;
    const ok = !blocked && (KNOWN_LANGS.has(lower) || lower === "mermaid" && opts.allowMermaid === true);
    if (!ok) {
      newLang = "text";
      changedFrom = lang;
    }
  }
  const result: string[] = [];
  if (changedFrom) result.push(t("origLang", { lang: inlineLiteral(changedFrom) }));
  result.push(run + newLang);
  const contentEnd = f3.closed ? f3.endLine - 1 : f3.endLine;
  for (let k5 = f3.startLine + 1; k5 <= contentEnd; k5++) result.push(lines[k5]);
  let addedClose = false;
  if (f3.closed) result.push(f3.fenceChar.repeat(Math.max(f3.fenceLen, /[`~]{3,}/.exec(lines[f3.endLine])?.[0].length ?? f3.fenceLen)));
  else {
    result.push(run);
    addedClose = true;
  }
  return { lines: result, changedFrom, addedClose };
}
export function perLineSpans(text: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let start = 0;
  for (; ; ) {
    const nl3 = text.indexOf("\n", start);
    const end = nl3 < 0 ? text.length : nl3;
    spans.push(...codeSpansIn(text, start, end));
    if (nl3 < 0) break;
    start = nl3 + 1;
  }
  return spans;
}
export function trustedSpans(text: string): CodeSpan[] {
  const para = codeSpans(text);
  const line = new Set(perLineSpans(text).map((s2) => `${s2.start}:${s2.end}`));
  return para.filter((s2) => {
    if (!line.has(`${s2.start}:${s2.end}`)) return false;
    const inner = text.slice(s2.start + s2.ticks, s2.end - s2.ticks);
    if (inner.includes("\n")) return false;
    if (EVALUATED_INLINE_RE.test(inner)) return false;
    const lineStart = text.lastIndexOf("\n", s2.start - 1) + 1;
    const before = text.slice(lineStart, s2.start);
    const lastOpen = before.lastIndexOf("](");
    if (lastOpen >= 0 && !before.slice(lastOpen).includes(")")) return false;
    if (/^(?: {0,3}>[ \t]?)* {0,3}\[[^\]]*\]:/.test(before)) return false;
    return true;
  });
}
export function sanitizeText(raw: string): string {
  const text = raw.replace(/\r\n?/g, "\n");
  const spans = trustedSpans(text);
  let out = "";
  let pos = 0;
  for (const s2 of spans) {
    out = joinPieces(out, transformRegion(text, pos, s2.start));
    out = joinPieces(out, text.slice(s2.start, s2.end).replace(/[\u2028\u2029]/g, " "));
    pos = s2.end;
  }
  return joinPieces(out, transformRegion(text, pos, text.length));
}
export const ZWSP = "\u200B";
export function joinPieces(a2: string, b3: string): string {
  if (b3.startsWith("`")) {
    if (a2.endsWith("`")) return a2 + ZWSP + b3;
    const lastToken = /\S*$/.exec(a2)![0];
    if (/:\/\/|www\.|@/i.test(lastToken)) return a2 + " " + b3;
  }
  return a2 + b3;
}
export function atLineStart(text: string, i2: number): boolean {
  const lineStart = text.lastIndexOf("\n", i2 - 1) + 1;
  return /^(?: {0,3}>[ \t]?)* {0,3}$/.test(text.slice(lineStart, i2));
}
export const ENTITY: Record<string, string> = { "`": "&#96;", "<": "&lt;", "!": "&#33;" };
export const AUTOLINK_RE = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}):([^\s<>`]*)>/;
export const EMAIL_AUTOLINK_RE = /^<[a-zA-Z0-9.!#$%&'*+/=?^_{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/;
export const SAFE_DEST_RE = /^[^\s<>`[\]!\\]+$/;
export const REF_DEF_RE = /^\[([^\]\n]+)\]:[ \t]*(?:\n(?: {0,3}>[ \t]?)*[ \t]*)?(<[^>\n]*>|\S+)/;
export function transformRegion(text: string, from: number, to4: number): string {
  let out = "";
  const code = (content: string) => {
    out = joinPieces(out, toSafeCodeSpan(content));
  };
  let i2 = from;
  while (i2 < to4) {
    const c2 = text[i2];
    const rest = text.slice(i2, to4);
    if (c2 === "\\") {
      const next = text[i2 + 1];
      if (i2 + 1 < to4 && next !== void 0 && next in ENTITY) {
        out += ENTITY[next];
      } else {
        out += text.slice(i2, Math.min(i2 + 2, to4));
      }
      i2 += 2;
      continue;
    }
    if (c2 === "`") {
      out += ENTITY["`"];
      i2++;
      continue;
    }
    if (c2 === "<") {
      const auto = AUTOLINK_RE.exec(rest);
      if (auto) {
        const scheme = auto[1].toLowerCase();
        if (ALLOWED_SCHEMES.has(scheme) && isAllowedDestination(auto[0].slice(1, -1))) out += auto[0];
        else code(auto[0].slice(1, -1));
        i2 += auto[0].length;
        continue;
      }
      const email2 = EMAIL_AUTOLINK_RE.exec(rest);
      if (email2) {
        out += email2[0];
        i2 += email2[0].length;
        continue;
      }
      out += ENTITY["<"];
      i2++;
      continue;
    }
    if (c2 === "!") {
      let n2 = 0;
      while (i2 + n2 < to4 && text[i2 + n2] === "!") n2++;
      if (text[i2 + n2] === "[") {
        out += ENTITY["!"].repeat(n2 - 1);
        i2 += n2;
        continue;
      }
    }
    if (c2 === "[") {
      if (/^\[!(?:cx|n)cli/i.test(rest)) {
        out += "\\[";
        i2++;
        continue;
      }
      if (atLineStart(text, i2)) {
        const def = REF_DEF_RE.exec(rest);
        if (def) {
          let dest = def[2];
          if (dest.startsWith("<") && dest.endsWith(">")) dest = dest.slice(1, -1);
          if (!isAllowedDestination(dest)) {
            out += "\\[" + escapePunct(def[1]) + "\\]: ";
            code(dest);
            i2 += def[0].length;
            continue;
          }
        }
      }
    }
    if (c2 === "]" && text[i2 + 1] === "(") {
      let k5 = i2 + 2;
      let ws4 = "";
      while (k5 < to4 && (text[k5] === " " || text[k5] === "	")) ws4 += text[k5++];
      let dest = "";
      let raw = "";
      if (text[k5] === "<") {
        const close = text.indexOf(">", k5);
        const nl3 = text.indexOf("\n", k5);
        if (close > 0 && close < to4 && (nl3 < 0 || close < nl3)) {
          raw = text.slice(k5, close + 1);
          dest = raw.slice(1, -1);
        }
      } else {
        let e2 = k5;
        let depth = 0;
        while (e2 < to4) {
          const ch = text[e2];
          if (ch === "\\") {
            e2 += 2;
            continue;
          }
          // eslint-disable-next-line no-control-regex -- a link destination ends at a control character, as in CommonMark
          if (/[\s\u0000-\u001f]/.test(ch)) break;
          if (ch === "(") depth++;
          else if (ch === ")") {
            if (depth === 0) break;
            depth--;
          }
          e2++;
        }
        e2 = Math.min(e2, to4);
        raw = text.slice(k5, e2);
        dest = raw;
      }
      if (raw.length > 0) {
        const bare = dest.replace(/ /g, "%20");
        if (isAllowedDestination(dest) && SAFE_DEST_RE.test(bare)) {
          out += "](" + ws4 + bare;
        } else {
          out += "]\\(" + ws4;
          code(dest);
        }
        i2 = k5 + raw.length;
        continue;
      }
    }
    if (c2 === "~" && text.startsWith("~~~", i2) && (atLineStart(text, i2) || /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", i2 - 1) + 1, i2)))) {
      out += "&#126;";
      i2++;
      continue;
    }
    if (c2 === "%" && text[i2 + 1] === "%") {
      out += "&#37;&#37;";
      i2 += 2;
      continue;
    }
    if (/[ofjvdaOFJVDA]/.test(c2) && BARE_DANGEROUS_RE.test(rest)) {
      const prev = i2 > 0 ? text[i2 - 1] : " ";
      if (!/[A-Za-z0-9]/.test(prev)) {
        let e2 = i2;
        while (e2 < to4 && !/[\s<>)\]]/.test(text[e2])) e2++;
        code(text.slice(i2, e2));
        i2 = e2;
        continue;
      }
    }
    out += c2;
    i2++;
  }
  return out;
}
export function inlineLiteral(s2: string): string {
  return toSafeCodeSpan(s2);
}

const t = (k, v) => k; const useWidePunct = () => false; const inlineLiteral = (s) => "`" + s + "`";
var OPEN_RE = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/;
function parseOpenFence(line) {
  const m3 = OPEN_RE.exec(line);
  if (!m3) return null;
  const indent = m3[1].length;
  const run = m3[2];
  const rest = m3[3];
  const char = run[0];
  if (char === "`" && rest.includes("`")) return null;
  return { indent, char, len: run.length, info: rest.trim() };
}
function isCloseFenceLenient(line, char, len) {
  const m3 = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m3 && m3[1][0] === char && m3[1].length >= len;
}
function isCloseFence(line, char, len) {
  const m3 = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m3) return false;
  const run = m3[2];
  return run[0] === char && run.length >= len;
}
function isQuoteLine(line) {
  return /^ {0,3}>/.test(line);
}
function splitLines(text) {
  return text.replace(/\r\n?/g, "\n").split("\n");
}
function scanTopLevelFences(lines, opts = {}) {
  const closes = opts.lenientClose ? isCloseFenceLenient : isCloseFence;
  const blocks = [];
  let i2 = 0;
  while (i2 < lines.length) {
    const line = lines[i2];
    if (isQuoteLine(line)) {
      i2++;
      continue;
    }
    const open2 = parseOpenFence(line);
    if (!open2) {
      i2++;
      continue;
    }
    let j4 = i2 + 1;
    let closed = false;
    while (j4 < lines.length) {
      if (closes(lines[j4], open2.char, open2.len)) {
        closed = true;
        break;
      }
      j4++;
    }
    const endLine = closed ? j4 : lines.length - 1;
    blocks.push({
      startLine: i2,
      endLine,
      fenceChar: open2.char,
      fenceLen: open2.len,
      indent: open2.indent,
      info: open2.info,
      lang: open2.info.split(/\s+/)[0] ?? "",
      closed
    });
    i2 = endLine + 1;
  }
  return blocks;
}
function fenceMask(lines) {
  const mask = new Array(lines.length).fill(false);
  for (const b3 of scanTopLevelFences(lines)) {
    for (let k5 = b3.startLine; k5 <= b3.endLine; k5++) mask[k5] = true;
  }
  return mask;
}
var STANDALONE = /* @__PURE__ */ new Set(["cwd", "summary", "fork", "undo"]);
function innerFenceMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let i2 = 0;
  while (i2 < lines.length) {
    const open2 = parseOpenFence(lines[i2]);
    if (!open2) {
      i2++;
      continue;
    }
    let j4 = i2 + 1;
    while (j4 < lines.length && !isCloseFence(lines[j4], open2.char, open2.len)) j4++;
    const end = Math.min(j4, lines.length - 1);
    for (let k5 = i2; k5 <= end; k5++) mask[k5] = true;
    i2 = end + 1;
  }
  return mask;
}
var LINK_RE = /(!?)\[\[([^\[\]\n]+?)\]\]/g;
function parseLinkInner(inner, embed) {
  const raw = inner.split("|")[0].trim();
  const hashAt = raw.indexOf("#");
  const target = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).trim();
  let heading = null;
  let blockId = null;
  if (hashAt >= 0) {
    const sub = raw.slice(hashAt + 1).trim();
    if (sub.startsWith("^")) blockId = sub.slice(1);
    else if (sub.length > 0) heading = sub;
  }
  return { raw, target, heading, blockId, embed };
}
function extractLinks(maskedText) {
  const links = [];
  for (const m3 of maskedText.matchAll(LINK_RE)) {
    links.push(parseLinkInner(m3[2], m3[1] === "!"));
  }
  return links;
}
function parseInput(content) {
  const lines = splitLines(content);
  if (lines.every((l2) => l2.trim() === "")) return { kind: "empty" };
  const inFence2 = innerFenceMask(lines);
  const nonBlank = lines.map((l2, i2) => ({ l: l2, i: i2 })).filter((x2) => x2.l.trim() !== "");
  const colonLines = nonBlank.filter((x2) => !inFence2[x2.i] && /^:[a-z]+(\s|$)/.test(x2.l));
  for (const { l: l2 } of colonLines) {
    const name = /^:([a-z]+)/.exec(l2)[1];
    if (!STANDALONE.has(name)) continue;
    if (nonBlank.length !== 1) return { kind: "misplacedCommand", name };
    const arg = l2.slice(name.length + 1).trim();
    switch (name) {
      case "cwd":
        if (arg.length === 0) return { kind: "misplacedCommand", name };
        return { kind: "command", command: { name: "cwd", arg } };
      case "summary":
        if (arg.length > 0) return { kind: "misplacedCommand", name };
        return { kind: "command", command: { name: "summary" } };
      case "undo":
        if (arg.length > 0) return { kind: "misplacedCommand", name };
        return { kind: "command", command: { name: "undo" } };
      case "fork": {
        if (arg.length === 0) return { kind: "command", command: { name: "fork", turn: null } };
        const n2 = Number(arg);
        if (!Number.isInteger(n2) || n2 < 1) return { kind: "misplacedCommand", name };
        return { kind: "command", command: { name: "fork", turn: n2 } };
      }
    }
  }
  const first = nonBlank[0];
  let slash = null;
  if (first.i === lines.findIndex((l2) => l2.trim() !== "") && !inFence2[first.i] && /^\/[^\s/]/.test(first.l)) {
    slash = /^\/(\S+)/.exec(first.l)[1];
    if (slash === "clear") return { kind: "blockedSlash", name: "clear" };
  }
  const shellLines = [];
  const fullEmbeds = [];
  const warnings = [];
  const kept = [];
  lines.forEach((line, i2) => {
    if (inFence2[i2]) {
      kept.push(line);
      return;
    }
    if (line.startsWith("!") && !/^!\[\[|^!\[[^\]\n]*\]\(/.test(line)) {
      const cmd = line.slice(1).trim();
      if (cmd.length > 0) shellLines.push(cmd);
      else warnings.push(t("emptyBang"));
      return;
    }
    const full = /^:full(?:\s+(.*))?$/.exec(line);
    if (full) {
      const links2 = extractLinks(maskInlineCode(full[1] ?? ""));
      if (links2.length === 0) warnings.push(t("fullNeedsLink"));
      for (const l2 of links2) fullEmbeds.push({ ...l2, embed: true });
      return;
    }
    if (/^\\[!:/]/.test(line)) {
      kept.push(line.slice(1));
      return;
    }
    kept.push(line);
  });
  const keptMaskFence = innerFenceMask(kept);
  const linkSource = kept.map((l2, i2) => keptMaskFence[i2] ? "" : l2).join("\n");
  const links = extractLinks(maskInlineCode(linkSource));
  const text = kept.join("\n").replace(/^\n+|\n+$/g, "");
  if (text.trim() === "" && shellLines.length === 0 && fullEmbeds.length === 0) return { kind: "empty" };
  return { kind: "prompt", slash, shellLines, text, links, fullEmbeds, warnings };
}
/**
 * 入力ブロックの中身のうち、実行時にリンクとして扱う [[ ]]・![[ ]] の位置（中身の先頭からの文字位置）。
 * parseInput と同じく、中のコードブロック・インラインコード・! 行（シェル行）の中は除く
 */
function inputLinkRanges(content) {
  const lines = content.split("\n");
  const fence = innerFenceMask(lines);
  const source = lines.map((l2, i2) => fence[i2] || l2.startsWith("!") && !/^!\[\[|^!\[[^\]\n]*\]\(/.test(l2) ? " ".repeat(l2.length) : l2).join("\n");
  const out = [];
  for (const m3 of maskInlineCode(source).matchAll(LINK_RE)) {
    out.push({ from: m3.index, to: m3.index + m3[0].length, ...parseLinkInner(m3[2], m3[1] === "!") });
  }
  return out;
}
/** rewrite(link) が新しい宛先を返したリンクだけ、宛先の部分（見出し・別名は残す）を書き換える。変更がなければ null */
function relinkInputContent(content, rewrite) {
  let out = "";
  let pos = 0;
  let changed = false;
  for (const r2 of inputLinkRanges(content)) {
    const target = r2.target ? rewrite(r2) : null;
    if (!target) continue;
    const seg = content.slice(r2.from, r2.to);
    const open2 = seg.startsWith("!") ? 3 : 2;
    const inner = seg.slice(open2, -2);
    const at3 = inner.indexOf(r2.target);
    if (at3 < 0) continue;
    out += content.slice(pos, r2.from) + seg.slice(0, open2) + inner.slice(0, at3) + target + inner.slice(at3 + r2.target.length) + "]]";
    pos = r2.to;
    changed = true;
  }
  return changed ? out + content.slice(pos) : null;
}
/** まだ送っていない入力ブロック（実行対象、または書きかけ）。実行中なら null */
function pendingInputBlock(lines) {
  if (hasRunningTurn(lines)) return null;
  const boundary = findFinalBoundary(lines);
  const b3 = findExecutableInput(lines) ?? findInputBlocks(lines).filter((x2) => !x2.closed && x2.startLine > boundary).pop() ?? null;
  return b3 && b3.startLine > boundary ? b3 : null;
}
var STATES = ["running", "done", "aborted", "error"];
var MARKER_LINE_RE = /^ {0,3}>\s?<!-- ncli:(.*?) -->\s*$/;
function parseMarkerLine(line) {
  const m3 = MARKER_LINE_RE.exec(line);
  if (!m3) return null;
  const fields = /* @__PURE__ */ new Map();
  for (const part of m3[1].trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    fields.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const turn = Number(fields.get("turn"));
  const state = fields.get("state");
  if (!Number.isInteger(turn) || turn < 1 || !state || !STATES.includes(state)) return null;
  const opt = (k5) => {
    const v4 = fields.get(k5);
    return v4 === void 0 || v4 === "-" || v4 === "" ? null : v4;
  };
  return { turn, state, uid: opt("uid"), aid: opt("aid"), hash: opt("hash") };
}
function safeToken(v4) {
  if (!v4) return "-";
  return /^[A-Za-z0-9-]{1,80}$/.test(v4) ? v4 : "-";
}
function formatMarkerLine(m3) {
  return `> <!-- ncli:turn=${m3.turn} state=${m3.state} uid=${safeToken(m3.uid)} aid=${safeToken(m3.aid)} hash=${safeToken(m3.hash)} -->`;
}
function hashBody(bodyLines) {
  const lines = bodyLines.map((l2) => l2.replace(/\r$/, ""));
  while (lines.length > 0 && /^\s*>?\s*$/.test(lines[lines.length - 1])) lines.pop();
  const text = lines.join("\n");
  return (0, import_node_crypto.createHash)("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}
var INPUT_LANG = "ncli";
var OUTPUT_CALLOUT = "ncli-out";
var TOOL_CALLOUT = "ncli-tool";
var OUTPUT_HEADER_RE = /^ {0,3}>\s?\[!ncli-out\][+-]?(?:\s|$)/;
function fenceRanges(lines) {
  return scanTopLevelFences(lines);
}
function findOutputBlocks(lines) {
  const fences = fenceRanges(lines).filter((fence) => fence.closed);
  const out = [];
  let fenceIndex = 0;
  let i2 = 0;
  while (i2 < lines.length) {
    const fence = fences[fenceIndex];
    if (fence && i2 >= fence.startLine) {
      fenceIndex++;
      i2 = Math.max(i2, fence.endLine + 1);
      continue;
    }
    const line = lines[i2];
    if (OUTPUT_HEADER_RE.test(line)) {
      const prevIsQuote = i2 > 0 && isQuoteLine(lines[i2 - 1]);
      if (!prevIsQuote) {
        let end = i2;
        while (end + 1 < lines.length && isQuoteLine(lines[end + 1])) end++;
        const ml3 = i2 + 1 <= end ? i2 + 1 : null;
        const marker = ml3 !== null ? parseMarkerLine(lines[ml3]) : null;
        out.push({ headerLine: i2, markerLine: marker ? ml3 : null, endLine: end, marker });
        i2 = end + 1;
        continue;
      }
    }
    i2++;
  }
  return out;
}
function findInputBlocks(lines) {
  return fenceRanges(lines).filter((f3) => f3.lang === INPUT_LANG).map((f3) => ({
    ...f3,
    contentStart: f3.startLine + 1,
    contentEnd: f3.closed ? f3.endLine - 1 : f3.endLine
  }));
}
var FINAL_STATES = ["done", "aborted"];
function hasRunningTurn(lines) {
  return findOutputBlocks(lines).some((o3) => o3.marker?.state === "running");
}
function findFinalBoundary(lines) {
  let boundary = -1;
  for (const o3 of findOutputBlocks(lines)) {
    if (o3.marker && FINAL_STATES.includes(o3.marker.state)) boundary = Math.max(boundary, o3.endLine);
  }
  return boundary;
}
function findExecutableInput(lines) {
  if (hasRunningTurn(lines)) return null;
  const boundary = findFinalBoundary(lines);
  const candidates2 = findInputBlocks(lines).filter((b3) => b3.startLine > boundary);
  const last = candidates2.length > 0 ? candidates2[candidates2.length - 1] : null;
  return last && last.closed ? last : null;
}
function classifyCursor(lines, cursorLine) {
  const block = findInputBlocks(lines).find((b3) => cursorLine >= b3.startLine && cursorLine <= b3.endLine);
  if (!block) return { kind: "none" };
  if (!block.closed) return { kind: "unclosed", block };
  if (hasRunningTurn(lines)) return { kind: "running", block };
  const exec = findExecutableInput(lines);
  if (exec && exec.startLine === block.startLine) return { kind: "executable", block };
  return { kind: "past", block };
}
function inputText(lines, b3) {
  if (b3.contentEnd < b3.contentStart) return "";
  return lines.slice(b3.contentStart, b3.contentEnd + 1).join("\n");
}
function outputBlockAfter(lines, input) {
  let k5 = input.endLine + 1;
  while (k5 < lines.length && lines[k5].trim() === "") k5++;
  return findOutputBlocks(lines).find((o3) => o3.headerLine === k5) ?? null;
}
function nextTurnNumber(lines) {
  let max = 0;
  for (const o3 of findOutputBlocks(lines)) if (o3.marker) max = Math.max(max, o3.marker.turn);
  return max + 1;
}
function quoteLines(text, depth = 1) {
  const prefix = "> ".repeat(depth);
  return text.replace(/\r\n?/g, "\n").split("\n").map((l2) => l2.length === 0 ? prefix.trimEnd() : prefix + l2);
}
function buildOutputBlock(spec) {
  const body = [];
  if (spec.body.length > 0) body.push(...quoteLines(spec.body));
  if (spec.toolLines && spec.toolLines.length > 0) {
    if (body.length > 0) body.push(">");
    const fold = spec.toolsOpen ? "+" : "-";
    body.push(`> > [!${TOOL_CALLOUT}]${fold} ${t("toolLog", { n: spec.toolCount ?? spec.toolLines.length })}`);
    body.push(...quoteLines(spec.toolLines.join("\n"), 2));
  }
  if (spec.footer) {
    if (body.length > 0) body.push(">");
    body.push(...quoteLines(spec.footer));
  }
  const hash = spec.state === "running" ? null : hashBody(body);
  const marker = {
    turn: spec.turn,
    state: spec.state,
    uid: spec.uid ?? null,
    aid: spec.aid ?? null,
    hash
  };
  return [`> [!${OUTPUT_CALLOUT}] Turn ${spec.turn} \xB7 ${spec.startedAt}`, formatMarkerLine(marker), ...body];
}
function emptyInputBlock() {
  return ["```" + INPUT_LANG, "", "```"];
}
function insertRunningBlock(lines, input, block) {
  const after = outputBlockAfter(lines, input);
  if (after && after.marker?.state === "error") {
    return [...lines.slice(0, after.headerLine), ...block, ...lines.slice(after.endLine + 1)];
  }
  return [...lines.slice(0, input.endLine + 1), "", ...block, ...lines.slice(input.endLine + 1)];
}
function replaceRunningBlock(lines, turn, block) {
  const target = findOutputBlocks(lines).find((o3) => o3.marker?.turn === turn && o3.marker.state === "running");
  if (!target) return null;
  return [...lines.slice(0, target.headerLine), ...block, ...lines.slice(target.endLine + 1)];
}
function ensureTrailingInput(lines) {
  if (hasRunningTurn(lines)) return [...lines];
  const boundary = findFinalBoundary(lines);
  const trailing = findExecutableInput(lines) ?? findInputBlocks(lines).filter((b3) => !b3.closed && b3.startLine > boundary).pop() ?? null;
  if (trailing && trailing.startLine > boundary) return [...lines];
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return [...trimmed, "", ...emptyInputBlock(), ""];
}
function recoverStaleRunning(lines, note) {
  let cur = [...lines];
  const recovered = [];
  for (; ; ) {
    const stale = findOutputBlocks(cur).find((o3) => o3.marker?.state === "running");
    if (!stale || stale.markerLine === null || !stale.marker) break;
    const body = cur.slice(stale.markerLine + 1, stale.endLine + 1);
    body.push(">", ...quoteLines(note));
    const marker = { ...stale.marker, state: "aborted", hash: hashBody(body) };
    cur = [...cur.slice(0, stale.markerLine), formatMarkerLine(marker), ...body, ...cur.slice(stale.endLine + 1)];
    recovered.push(stale.marker.turn);
  }
  if (recovered.length > 0) cur = ensureTrailingInput(cur);
  return { lines: cur, recovered };
}
function isOutputTampered(lines, block) {
  if (!block.marker || block.markerLine === null || block.marker.state === "running" || !block.marker.hash) return false;
  const body = lines.slice(block.markerLine + 1, block.endLine + 1);
  return hashBody(body) !== block.marker.hash;
}
var YAML_RESERVED_RE = /^(?:true|false|null|yes|no|on|off|~)$/i;
var YAML_SAFE_PLAIN_RE = /^[A-Za-z0-9_/.][A-Za-z0-9_/.+-]*$/;
function yamlScalar(v4) {
  if (v4.length > 0 && YAML_SAFE_PLAIN_RE.test(v4) && !YAML_RESERVED_RE.test(v4) && !/^[+-]?\d/.test(v4)) return v4;
  return JSON.stringify(v4);
}
function frontmatterEnd(lines) {
  if (lines[0]?.trimEnd() !== "---") return -1;
  return lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
}
function parseFrontmatter(lines) {
  const out = {};
  const end = frontmatterEnd(lines);
  for (let i2 = 1; i2 < end; i2++) {
    const line = lines[i2];
    const m3 = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m3) continue;
    let raw = m3[2].trim();
    if (raw.length >= 2 && (raw.startsWith('"') && raw.endsWith('"') || raw.startsWith("'") && raw.endsWith("'"))) {
      try {
        raw = raw.startsWith('"') ? JSON.parse(raw) : raw.slice(1, -1).replace(/''/g, "'");
      } catch {
        raw = raw.slice(1, -1);
      }
    }
    out[m3[1]] = raw;
  }
  return out;
}
function deleteFrontmatterKey(lines, key) {
  const end = frontmatterEnd(lines);
  if (end <= 0) return [...lines];
  const re5 = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`);
  return lines.filter((l2, idx) => idx === 0 || idx >= end || !re5.test(l2));
}
function stripFrontmatterLines(lines) {
  const end = frontmatterEnd(lines);
  if (end < 0) return [...lines];
  let first = end + 1;
  while (first < lines.length && lines[first].trim() === "") first++;
  return lines.slice(first);
}
function setFrontmatterKey(lines, key, value) {
  const out = [...lines];
  const line = `${key}: ${yamlScalar(value)}`;
  const end = frontmatterEnd(out);
  if (end > 0) {
    const re5 = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`);
    const at3 = out.slice(1, end).findIndex((l2) => re5.test(l2));
    if (at3 >= 0) out[at3 + 1] = line;
    else out.splice(end, 0, line);
    return out;
  }
  return ["---", line, "---", ...out];
}
function paragraphRanges(text) {
  const ranges = [];
  const re5 = /\n(?:[ \t]*\n)+/g;
  let start = 0;
  for (let m3 = re5.exec(text); m3; m3 = re5.exec(text)) {
    ranges.push([start, m3.index]);
    start = m3.index + m3[0].length;
  }
  ranges.push([start, text.length]);
  return ranges.filter(([s2, e2]) => e2 > s2);
}
function codeSpansIn(text, from, to4) {
  const spans = [];
  let i2 = from;
  while (i2 < to4) {
    const c2 = text[i2];
    if (c2 === "\\") {
      i2 += 2;
      continue;
    }
    if (c2 !== "`") {
      i2++;
      continue;
    }
    let n2 = 0;
    while (i2 + n2 < to4 && text[i2 + n2] === "`") n2++;
    let j4 = i2 + n2;
    let close = -1;
    while (j4 < to4) {
      if (text[j4] === "`") {
        let m3 = 0;
        while (j4 + m3 < to4 && text[j4 + m3] === "`") m3++;
        if (m3 === n2) {
          close = j4;
          break;
        }
        j4 += m3;
      } else j4++;
    }
    if (close < 0) {
      i2 += n2;
      continue;
    }
    spans.push({ start: i2, end: close + n2, ticks: n2 });
    i2 = close + n2;
  }
  return spans;
}
function codeSpans(text) {
  return paragraphRanges(text).flatMap(([s2, e2]) => codeSpansIn(text, s2, e2));
}
function maskInlineCode(text) {
  const spans = codeSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let pos = 0;
  for (const s2 of spans) {
    out += text.slice(pos, s2.start) + text.slice(s2.start, s2.end).replace(/[^\n]/g, " ");
    pos = s2.end;
  }
  return out + text.slice(pos);
}
function toCodeSpan(content) {
  const single = content.replace(/\r\n?|\n|\u2028|\u2029/g, " ");
  let longest = 0;
  for (const m3 of single.matchAll(/`+/g)) longest = Math.max(longest, m3[0].length);
  const fence = "`".repeat(longest + 1);
  const pad = single.startsWith("`") || single.endsWith("`") ? " " : "";
  return fence + pad + single + pad + fence;
}
var EVALUATED_INLINE_RE = /^\s*(?:\$?=|(?:INPUT|BUTTON|VIEW|META_BIND)\[|<%)/i;
function toSafeCodeSpan(content) {
  const c2 = EVALUATED_INLINE_RE.test(content) ? "\u200B" + content : content;
  return toCodeSpan(c2);
}
var FM_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
function stripFrontmatter(text, cache) {
  const fp2 = cache?.frontmatterPosition;
  if (fp2) return text.slice(fp2.end.offset).replace(/^\r?\n/, "");
  return text.replace(FM_RE, "");
}
function normHeading(h4) {
  return h4.replace(/\s+/g, " ").trim().toLowerCase();
}
function extractHeadingSection(text, headings, path) {
  if (!headings || headings.length === 0) return null;
  const want = path.split("#").map(normHeading).filter((s2) => s2.length > 0);
  if (want.length === 0) return null;
  const last = want[want.length - 1];
  for (let i2 = 0; i2 < headings.length; i2++) {
    const h4 = headings[i2];
    if (normHeading(h4.heading) !== last) continue;
    let need = want.length - 2;
    let level = h4.level;
    for (let j4 = i2 - 1; j4 >= 0 && need >= 0; j4--) {
      const a2 = headings[j4];
      if (a2.level >= level) continue;
      level = a2.level;
      if (normHeading(a2.heading) === want[need]) need--;
    }
    if (need >= 0) continue;
    let end = text.length;
    for (let j4 = i2 + 1; j4 < headings.length; j4++) {
      if (headings[j4].level <= h4.level) {
        end = headings[j4].position.start.offset;
        break;
      }
    }
    return text.slice(h4.position.start.offset, end).replace(/\s+$/, "");
  }
  return null;
}
function extractBlock(text, blocks, id4) {
  if (!blocks) return null;
  const b3 = blocks[id4.toLowerCase()] ?? blocks[id4];
  if (!b3) return null;
  const raw = text.slice(b3.position.start.offset, b3.position.end.offset);
  const esc2 = id4.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return raw.replace(new RegExp(`\\s*\\^${esc2}\\s*$`, "i"), "").replace(/\s+$/, "");
}
function parseList(text) {
  return text.split(/\r?\n/).map((l2) => l2.trim()).filter((l2) => l2.length > 0);
}
function normFolder(f3) {
  return f3.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}
function blockedByPath(relPath, cfg, env) {
  const rel = normalizePath(relPath.replace(/^\/+/, ""), env);
  for (const f3 of cfg.folders) {
    const n2 = normFolder(f3);
    if (!n2) continue;
    if (isUnder(`/${rel}`, `/${normalizePath(n2, env)}`, env)) return t("rBlockedFolderNamed", { name: n2 });
  }
  for (const p3 of cfg.patterns) {
    if (matchesPattern(rel, p3, env)) return t("rBlockedPattern", { pattern: p3.trim() });
  }
  return null;
}
function relativeToVault(abs, vaultRoot, env) {
  const a2 = normalizePath(abs, env);
  const r2 = normalizePath(vaultRoot, env);
  if (!isUnder(a2, r2, env)) return null;
  return a2.slice(r2.length).replace(/^\//, "");
}
function defaultPathEnv(platform3) {
  return { platform: platform3, caseInsensitive: platform3 !== "linux" };
}
function normalizePath(p3, env) {
  let s2 = env.platform === "win32" ? p3.replace(/\\/g, "/") : p3;
  s2 = s2.replace(/\/{2,}/g, "/");
  if (env.platform === "win32") s2 = s2.replace(/^([A-Za-z]):/, (_3, d3) => d3.toLowerCase() + ":");
  const abs = s2.startsWith("/");
  const drive = /^[a-z]:/.exec(s2)?.[0] ?? "";
  const body = drive ? s2.slice(2) : s2;
  const parts = [];
  const rooted = abs || drive !== "";
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!rooted) parts.push("..");
    } else parts.push(seg);
  }
  const joined = parts.join("/");
  if (drive) return `${drive}/${joined}`;
  return abs ? `/${joined}` : joined || ".";
}
function cmpKey(p3, env) {
  return env.caseInsensitive ? p3.toLowerCase() : p3;
}
function isUnder(child, parent, env) {
  const c2 = cmpKey(child, env);
  const p3 = cmpKey(parent, env).replace(/\/$/, "");
  return c2 === p3 || c2.startsWith(p3 + "/");
}
function escapeGlob(s2) {
  return s2.replace(/[\\*?\[\]{}!]/g, "\\$&");
}
function toRulePath(absPath, env) {
  const n2 = normalizePath(absPath, env);
  const drive = /^([a-z]):\/?([\s\S]*)$/.exec(n2);
  if (drive) return `//${drive[1]}/${escapeGlob(drive[2])}`.replace(/\/$/, "");
  return "/" + escapeGlob(n2);
}
function subpathMatches(rel, patterns) {
  const segs = rel.split("/").filter(Boolean);
  return patterns.some((pat) => {
    const ps4 = pat.split("/").filter(Boolean);
    if (segs.length < ps4.length) return false;
    return ps4.every((x2, i2) => x2 === "*" || x2 === segs[i2]);
  });
}
function denyRules(entries, env) {
  const rules = /* @__PURE__ */ new Set();
  for (const e2 of entries) {
    const base = toRulePath(e2.path, env);
    const targets = !e2.isDir ? [base] : e2.except && e2.except.length > 0 ? [base, `${base}/*`, ...(e2.ruleSubdirs ?? []).flatMap((d3) => [`${base}/${d3}`, `${base}/${d3}/**`])] : [base, `${base}/**`];
    for (const t3 of targets) {
      if (e2.ops.includes("read")) rules.add(`Read(${t3})`);
      if (e2.ops.includes("write")) rules.add(`Edit(${t3})`);
    }
  }
  return [...rules];
}
function patternDenyRules(vaultRoot, patterns, env) {
  const root = toRulePath(vaultRoot, env);
  const rules = [];
  for (const raw of patterns) {
    const p3 = raw.trim();
    if (p3 === "" || p3.startsWith("#")) continue;
    const anchored = p3.startsWith("/");
    const body = p3.replace(/^\//, "").replace(/\/$/, "");
    const rel = anchored || body.includes("/") ? body : `**/${body}`;
    const full = `${root}/${rel}`;
    rules.push(`Read(${full})`, `Edit(${full})`);
    if (p3.endsWith("/") || !/[*?]/.test(body.split("/").pop() ?? "")) {
      rules.push(`Read(${full}/**)`, `Edit(${full}/**)`);
    }
  }
  return [...new Set(rules)];
}
function matchesPattern(relPath, pattern, env) {
  const p3 = pattern.trim();
  if (p3 === "" || p3.startsWith("#")) return false;
  const dirOnlyOrPrefix = p3.endsWith("/");
  const anchored = p3.startsWith("/") || p3.replace(/\/$/, "").includes("/");
  const body = p3.replace(/^\//, "").replace(/\/$/, "");
  let re5 = "";
  for (let i2 = 0; i2 < body.length; i2++) {
    const c2 = body[i2];
    if (c2 === "*") {
      if (body[i2 + 1] === "*") {
        const slashAfter = body[i2 + 2] === "/";
        re5 += slashAfter ? "(?:.*/)?" : ".*";
        i2 += slashAfter ? 2 : 1;
      } else re5 += "[^/]*";
    } else if (c2 === "?") re5 += "[^/]";
    else if (c2 === "\\" && i2 + 1 < body.length) re5 += "\\" + body[++i2];
    else re5 += c2.replace(/[.+^${}()|[\]]/g, "\\$&");
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  const rx2 = new RegExp(`${prefix}${re5}(?:/.*)?$`, env.caseInsensitive ? "i" : "");
  const target = relPath.replace(/\\/g, "/").replace(/^\//, "");
  if (!rx2.test(target)) return false;
  if (dirOnlyOrPrefix) {
    return new RegExp(`${prefix}${re5}/.+$`, env.caseInsensitive ? "i" : "").test(target);
  }
  return true;
}
function isTagBlocked(tags, blocked) {
  const norm = (t3) => t3.replace(/^#/, "").toLowerCase();
  const b3 = blocked.map(norm).filter((t3) => t3.length > 0);
  return tags.map(norm).some((t3) => b3.some((x2) => t3 === x2 || t3.startsWith(x2 + "/")));
}
function findProtection(candidates2, op3, entries, env) {
  for (const raw of candidates2) {
    const c2 = normalizePath(raw, env);
    for (const e2 of entries) {
      if (!e2.ops.includes(op3)) continue;
      const target = normalizePath(e2.path, env);
      if (!(e2.isDir ? isUnder(c2, target, env) : cmpKey(c2, env) === cmpKey(target, env))) continue;
      if (e2.isDir && (e2.except || e2.only)) {
        const rel = c2.slice(target.length).replace(/^\//, "");
        if (e2.except && subpathMatches(rel, e2.except)) continue;
        if (e2.only && !subpathMatches(rel, e2.only)) continue;
      }
      return e2;
    }
  }
  return null;
}
var PATH_KEYS = ["file_path", "path", "notebook_path", "filePath", "target_file"];
function toolInputPaths(input, toolName) {
  const out = [];
  for (const k5 of PATH_KEYS) {
    const v4 = input[k5];
    if (typeof v4 === "string" && v4.length > 0) out.push(v4);
  }
  if (toolName === "Glob" && typeof input.pattern === "string" && input.pattern.length > 0) out.push(input.pattern);
  return out;
}
var WRITE_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
var READ_TOOLS = /* @__PURE__ */ new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
function commandMentions(command, entries, vaultRoot, env, homeDir) {
  const norm = env.platform === "win32" ? command.replace(/\\/g, "/") : command;
  const variants = [norm, norm.replace(/['"]/g, "")];
  if (homeDir) {
    const h4 = normalizePath(homeDir, env).replace(/\/$/, "");
    for (const v4 of [...variants]) {
      variants.push(v4.replace(/(^|[\s><=|;&(:`])~(?=\/|$)/g, `$1${h4}`).replace(/\$\{?HOME\}?(?=\/|$)/g, h4));
    }
  }
  const hays = variants.map((v4) => cmpKey(v4, env));
  const root = normalizePath(vaultRoot, env);
  for (const e2 of entries) {
    const p3 = normalizePath(e2.path, env);
    const abs = cmpKey(p3, env);
    if (hays.some((h4) => h4.includes(abs))) return e2;
    if (!isUnder(p3, root, env)) continue;
    const rel = cmpKey(p3.slice(root.length).replace(/^\//, ""), env);
    if (!rel) continue;
    const nonAscii = /[^\x00-\x7f]/.test(rel);
    if (nonAscii || rel.length >= 3) {
      if (hays.some((h4) => h4.includes(rel))) return e2;
    } else if (hays.some((h4) => boundedMatch(h4, rel))) return e2;
  }
  return null;
}
function boundedMatch(hay, needle) {
  for (let i2 = hay.indexOf(needle); i2 >= 0; i2 = hay.indexOf(needle, i2 + 1)) {
    const before = i2 === 0 ? " " : hay[i2 - 1];
    const after = i2 + needle.length >= hay.length ? " " : hay[i2 + needle.length];
    if (/[\s/<>|;&(:=`$]/.test(before) && /[\s/>|;&)`$]/.test(after)) return true;
  }
  return false;
}
var TWO_WORD = /* @__PURE__ */ new Set(["git", "npm", "npx", "pnpm", "yarn", "bun", "docker", "kubectl", "cargo", "go", "gh", "brew", "pip", "pip3", "uv", "poetry", "make", "dotnet", "swift", "xcodebuild"]);
function splitShellRaw(command) {
  const out = [];
  let cur = "";
  let q4 = null;
  for (let i2 = 0; i2 < command.length; i2++) {
    const c2 = command[i2];
    if (q4) {
      cur += c2;
      if (c2 === "\\" && q4 === '"' && i2 + 1 < command.length) cur += command[++i2];
      else if (c2 === q4) q4 = null;
      continue;
    }
    if (c2 === '"' || c2 === "'") {
      q4 = c2;
      cur += c2;
      continue;
    }
    if (c2 === "\\" && i2 + 1 < command.length) {
      cur += c2 + command[++i2];
      continue;
    }
    const two = command.slice(i2, i2 + 2);
    if (two === "&&" || two === "||") {
      out.push(cur);
      cur = "";
      i2++;
      continue;
    }
    if (c2 === ";" || c2 === "\n" || c2 === "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    if (c2 === "&" && command[i2 - 1] !== ">" && command[i2 + 1] !== ">" && command[i2 - 1] !== "<") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c2;
  }
  out.push(cur);
  return out.map((s2) => s2.trim()).filter((s2) => s2.length > 0);
}
function splitShell(command) {
  return splitShellRaw(command).map((s2) => s2.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").trim()).filter((s2) => s2.length > 0);
}
var ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/**
 * 覚えた規則で承認を省いてよい形のコマンドか。コマンド置換・プロセス置換・ヒアドキュメント・コメント・
 * /dev/null と fd の複製以外へのリダイレクト・閉じていない引用符があれば true（＝承認カードに回す）
 */
function hasUnsafeShellSyntax(command) {
  let q4 = null;
  for (let i2 = 0; i2 < command.length; i2++) {
    const c2 = command[i2];
    if (q4 === "'") {
      if (c2 === "'") q4 = null;
      continue;
    }
    if (c2 === "\\") {
      i2++;
      continue;
    }
    if (c2 === "`" || c2 === "$" && (command[i2 + 1] === "(" || command[i2 + 1] === "{")) return true;
    if (q4 === '"') {
      if (c2 === '"') q4 = null;
      continue;
    }
    if (c2 === "'" || c2 === '"') {
      q4 = c2;
      continue;
    }
    if (c2 === "#") return true;
    if (c2 === "<") {
      if (command[i2 + 1] === "(" || command[i2 + 1] === "<") return true;
      continue;
    }
    if (c2 === ">") {
      let j4 = i2 + 1;
      if (command[j4] === "(") return true;
      if (command[j4] === ">") j4++;
      if (command[j4] === "|") j4++;
      let dup = false;
      if (command[j4] === "&") {
        dup = true;
        j4++;
      }
      while (command[j4] === " " || command[j4] === "\t") j4++;
      const word = /^[^\s;&|<>()]*/.exec(command.slice(j4))[0];
      if (!(word === "/dev/null" || dup && /^(?:\d+|-)$/.test(word))) return true;
      i2 = j4 + word.length - 1;
    }
  }
  return q4 !== null;
}
function commandKind(sub) {
  const words = sub.split(/\s+/);
  const first = words[0] ?? "";
  if (TWO_WORD.has(first) && words[1] && !words[1].startsWith("-")) return `${first} ${words[1]}`;
  return first;
}
var FILE_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
function makeAlwaysRules(toolName, input, cwd, env) {
  const str = (k5) => typeof input[k5] === "string" ? input[k5] : null;
  if (toolName === "Bash") {
    const c2 = str("command");
    if (!c2) return [];
    const kinds = [...new Set(splitShell(c2).map(commandKind))].filter((k5) => k5 && !/[()\\"'`$]/.test(k5));
    return kinds.map((k5) => `Bash(${k5}:*)`);
  }
  if (FILE_TOOLS.has(toolName)) {
    const t3 = str("file_path") ?? str("notebook_path");
    if (!t3) return [];
    return [`Edit(${toRulePath((0, import_node_path2.isAbsolute)(t3) ? t3 : (0, import_node_path2.resolve)(cwd, t3), env)})`];
  }
  if (toolName === "Read") {
    const t3 = str("file_path");
    if (!t3) return [];
    return [`Read(${toRulePath((0, import_node_path2.isAbsolute)(t3) ? t3 : (0, import_node_path2.resolve)(cwd, t3), env)})`];
  }
  if (toolName === "WebFetch") {
    try {
      return [`WebFetch(domain:${new URL(str("url") ?? "").hostname})`];
    } catch {
      return [];
    }
  }
  if (toolName.startsWith("mcp__") || toolName === "WebSearch") return [toolName];
  return [];
}
function parse(rule) {
  const m3 = /^([^()]+)\(([\s\S]*)\)$/.exec(rule);
  return m3 ? { tool: m3[1], content: m3[2] } : { tool: rule, content: null };
}
function rulePathToAbs(content, cwd, home) {
  const unescaped = content.replace(/\\(.)/g, (_m, ch) => ch === "*" ? GLOB_LIT_STAR : ch === "?" ? GLOB_LIT_QM : ch);
  if (unescaped.startsWith("//")) {
    const rest = unescaped.slice(1);
    const drive = /^\/([a-zA-Z])\/(.*)$/.exec(rest);
    return drive && process.platform === "win32" ? `${drive[1]}:/${drive[2]}` : rest;
  }
  if (unescaped.startsWith("~/")) return `${home}/${unescaped.slice(2)}`;
  if (unescaped.startsWith("/")) return `${cwd}${unescaped}`;
  return `${cwd}/${unescaped}`;
}
var GLOB_LIT_STAR = "\uE000";
var GLOB_LIT_QM = "\uE001";
function globToRe(glob, caseInsensitive) {
  let re5 = "";
  for (let i2 = 0; i2 < glob.length; i2++) {
    const c2 = glob[i2];
    if (c2 === "*") {
      if (glob[i2 + 1] === "*") {
        const slashAfter = glob[i2 + 2] === "/";
        re5 += slashAfter ? "(?:.*/)?" : ".*";
        i2 += slashAfter ? 2 : 1;
      } else re5 += "[^/]*";
    } else if (c2 === "?") re5 += "[^/]";
    else if (c2 === GLOB_LIT_STAR) re5 += "\\*";
    else if (c2 === GLOB_LIT_QM) re5 += "\\?";
    else re5 += c2.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re5}$`, caseInsensitive ? "i" : "");
}
function bashMatches(content, sub, whole) {
  if (content.endsWith(":*")) {
    const p3 = content.slice(0, -2);
    return sub === p3 || sub.startsWith(p3 + " ");
  }
  if (content.endsWith("*")) return sub.startsWith(content.slice(0, -1));
  return sub === content || whole.trim() === content;
}
function allowedByRules(rules, toolName, input, cwd, home, env) {
  if (rules.length === 0) return false;
  const parsed = rules.map(parse);
  const str = (k5) => typeof input[k5] === "string" ? input[k5] : null;
  if (toolName === "Bash") {
    const c2 = str("command");
    if (!c2) return false;
    const bash = parsed.filter((r2) => r2.tool === "Bash");
    if (bash.some((r2) => r2.content === null)) return true;
    if (hasUnsafeShellSyntax(c2)) return false;
    const subs = splitShellRaw(c2);
    if (subs.some((sub) => ENV_ASSIGN_RE.test(sub))) return false;
    return subs.length > 0 && subs.every((sub) => bash.some((r2) => r2.content !== null && bashMatches(r2.content, sub, c2)));
  }
  const pathTool = FILE_TOOLS.has(toolName) ? "Edit" : toolName === "Read" ? "Read" : null;
  if (pathTool) {
    const t3 = str("file_path") ?? str("notebook_path");
    if (!t3) return false;
    const abs = normalizePath((0, import_node_path2.isAbsolute)(t3) ? t3 : (0, import_node_path2.resolve)(cwd, t3), env);
    return parsed.some((r2) => {
      if (r2.tool !== pathTool && !(pathTool === "Edit" && r2.tool === "Write")) return false;
      if (r2.content === null) return true;
      const target = normalizePath(rulePathToAbs(r2.content, normalizePath(cwd, env), normalizePath(home, env)), env);
      return globToRe(target, env.caseInsensitive).test(abs);
    });
  }
  if (toolName === "WebFetch") {
    let host = "";
    try {
      host = new URL(str("url") ?? "").hostname;
    } catch {
      return false;
    }
    return parsed.some((r2) => r2.tool === "WebFetch" && (r2.content === null || r2.content === `domain:${host}`));
  }
  return parsed.some((r2) => r2.tool === toolName && r2.content === null);
}
var import_node_crypto = require("node:crypto"); var import_node_path2 = require("node:path");
module.exports = { scanTopLevelFences, findOutputBlocks, findInputBlocks, hasRunningTurn, findFinalBoundary, findExecutableInput, classifyCursor, outputBlockAfter, nextTurnNumber, pendingInputBlock, ensureTrailingInput, insertRunningBlock, recoverStaleRunning, extractHeadingSection, matchesPattern, normalizePath, isTagBlocked, splitShellRaw, hasUnsafeShellSyntax, allowedByRules, makeAlwaysRules, maskInlineCode, parseInput, innerFenceMask, findProtection, commandMentions };

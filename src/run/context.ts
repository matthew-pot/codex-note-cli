/**
 * Resolving [[links]] and ![[embeds]] (spec 6.1). Links are passed as absolute paths; Codex can read
 * them unless the profile denies them, so no per-file read grant is needed (unlike Claude Note CLI).
 */
import { App, CachedMetadata, TFile, getAllTags } from "obsidian";
import { join } from "node:path";
import { t } from "../i18n";
import { BlockConfig, blockedByPath, extractBlock, extractHeadingSection, stripFrontmatter } from "../core/context";
import { BlockedTags, PathEnv, isUnder, normalizePath, relativeTo } from "../core/paths";
import { LinkRef } from "../core/input";
import { FM_KIND, FM_SUMMARY, FM_SUMMARY_TURN } from "../core/session";
import { realOrParent } from "./protection";

export function tagsOf(app: App, file: TFile): string[] {
  const c = app.metadataCache.getFileCache(file);
  return c ? getAllTags(c) ?? [] : [];
}

/** Every Markdown note and the ones with a blocked tag (vault-relative). One pass over the vault. */
export function collectNotes(app: App, blocked: BlockedTags): { all: string[]; tagged: string[] } {
  const all: string[] = [];
  const tagged: string[] = [];
  for (const f of app.vault.getMarkdownFiles()) {
    all.push(f.path);
    if (blocked.size > 0 && blocked.any(tagsOf(app, f))) tagged.push(f.path);
  }
  return { all, tagged };
}

export interface ContextInput {
  app: App;
  note: TFile;
  vaultRoot: string;
  vaultReal: string;
  links: LinkRef[];
  fullEmbeds: LinkRef[];
  block: BlockConfig;
  blockedTags: BlockedTags;
  blockedAbs: string[];
  env: PathEnv;
  /** Reason when the profile denies the path (abs or real), else null. */
  denied: (paths: string[]) => string | null;
}

export interface ResolvedContext {
  references: Array<{ name: string; absPath: string }>;
  embeds: Array<{ path: string; section: string | null; content: string }>;
  warnings: string[];
}

async function exclusion(i: ContextInput, f: TFile): Promise<{ reason: string | null; abs: string; real: string }> {
  const abs = join(i.vaultRoot, f.path);
  const real = await realOrParent(abs);
  const always = i.denied([abs, real]);
  if (always) return { reason: always, abs, real };
  const rels = [f.path, relativeTo(real, i.vaultReal, i.env), relativeTo(real, i.vaultRoot, i.env)].filter((x): x is string => x !== null);
  for (const r of rels) {
    const why = blockedByPath(r, i.block, i.env);
    if (why) return { reason: why, abs, real };
  }
  for (const p of [abs, real]) {
    const n = normalizePath(p, i.env);
    if (i.blockedAbs.some((b) => isUnder(n, normalizePath(b, i.env), i.env))) return { reason: t("rBlockedFolder"), abs, real };
  }
  if (f.extension === "md" && i.blockedTags.any(tagsOf(i.app, f))) return { reason: t("rBlockedTag"), abs, real };
  return { reason: null, abs, real };
}

const linkLabel = (l: LinkRef) => (l.embed ? t("embedLabel", { link: `[[${l.raw}]]` }) : `[[${l.raw}]]`);

export function isSessionCache(cache: CachedMetadata | null | undefined): boolean {
  return cache?.frontmatter?.[FM_KIND] === "session";
}

export async function resolveContext(i: ContextInput): Promise<ResolvedContext> {
  const out: ResolvedContext = { references: [], embeds: [], warnings: [] };
  const seenRef = new Set<string>();
  const seenEmbed = new Set<string>();
  const all = [...i.links.map((link) => ({ link, full: false })), ...i.fullEmbeds.map((link) => ({ link, full: true }))];
  for (const { link, full } of all) {
    const label = full ? `:full [[${link.raw}]]` : linkLabel(link);
    const dest = link.target === "" ? i.note : i.app.metadataCache.getFirstLinkpathDest(link.target, i.note.path);
    if (!dest) {
      out.warnings.push(t("wNotFound", { label }));
      continue;
    }
    const ex = await exclusion(i, dest);
    if (ex.reason) {
      out.warnings.push(t("wBlocked", { label, reason: ex.reason }));
      continue;
    }
    if (!link.embed || dest.extension !== "md") {
      if (dest.path === i.note.path) {
        out.warnings.push(t("wSelfRef", { label }));
        continue;
      }
      if (!seenRef.has(ex.abs)) {
        seenRef.add(ex.abs);
        out.references.push({ name: dest.extension === "md" ? dest.basename : dest.name, absPath: ex.abs });
      }
      continue;
    }
    if (dest.path === i.note.path) {
      out.warnings.push(t("wSelfEmbed", { label }));
      continue;
    }
    const key = `${dest.path}#${full ? ":full" : (link.heading ?? "") + "^" + (link.blockId ?? "")}`;
    if (seenEmbed.has(key)) continue;
    seenEmbed.add(key);
    const cache = i.app.metadataCache.getFileCache(dest);
    const text = await i.app.vault.cachedRead(dest);
    if (isSessionCache(cache) && !full && !link.heading && !link.blockId) {
      const summary: unknown = cache?.frontmatter?.[FM_SUMMARY];
      if (typeof summary !== "string" || summary.trim() === "") {
        out.warnings.push(t("wSummaryEmpty", { label, link: `[[${link.raw}]]` }));
        continue;
      }
      const at = Number(cache?.frontmatter?.[FM_SUMMARY_TURN]);
      const latest = countTurns(text);
      if (Number.isFinite(at) && latest > at) out.warnings.push(t("wSummaryOld", { label, at, latest }));
      out.embeds.push({ path: dest.path, section: t("summarySection"), content: summary });
      continue;
    }
    if (link.heading) {
      const sec = extractHeadingSection(text, cache?.headings, link.heading);
      if (sec === null) {
        out.warnings.push(t("wHeading", { label }));
        continue;
      }
      out.embeds.push({ path: dest.path, section: link.heading, content: sec });
      continue;
    }
    if (link.blockId) {
      const b = extractBlock(text, cache?.blocks, link.blockId);
      if (b === null) {
        out.warnings.push(t("wBlock", { label }));
        continue;
      }
      out.embeds.push({ path: dest.path, section: `^${link.blockId}`, content: b });
      continue;
    }
    out.embeds.push({ path: dest.path, section: null, content: stripFrontmatter(text, cache) });
  }
  return out;
}

export function countTurns(text: string): number {
  let n = 0;
  for (const m of text.matchAll(/cxcli:turn=(\d+)/g)) n = Math.max(n, Number(m[1]));
  return n;
}

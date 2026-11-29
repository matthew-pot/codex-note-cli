// A small fake of the Obsidian API, enough for the plugin's run layer to work against a real folder.
import { promises as fsp, readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, extname, dirname } from "node:path";

export const notices: string[] = [];
export class Notice {
  constructor(msg: string) {
    notices.push(String(msg));
  }
}
export const modalAnswers: Array<boolean | ((title: string) => boolean)> = [];
export const modalLog: string[] = [];
export class Modal {
  titleEl: any;
  contentEl: any;
  modalEl: any;
  private _title = "";
  constructor(public app: any) {
    const self = this;
    const elem = (): any => {
      const e: any = {
        children: [] as any[],
        text: "",
        empty() { e.children = []; },
        setText(s: string) { self._title = s; e.text = s; },
        createEl(_tag: string, o: any = {}) { const c = elem(); c.text = o.text ?? ""; e.children.push(c); c.addEventListener = (ev: string, fn: any) => { (c.handlers ||= {})[ev] = fn; }; c.focus = () => void 0; return c; },
        createDiv(o: any = {}) { return e.createEl("div", o); },
        append(...xs: any[]) { e.children.push(...xs); },
        addClass() {},
      };
      return e;
    };
    this.titleEl = elem();
    this.contentEl = elem();
    this.modalEl = elem();
  }
  open() {
    (this as any).onOpen?.();
    modalLog.push(this._title);
    const next = modalAnswers.length > 0 ? modalAnswers.shift()! : true;
    const yes = typeof next === "function" ? next(this._title) : next;
    // confirmModal: the "ok" button is the second button in the button row
    const row = this.contentEl.children.find((c: any) => c.children?.length >= 2 && c.children.some((b: any) => b.handlers?.click));
    const buttons = row ? row.children.filter((b: any) => b.handlers?.click) : [];
    // a confirmation dialog is answered at once; any other dialog (an approval card) stays open
    if (buttons.length < 2) return;
    setTimeout(() => {
      if (yes) buttons[1].handlers.click();
      else this.close();
    }, 0);
  }
  close() {
    (this as any).onClose?.();
  }
}
export class FileSystemAdapter {
  constructor(private base: string) {}
  getBasePath() {
    return this.base;
  }
}
export class TAbstractFile {
  path = "";
  name = "";
  parent: any = null;
}
export class TFile extends TAbstractFile {
  basename = "";
  extension = "";
  stat = { mtime: 0, ctime: 0, size: 0 };
}
export class TFolder extends TAbstractFile {}
export function getAllTags(cache: any): string[] {
  return cache?.tags ?? [];
}
/** Obsidian's moment; the tests set window.moment. */
export function moment(...args: unknown[]): unknown {
  return (globalThis as any).window.moment(...args);
}
export function getLanguage() {
  return "en";
}
export function normalizePath(p: string) {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}
export const editorInfoField = {};
export const editorLivePreviewField = {};
export class MarkdownView {}
export class MarkdownRenderChild {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class EditorSuggest<T> {
  constructor(public app: any) {}
  context: any;
  limit = 0;
}
export const Keymap = { isModEvent: () => false };
export function prepareFuzzySearch() {
  return () => null;
}

/** A vault over a real folder; tags come from a "tags:" frontmatter line. */
export function makeApp(base: string) {
  const store = new Map<string, unknown>();
  const toFile = (rel: string): TFile => {
    const f = new TFile();
    f.path = rel;
    f.name = basename(rel);
    f.extension = extname(rel).slice(1);
    f.basename = basename(rel, extname(rel));
    return f;
  };
  const walk = (dir: string, out: string[]) => {
    for (const n of readdirSync(join(base, dir))) {
      if (n === ".obsidian" || n === ".git") continue;
      const rel = dir ? `${dir}/${n}` : n;
      const st = statSync(join(base, rel));
      if (st.isDirectory()) walk(rel, out);
      else out.push(rel);
    }
    return out;
  };
  const cacheOf = (f: TFile) => {
    if (f.extension !== "md") return null;
    let text = "";
    try {
      text = require("node:fs").readFileSync(join(base, f.path), "utf8");
    } catch {
      return null;
    }
    const fm: Record<string, string> = {};
    const m = /^---\n([\s\S]*?)\n---/.exec(text);
    if (m) for (const line of m[1].split("\n")) {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv) fm[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
    }
    const tags = (fm.tags ?? "").split(/[,\s]+/).filter(Boolean).map((x) => (x.startsWith("#") ? x : "#" + x));
    for (const tm of text.matchAll(/(^|\s)(#[\w/-]+)/g)) tags.push(tm[2]);
    return { frontmatter: fm, tags, headings: [], blocks: {} };
  };
  const app: any = {
    vault: {
      adapter: new FileSystemAdapter(base),
      configDir: ".obsidian",
      getMarkdownFiles: () => walk("", []).filter((p) => p.endsWith(".md")).map(toFile),
      getFiles: () => walk("", []).map(toFile),
      getAbstractFileByPath: (p: string) => (existsSync(join(base, p)) && statSync(join(base, p)).isFile() ? toFile(p) : null),
      read: (f: TFile) => fsp.readFile(join(base, f.path), "utf8"),
      cachedRead: (f: TFile) => fsp.readFile(join(base, f.path), "utf8"),
      process: async (f: TFile, fn: (s: string) => string) => {
        const p = join(base, f.path);
        const next = fn(await fsp.readFile(p, "utf8"));
        await fsp.writeFile(p, next, "utf8");
        return next;
      },
      create: async (p: string, body: string) => {
        await fsp.mkdir(dirname(join(base, p)), { recursive: true });
        await fsp.writeFile(join(base, p), body, "utf8");
        return toFile(p);
      },
      createFolder: (p: string) => fsp.mkdir(join(base, p), { recursive: true }),
      on: () => ({}),
    },
    metadataCache: {
      getFileCache: (f: TFile) => cacheOf(f),
      getFirstLinkpathDest: (target: string) => {
        const all = walk("", []);
        const hit = all.find((p) => p === target || p === `${target}.md` || basename(p) === target || basename(p) === `${target}.md`);
        return hit ? toFile(hit) : null;
      },
      fileToLinktext: (f: TFile) => f.basename,
      on: () => ({}),
    },
    workspace: { iterateAllLeaves: () => void 0, getActiveViewOfType: () => null, getActiveFile: () => null, getLeaf: () => ({ openFile: async () => void 0 }), on: () => ({}) },
    fileManager: { trashFile: async (f: TFile) => fsp.rm(join(base, f.path), { force: true }) },
    loadLocalStorage: (k: string) => store.get(k) ?? null,
    saveLocalStorage: (k: string, v: unknown) => store.set(k, v),
  };
  return app;
}

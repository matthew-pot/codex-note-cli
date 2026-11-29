import { test } from "node:test";
import assert from "node:assert/strict";
import { CATALOGS } from "../../src/i18n/catalogs";
import { LANGS, clipTail, clipText, isBritish, langOf, setLang, shownStamp, stampNow, t } from "../../src/i18n";

const en = CATALOGS.en as Record<string, string>;
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("14 catalogues with the same keys and placeholders as English", () => {
  assert.deepEqual([...LANGS].sort(), ["de", "en", "es", "fr", "id", "it", "ja", "ko", "pt-BR", "tr", "uk", "vi", "zh-Hans", "zh-Hant"]);
  for (const l of LANGS) {
    const cat = CATALOGS[l] as Record<string, string>;
    assert.deepEqual(Object.keys(cat).sort(), Object.keys(en).sort(), l);
    for (const k of Object.keys(en)) {
      assert.ok(typeof cat[k] === "string" && cat[k].trim().length > 0, `${l}.${k} empty`);
      assert.deepEqual([...new Set(vars(cat[k]))], [...new Set(vars(en[k]))], `${l}.${k}: ${cat[k]}`);
    }
  }
});

test("no Claude-era names are left; full-width punctuation only where natural", () => {
  for (const l of LANGS) {
    const cat = CATALOGS[l] as Record<string, string>;
    for (const [k, v] of Object.entries(cat)) {
      // /import is about bringing settings over from Claude Code, so it names it
      if (k !== "desc_import") assert.ok(!/Claude|Anthropic|\bncli\b|notecli-|\/cc\b/.test(v), `${l}.${k}: ${v}`);
      if (!(l === "ja" || l.startsWith("zh"))) assert.ok(!/[。、！？：；（）]/.test(v), `${l}.${k}: ${v}`);
    }
  }
});

test("langOf maps Obsidian codes, regions and aliases", () => {
  const cases: Array<[unknown, string]> = [
    ["ja", "ja"], ["ja-JP", "ja"], ["zh", "zh-Hans"], ["zh-CN", "zh-Hans"], ["zh-TW", "zh-Hant"], ["zh_HK", "zh-Hant"], ["zh-Hant-TW", "zh-Hant"],
    ["pt-BR", "pt-BR"], ["pt_br", "pt-BR"], ["mr", "en"], ["", "en"], [undefined, "en"], [null, "en"], ["xx", "en"], ["EN-gb", "en"], ["es-419", "es"],
    ["de", "de"], ["de-AT", "de"], ["fr", "fr"], ["it", "it"], ["uk", "uk"], ["tr", "tr"], ["vi", "vi"], ["id", "id"], ["in", "id"], ["ko-KR", "ko"],
    // languages without a catalogue show English, European Portuguese included
    ["pt", "en"], ["pt-PT", "en"], ["ca", "en"], ["ar", "en"], ["he", "en"], ["iw", "en"], ["hi", "en"], ["th", "en"], ["tl", "en"], ["nan", "en"], ["ta", "en"], ["ind", "en"], ["italic", "en"],
  ];
  for (const [i, o] of cases) assert.equal(langOf(i), o, String(i));
});

test("t: fallback to English, then to the key; unknown placeholders stay", () => {
  setLang("ja");
  const k = Object.keys(en)[0];
  assert.equal(t(k), (CATALOGS.ja as any)[k]);
  assert.equal(t("no-such-key"), "no-such-key");
  assert.equal(t("no {x} here", {}), "no {x} here");
  setLang("en");
});

test("clipping never splits a surrogate pair", () => {
  const s = "a😀b😀";
  for (let n = 0; n <= s.length + 1; n++) {
    const h = clipText(s, n);
    const tl = clipTail(s, n);
    assert.ok(h.length <= Math.max(n, 0) && !/[\uD800-\uDBFF]$/.test(h), `head ${n}`);
    assert.ok(tl.length <= Math.max(n, 0) && !/^[\uDC00-\uDFFF]/.test(tl), `tail ${n}`);
  }
  assert.equal(clipText("abc", -1), "");
  assert.equal(clipTail("abc", 0), "");
});

test("English (GB): day first in what a person reads; ISO where a program reads", () => {
  const at = { format: (f: string) => f, locale: () => at };
  (globalThis as any).window = { ...(globalThis as any).window, moment: () => at };
  try {
    for (const [code, british] of [["en-GB", true], ["en_gb", true], ["EN-gb", true], ["en", false], ["en-US", false], ["en-GBX", false], ["ja", false], ["de", false], [undefined, false]] as Array<[unknown, boolean]>) {
      assert.equal(setLang(code), langOf(code));
      assert.equal(isBritish(), british, String(code));
      assert.equal(shownStamp("datetime"), british ? "DD/MM/YYYY HH:mm" : "YYYY-MM-DD HH:mm", String(code));
      assert.equal(shownStamp("name"), british ? "DD-MM-YYYY HHmmss" : "YYYY-MM-DD HHmmss", String(code));
      assert.equal(shownStamp("time"), "HH:mm");
      // the cxnote-created property stays ISO 8601 in every language
      assert.equal(stampNow("YYYY-MM-DD"), "YYYY-MM-DD");
      // a stamp that goes into a file name has no character a file name cannot hold
      assert.ok(!/[\\/:*?"<>|]/.test(shownStamp("name")));
    }
  } finally {
    setLang("en");
  }
});

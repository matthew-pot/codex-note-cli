/** The prompt bar (spec 4.7; carried over from Claude Note CLI 0.5.1). */
import { App, Modal } from "obsidian";
import { t } from "../i18n";
import { barKeyAction } from "../core/launch";
import { isImeKey } from "../core/ime";
export interface PromptBarOptions {
  initial: string;
  hint: string;
  /** The key hint after the hint (default: t("barKeys")). */
  keys?: string;
  selectAll?: boolean;
  onSubmit(text: string): void;
  /** While Codex is working: Tab keeps the text for the next turn. */
  onTab?(text: string): void;
}
export class PromptBar extends Modal {
  constructor(app: App, o3: PromptBarOptions) {
    super(app);
    this.o = o3;
  }
  o: PromptBarOptions;
  onOpen(): void {
    this.modalEl.addClass("cxcli-bar");
    this.titleEl.empty();
    const input = this.contentEl.createEl("textarea", { cls: "cxcli-bar-input" });
    input.dir = "auto";
    input.placeholder = t("barPlaceholder");
    input.value = this.o.initial;
    input.rows = Math.min(8, Math.max(1, input.value.split("\n").length));
    this.contentEl.createDiv({ cls: "cxcli-bar-hint", text: `${this.o.hint} \xB7 ${this.o.keys ?? t("barKeys")}` });
    input.addEventListener("input", () => {
      input.rows = Math.min(8, Math.max(1, input.value.split("\n").length));
    });
    input.addEventListener("keydown", (e2) => {
      // while Codex is working: Tab keeps the text for the next turn (Enter adds it to this one)
      if (this.o.onTab && e2.key === "Tab" && !e2.shiftKey && !e2.ctrlKey && !e2.metaKey && !e2.altKey && !isImeKey(e2)) {
        e2.preventDefault();
        e2.stopPropagation();
        const queued = input.value.trim();
        if (!queued) return;
        this.close();
        this.o.onTab(queued);
        return;
      }
      if (barKeyAction(e2) !== "submit") return;
      e2.preventDefault();
      e2.stopPropagation();
      const text = input.value.trim();
      if (!text) return;
      this.close();
      this.o.onSubmit(text);
    });
    window.setTimeout(() => {
      input.focus();
      if (this.o.selectAll) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    }, 0);
  }
  onClose(): void {
    this.contentEl.empty();
  }
};

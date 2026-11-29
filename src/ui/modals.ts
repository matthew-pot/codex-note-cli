/** Dialogs (carried over from Claude Note CLI 0.5.1). */
import { App, Modal } from "obsidian";
import { t } from "../i18n";
import { Card, CardAnswer, renderCard } from "./panel";
export function confirmModal(app: App, o3: { title: string; paragraphs: string[]; preformatted?: string; ok: string; cancel?: string; defaultCancel?: boolean }): Promise<boolean> {
  return new Promise((resolve5) => {
    let decided = false;
    const m3 = new class extends Modal {
      onOpen() {
        this.titleEl.setText(o3.title);
        for (const p3 of o3.paragraphs) this.contentEl.createEl("p", { text: p3 });
        if (o3.preformatted !== void 0) this.contentEl.createEl("pre", { cls: "cxcli-modal-pre", text: o3.preformatted });
        const row = this.contentEl.createDiv({ cls: "modal-button-container" });
        const cancel = row.createEl("button", { text: o3.cancel ?? t("cancel"), cls: o3.defaultCancel ? "mod-cta" : "" });
        const ok = row.createEl("button", { text: o3.ok, cls: o3.defaultCancel ? "mod-warning" : "mod-cta" });
        cancel.addEventListener("click", () => this.close());
        ok.addEventListener("click", () => {
          decided = true;
          resolve5(true);
          this.close();
        });
        (o3.defaultCancel ? cancel : ok).focus();
      }
      onClose() {
        this.contentEl.empty();
        if (!decided) resolve5(false);
      }
    }(app);
    m3.open();
  });
}
export function cardModal(app: App, card: Card, answer: (a: CardAnswer) => void, noteName: string): { close: () => void } {
  // one answer per card: a button answers and then closes the dialog, and closing would answer again
  let settled = false;
  const finish = (a2: CardAnswer) => {
    if (settled) return;
    settled = true;
    answer(a2);
  };
  const m3 = new class extends Modal {
    onOpen() {
      this.titleEl.setText(t("modalTitle", { kind: card.kind === "approval" ? t("kindApproval") : t("kindQuestion"), note: noteName }));
      this.contentEl.append(
        renderCard(card, (a2) => {
          finish(a2);
          this.close();
        })
      );
    }
    onClose() {
      this.contentEl.empty();
      finish(card.kind === "approval" ? { kind: "deny", message: "The dialog was closed." } : { kind: "cancel" });
    }
  }(app);
  m3.open();
  return { close: () => m3.close() };
}

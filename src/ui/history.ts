/** Ctrl+R: search the earlier inputs. Enter puts the chosen one into the input block, Esc closes. */
import { App, FuzzySuggestModal } from "obsidian";
import { t } from "../i18n";

export class HistoryModal extends FuzzySuggestModal<string> {
  constructor(app: App, private readonly entries: readonly string[], private readonly onPick: (text: string) => void) {
    super(app);
    this.setPlaceholder(t("historyPlaceholder"));
  }

  /** Newest first. */
  getItems(): string[] {
    return [...this.entries].reverse();
  }

  getItemText(item: string): string {
    const flat = item.replace(/\s+/g, " ").trim();
    return [...flat].length > 200 ? [...flat].slice(0, 199).join("") + "…" : flat;
  }

  onChooseItem(item: string): void {
    this.onPick(item);
  }
}

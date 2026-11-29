/**
 * Whether a key event belongs to an IME composition. Chromium (Obsidian desktop) reports the key
 * of such events as "Process" (the legacy keyCode 229), including the Enter that commits a
 * composition after `isComposing` has already turned false.
 */
export function isImeKey(e: { isComposing: boolean; key: string }): boolean {
  return e.isComposing || e.key === "Process";
}

// The desktop shell's own texts, shared with the main process through
// desktop/main/live/strings.json (same file, so both sides stay in step).
import { useCallback, useEffect, useState } from "react";
import strings from "../../../../../../desktop/main/live/strings.json";
import { getBridge } from "./bridge";

/** Every key of desktop/main/live/strings.json, as in the contract. */
export type StringKey =
  | "address-empty"
  | "address-invalid"
  | "address-overleaf-com"
  | "address-insecure"
  | "server-unreachable"
  | "server-not-overleaf"
  | "sign-in-cancelled"
  | "signed-out"
  | "key-failed"
  | "sync-missing"
  | "welcome-tagline"
  | "server-label"
  | "server-placeholder"
  | "server-connect"
  | "server-change"
  | "sign-in"
  | "sign-out"
  | "open-folder"
  | "recent-folders"
  | "refresh"
  | "filter-projects"
  | "no-projects"
  | "changed-at"
  | "loading-projects"
  | "opening-project"
  | "connecting"
  | "open-in-browser"
  | "state-live"
  | "state-synced"
  | "state-syncing"
  | "state-offline"
  | "state-attention"
  | "state-auth"
  | "state-error"
  | "state-paused"
  | "hint-live"
  | "hint-synced"
  | "hint-syncing"
  | "hint-offline"
  | "hint-attention"
  | "hint-auth"
  | "hint-error"
  | "hint-paused"
  | "work-offline"
  | "go-online"
  | "sync-now"
  | "pause-sync"
  | "ai"
  | "ai-hint"
  | "pill-live"
  | "pill-offline"
  | "pill-switching"
  | "pill-hint-live"
  | "pill-hint-offline"
  | "pill-hint-switching"
  | "resume-sync"
  | "show-folder"
  | "close-project"
  | "switching-offline"
  | "switching-online"
  | "tex-found"
  | "tex-missing"
  | "tex-change"
  | "tex-locate"
  | "remove-recent"
  | "folder-missing"
  | "symbols"
  | "symbols-greek"
  | "symbols-operators"
  | "symbols-relations"
  | "symbols-arrows"
  | "symbols-misc"
  | "symbols-search"
  | "symbols-none"
  | "symbols-package"
  | "symbols-close";

export type Strings = (
  key: StringKey,
  values?: Record<string, string | number>,
) => string;

// Partial: a missing key falls back to English and then to the key itself,
// so a page still renders while the strings file is incomplete.
const TABLES = strings as Record<
  "en" | "de",
  Partial<Record<StringKey, string>>
>;

// The main process knows the language; until it answers, English.
let cachedLanguage: "en" | "de" = "en";

function translate(
  language: "en" | "de",
  key: StringKey,
  values?: Record<string, string | number>,
) {
  let text = TABLES[language]?.[key] ?? TABLES.en[key] ?? key;
  if (values) {
    for (const [name, value] of Object.entries(values)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

/** t(key, values?) from desktop/main/live/strings.json. */
export function useStrings(): Strings {
  const [language, setLanguage] = useState<"en" | "de">(cachedLanguage);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) return;
    let active = true;
    void bridge.overleafStatus().then(({ value }) => {
      const next = value?.language;
      if (!active || !next) return;
      cachedLanguage = next;
      setLanguage(next);
    });
    return () => {
      active = false;
    };
  }, []);
  return useCallback(
    (key: StringKey, values?: Record<string, string | number>) =>
      translate(language, key, values),
    [language],
  );
}

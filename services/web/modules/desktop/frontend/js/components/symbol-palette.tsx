import { KeyboardEvent, useMemo, useState } from "react";
import MaterialIcon from "@/shared/components/material-icon";
import OLTooltip from "@/shared/components/ol/ol-tooltip";
import { useEditorPropertiesContext } from "@/features/ide-react/context/editor-properties-context";
import { useStrings } from "../strings";
import data from "./symbols.json";

// command, character, words to search for (English and German), package
type Symbol = [string, string, string, string?];
const SYMBOLS = data as unknown as Record<keyof typeof data, Symbol[]>;
const CATEGORIES = Object.keys(SYMBOLS) as (keyof typeof data)[];

/** Math symbols below the editor: a click inserts the command. */
export default function SymbolPalette() {
  const t = useStrings();
  const { toggleSymbolPalette } = useEditorPropertiesContext();
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [search, setSearch] = useState("");

  const query = search.trim().toLowerCase();
  const symbols = useMemo(() => {
    if (!query) return SYMBOLS[category];
    return Object.values(SYMBOLS)
      .flat()
      .filter(([command, character, names]) => {
        const text = `${command} ${names}`.toLowerCase();
        return (
          character === query ||
          query.split(/\s+/).every((word) => text.includes(word))
        );
      });
  }, [category, query]);

  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") toggleSymbolPalette();
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div className="symbol-palette-container" onKeyDown={closeOnEscape}>
      <div className="symbol-palette">
        <div className="symbol-palette-header-outer">
          <div className="symbol-palette-header">
            <div
              role="tablist"
              aria-label={t("symbols")}
              className="symbol-palette-tab-list"
            >
              {CATEGORIES.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={!query && name === category}
                  aria-controls="desktop-symbols"
                  className="symbol-palette-tab"
                  onClick={() => {
                    setSearch("");
                    setCategory(name);
                  }}
                >
                  {t(`symbols-${name}`)}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="form-control symbol-palette-search"
              aria-label={t("symbols-search")}
              placeholder={t("symbols-search")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <button
            type="button"
            className="symbol-palette-draw-toggle"
            aria-label={t("symbols-close")}
            onClick={toggleSymbolPalette}
          >
            <MaterialIcon type="close" />
          </button>
        </div>
        <div
          id="desktop-symbols"
          role="tabpanel"
          aria-label={query ? t("symbols-search") : t(`symbols-${category}`)}
          className="symbol-palette-body"
        >
          <div className="symbol-palette-items">
            {symbols.map(([command, character, , needs]) => (
              <OLTooltip
                key={command}
                id={`symbol-${command}`}
                description={
                  <>
                    <div className="symbol-palette-item-command">{command}</div>
                    {needs && (
                      <div className="symbol-palette-item-notes">
                        {t("symbols-package", { package: needs })}
                      </div>
                    )}
                  </>
                }
                overlayProps={{ placement: "top", trigger: ["hover", "focus"] }}
              >
                <button
                  type="button"
                  className="symbol-palette-item"
                  aria-label={command}
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent("editor:insert-symbol", {
                        detail: { command },
                      }),
                    )
                  }
                >
                  {character}
                </button>
              </OLTooltip>
            ))}
          </div>
          {symbols.length === 0 && (
            <div className="symbol-palette-empty" role="status">
              {t("symbols-none")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

import "@/utils/webpack-public-path";
import "@/i18n";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import OLButton from "@/shared/components/ol/ol-button";
import MaterialIcon from "@/shared/components/material-icon";
import getMeta from "@/utils/meta";
import { getBridge, RecentFolder, TexStatus } from "../bridge";
import OverleafProjects from "../components/overleaf-projects";
import { useStrings } from "../strings";
import "../../stylesheets/desktop.scss";

function prettyPath(path: string) {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

/**
 * The app keeps the native theme in step with the theme chosen in the
 * editor's settings (dark, light or system), so the colour scheme the page
 * sees is the theme to show. <body data-theme> is what Overleaf's styles use.
 */
function useTheme() {
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.body.dataset.theme = query.matches ? "default" : "light";
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);
}

function Welcome() {
  useTheme();
  const bridge = getBridge();
  const t = useStrings();
  const { appName } = getMeta("ol-ExposedSettings");
  const [recent, setRecent] = useState<RecentFolder[]>([]);
  const [tex, setTex] = useState<TexStatus | null>(null);
  const [opening, setOpening] = useState(false);

  const refresh = useCallback(() => {
    bridge?.getRecentFolders().then(setRecent);
  }, [bridge]);

  useEffect(() => {
    refresh();
    bridge?.getTexStatus().then(setTex);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [bridge, refresh]);

  const open = useCallback(
    async (action: () => Promise<boolean> | undefined) => {
      setOpening(true);
      try {
        await action();
      } finally {
        setOpening(false);
        refresh();
      }
    },
    [refresh],
  );

  return (
    <div className="desktop-welcome-page">
      <div className="desktop-welcome-card">
        <h1 className="desktop-welcome-title">{appName}</h1>
        <p className="desktop-welcome-tagline">{t("welcome-tagline")}</p>

        <OverleafProjects />

        <OLButton
          className="desktop-welcome-open"
          variant="secondary"
          size="lg"
          leadingIcon="folder_open"
          disabled={opening}
          onClick={() => open(() => bridge?.openFolderDialog())}
        >
          {t("open-folder")}
        </OLButton>

        {recent.length > 0 && (
          <>
            <h2 className="desktop-welcome-section-title">
              {t("recent-folders")}
            </h2>
            <ul className="desktop-recent-list">
              {recent.map((folder) => (
                <li
                  key={folder.path}
                  className={
                    folder.exists
                      ? "desktop-recent-item"
                      : "desktop-recent-item desktop-recent-missing"
                  }
                >
                  <button
                    className="desktop-recent-open"
                    disabled={opening || !folder.exists}
                    title={folder.exists ? folder.path : t("folder-missing")}
                    onClick={() => open(() => bridge?.openFolder(folder.path))}
                  >
                    <MaterialIcon type="folder" />
                    <span className="desktop-recent-text">
                      <span className="desktop-recent-name">{folder.name}</span>
                      <span className="desktop-recent-path">
                        <bdi>{prettyPath(folder.path)}</bdi>
                      </span>
                    </span>
                  </button>
                  <button
                    className="desktop-recent-remove"
                    title={t("remove-recent")}
                    onClick={() =>
                      bridge?.removeRecentFolder(folder.path).then(refresh)
                    }
                  >
                    <MaterialIcon
                      type="close"
                      accessibilityLabel={t("remove-recent")}
                    />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {tex && (
          <div
            className={
              tex.latexmk
                ? "desktop-tex-status"
                : "desktop-tex-status desktop-tex-status-missing"
            }
          >
            <MaterialIcon type={tex.latexmk ? "check_circle" : "warning"} />
            <span>
              {tex.latexmk
                ? t("tex-found", { path: prettyPath(tex.latexmk) })
                : t("tex-missing")}
            </span>
            <span className="desktop-tex-status-spacer" />
            <OLButton
              variant="secondary"
              size="sm"
              onClick={() => bridge?.chooseTexDirectory().then(setTex)}
            >
              {t(tex.latexmk ? "tex-change" : "tex-locate")}
            </OLButton>
          </div>
        )}
      </div>
    </div>
  );
}

const container = document.getElementById("desktop-welcome-root");
if (container) {
  createRoot(container).render(<Welcome />);
}

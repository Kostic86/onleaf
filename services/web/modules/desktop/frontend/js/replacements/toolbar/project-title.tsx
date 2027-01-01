import {
  OLDropdown,
  OLDropdownDivider,
  OLDropdownMenu,
  OLDropdownToggle,
} from "@/shared/components/ol/ol-dropdown-menu";
import MaterialIcon from "@/shared/components/material-icon";
import DropdownMenuItem from "@/shared/components/dropdown/dropdown-menu-item";
import { useProjectContext } from "@/shared/context/project-context";
import { useTranslation } from "react-i18next";
import {
  DownloadProjectPDF,
  DownloadProjectZip,
} from "@/features/ide-react/components/toolbar/download-project";
import { getBridge } from "../../bridge";
import LiveBar, { useOverleafMode } from "../../components/live-bar";
import AiButton, { useRoomForAi } from "../../components/ai-button";
import ModePill from "../../components/mode-pill";
import OverleafStatus, {
  useOverleafState,
} from "../../components/overleaf-status";
import { useStrings } from "../../strings";

/**
 * Desktop replacement for
 * frontend/js/features/ide-react/components/toolbar/project-title.tsx
 *
 * The "project" is a folder: its name is the folder name. Renaming and
 * copying a folder is Finder's job, so those entries are gone; the folder
 * can be revealed or closed instead. While the window shows the server's
 * own editor, the live bar takes the place of the toolbar (and mounts here
 * because this component always is).
 */
export const ToolbarProjectTitle = () => {
  // tr: strings.json (the desktop shell); t: the editor's translations.
  const { t } = useTranslation();
  const tr = useStrings();
  const { name } = useProjectContext();
  const bridge = getBridge();
  const overleaf = useOverleafState();
  const mode = useOverleafMode();
  useRoomForAi();

  const goOnline =
    mode !== null &&
    mode.mode === "local" &&
    (mode.canGoLive || mode.wantsOffline);

  const showPill = mode?.mode === "local" && mode.projectName !== "";

  return (
    <>
      <LiveBar />
      <OLDropdown align="end" className="ide-redesign-toolbar-project-dropdown">
        <OLDropdownToggle
          id="project-title-options"
          aria-label={t("project_title_options")}
          className="ide-redesign-toolbar-project-dropdown-toggle ide-redesign-toolbar-dropdown-toggle-subdued fw-bold ide-redesign-toolbar-button-subdued"
        >
          <span className="ide-redesign-toolbar-project-name" translate="no">
            {name}
          </span>
          <MaterialIcon type="keyboard_arrow_down" />
        </OLDropdownToggle>
        <OLDropdownMenu renderOnMount>
          <DownloadProjectPDF />
          <DownloadProjectZip />
          <OLDropdownDivider />
          {goOnline && (
            <DropdownMenuItem onClick={() => bridge?.overleafSetOffline(false)}>
              {tr("go-online")}
            </DropdownMenuItem>
          )}
          {overleaf && (
            <>
              <DropdownMenuItem onClick={() => bridge?.overleafSync()}>
                {tr("sync-now")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => bridge?.overleafSetPaused(overleaf !== "paused")}
              >
                {tr(overleaf === "paused" ? "resume-sync" : "pause-sync")}
              </DropdownMenuItem>
              <OLDropdownDivider />
            </>
          )}
          <DropdownMenuItem onClick={() => bridge?.openInDefaultApp("")}>
            {tr("show-folder")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => bridge?.openFolderDialog()}>
            {tr("open-folder")}
          </DropdownMenuItem>
          <DropdownMenuItem href="/project">
            {tr("close-project")}
          </DropdownMenuItem>
        </OLDropdownMenu>
      </OLDropdown>
      {/* the pill says "offline" already */}
      {overleaf && !(showPill && overleaf === "offline") && (
        <OverleafStatus state={overleaf} />
      )}
      {mode?.mode !== "live" && (
        <div className="desktop-toolbar-end">
          <AiButton />
          {showPill && <ModePill mode={mode} />}
        </div>
      )}
    </>
  );
};

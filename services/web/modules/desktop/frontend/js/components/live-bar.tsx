import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import MaterialIcon from "@/shared/components/material-icon";
import OLTooltip from "@/shared/components/ol/ol-tooltip";
import { getBridge, OverleafMode } from "../bridge";
import AiButton from "./ai-button";
import ModePill from "./mode-pill";
import { useStrings } from "../strings";
import { overleafStateView, useOverleafState } from "./overleaf-status";

/** The mode of the window, pushed as "overleaf-mode" and read once. */
export function useOverleafMode(): OverleafMode | null {
  const [mode, setMode] = useState<OverleafMode | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) return;
    const unsubscribe = bridge.onCommand((command, payload) => {
      if (command === "overleaf-mode") setMode(payload as OverleafMode);
    });
    void bridge.overleafMode().then(({ value }) => setMode(value ?? null));
    return unsubscribe;
  }, []);
  return mode;
}

/**
 * While the window shows the server's own editor ("live"), or switches
 * between the two, the top 40 px of the window are all that is left of this
 * page: a native view covers the rest. The bar is the title bar and the only
 * thing the keyboard can reach; the page behind it is made inert.
 */
export default function LiveBar() {
  const t = useStrings();
  const mode = useOverleafMode();
  const folderState = useOverleafState();
  const live = mode !== null && mode.mode !== "local";

  useEffect(() => {
    const root = document.getElementById("ide-root");
    if (!root) return;
    if (live) root.setAttribute("inert", "");
    else root.removeAttribute("inert");
    return () => root.removeAttribute("inert");
  }, [live]);

  if (!live || !mode) return null;

  // What needs attention in the folder is shown here too; that it is synced in
  // the background is not news while everybody writes live.
  const important =
    folderState &&
    mode.mode === "live" &&
    ["attention", "error", "auth"].includes(folderState)
      ? overleafStateView(folderState, t)
      : null;

  return createPortal(
    <div className="desktop-live-bar">
      <a
        href="/project"
        className="desktop-live-bar-home"
        aria-label={t("close-project")}
      >
        <MaterialIcon type="home" />
      </a>
      <span className="desktop-live-bar-name" translate="no">
        {mode.projectName}
      </span>
      {important && (
        <OLTooltip
          id="desktop-live-bar-state"
          description={important.hint}
          overlayProps={{ placement: "bottom" }}
        >
          <span className="desktop-live-bar-state" role="status">
            <MaterialIcon type={important.icon} unfilled />
            {important.label}
          </span>
        </OLTooltip>
      )}
      {mode.mode === "switching" && (
        <span className="desktop-live-bar-state">
          {t(mode.to === "local" ? "switching-offline" : "switching-online")}
        </span>
      )}
      <span className="desktop-live-bar-spacer" />
      <AiButton />
      <ModePill mode={mode} />
    </div>,
    document.body,
  );
}

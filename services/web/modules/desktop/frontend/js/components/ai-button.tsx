import { useEffect } from "react";
import MaterialIcon from "@/shared/components/material-icon";
import OLTooltip from "@/shared/components/ol/ol-tooltip";
import { getBridge } from "../bridge";
import { useStrings } from "../strings";

/** Keeps the local editor clear of the AI panel, which lies over it. */
export function useRoomForAi() {
  useEffect(
    () =>
      getBridge()?.onCommand((command, payload) => {
        if (command !== "ai-width") return;
        const { style } = document.documentElement;
        style.setProperty("--desktop-ai-width", `${payload as number}px`);
      }),
    [],
  );
}

/** Opens and hides the AI panel (desktop/main/ai). */
export default function AiButton() {
  const t = useStrings();
  return (
    <OLTooltip
      id="desktop-ai"
      description={t("ai-hint")}
      overlayProps={{ placement: "bottom" }}
    >
      <button
        className="desktop-ai-button"
        onClick={() => void getBridge()?.aiToggle()}
      >
        <MaterialIcon type="smart_toy" unfilled />
        <span>{t("ai")}</span>
      </button>
    </OLTooltip>
  );
}

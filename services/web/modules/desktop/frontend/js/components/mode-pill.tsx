import MaterialIcon, {
  AvailableUnfilledIcon,
} from "@/shared/components/material-icon";
import OLTooltip from "@/shared/components/ol/ol-tooltip";
import { getBridge, OverleafMode } from "../bridge";
import { useStrings } from "../strings";

/**
 * Top right, always in the same place: does everybody see what is written
 * here, or is it only on this Mac? A click changes it.
 */
export default function ModePill({ mode }: { mode: OverleafMode }) {
  const t = useStrings();
  const kind = mode.mode === "local" ? "offline" : mode.mode;
  const icons: Record<typeof kind, AvailableUnfilledIcon> = {
    live: "globe",
    offline: "wifi_off",
    switching: "cached",
  };
  return (
    <OLTooltip
      id="desktop-mode-pill"
      description={t(`pill-hint-${kind}`)}
      overlayProps={{ placement: "bottom" }}
    >
      <button
        className={`desktop-mode-pill desktop-mode-pill-${kind}`}
        aria-disabled={kind === "switching"}
        onClick={() => {
          if (kind !== "switching")
            void getBridge()?.overleafSetOffline(kind === "live");
        }}
      >
        <MaterialIcon type={icons[kind]} unfilled />
        <span role="status">{t(`pill-${kind}`)}</span>
      </button>
    </OLTooltip>
  );
}

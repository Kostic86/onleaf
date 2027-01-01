import { useEffect, useState } from "react";
import MaterialIcon, {
  AvailableUnfilledIcon,
} from "@/shared/components/material-icon";
import OLTooltip from "@/shared/components/ol/ol-tooltip";
import { getBridge, OverleafFolderState } from "../bridge";
import { Strings, useStrings } from "../strings";

// The icons have to be in Overleaf's subset: frontend/fonts/material-symbols
const ICONS: Record<NonNullable<OverleafFolderState>, AvailableUnfilledIcon> = {
  synced: "check_circle",
  syncing: "autorenew",
  offline: "error",
  attention: "warning",
  auth: "warning",
  error: "warning",
  paused: "pause_circle",
};

/** Label, hint and icon of a sync state (state- and hint- keys in strings.json). */
export function overleafStateView(
  state: NonNullable<OverleafFolderState>,
  t: Strings,
) {
  return {
    icon: ICONS[state],
    label: t(`state-${state}`),
    hint: t(`hint-${state}`),
  };
}

export function useOverleafState(): OverleafFolderState {
  const [state, setState] = useState<OverleafFolderState>(null);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) return;
    const unsubscribe = bridge.onCommand((command, payload) => {
      if (command === "overleaf-state")
        setState(payload as OverleafFolderState);
    });
    void bridge
      .overleafFolderState()
      .then(({ value }) => setState(value ?? null));
    return unsubscribe;
  }, []);
  return state;
}

/** Toolbar: how the folder stands to its Overleaf project. */
export default function OverleafStatus({
  state,
}: {
  state: NonNullable<OverleafFolderState>;
}) {
  const t = useStrings();
  const { icon, label, hint } = overleafStateView(state, t);
  // As the hints say: a click does what helps in this state.
  const act = () => {
    const bridge = getBridge();
    if (state === "auth") void bridge?.overleafSignIn();
    else if (state === "paused") void bridge?.overleafSetPaused(false);
    else void bridge?.overleafSync();
  };
  return (
    <OLTooltip
      id="desktop-overleaf-status"
      description={hint}
      overlayProps={{ placement: "bottom" }}
    >
      <button
        className={`desktop-overleaf-status desktop-overleaf-status-${state}`}
        onClick={act}
      >
        <MaterialIcon type={icon} unfilled />
        <span role="status">{label}</span>
      </button>
    </OLTooltip>
  );
}

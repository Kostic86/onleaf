import { useEffect, useRef } from "react";
import { useTabsContext } from "@/features/ide-react/context/tabs-context";
import { useFileTreeOpenContext } from "@/features/ide-react/context/file-tree-open-context";
import { useEditorManagerContext } from "@/features/ide-react/context/editor-manager-context";
import { getBridge } from "../bridge";

/**
 * Carries out commands that the app's menus send to the editor
 * (DesktopApp.sendCommand in desktop/main). Mounted inside the editor's
 * contexts through the module slot "mainEditorLayoutModals"; renders nothing.
 *
 *   close-tab   File ▸ Close Tab (⌘W): close the current editor tab, the
 *               last one too (as in VS Code); the window closes with ⇧⌘W.
 *   open-doc    { id, cursor } or { id, line }: show this place, after the switch from the
 *               server's editor to this one (desktop/main/live).
 */
export default function DesktopCommands() {
  const { tabs, closeTab } = useTabsContext();
  const { openEntity } = useFileTreeOpenContext();
  const { openDocWithId } = useEditorManagerContext();
  const latest = useRef({ tabs, closeTab, openEntity, openDocWithId });

  useEffect(() => {
    latest.current = { tabs, closeTab, openEntity, openDocWithId };
  });

  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) return;
    return bridge.onCommand((command, payload) => {
      const { tabs, closeTab, openEntity, openDocWithId } = latest.current;
      if (command === "open-doc") {
        const { id, cursor, line } = payload as {
          id: string;
          cursor?: number;
          line?: number;
        };
        void openDocWithId(
          id,
          line === undefined ? { gotoOffset: cursor ?? 0 } : { gotoLine: line },
        );
        return;
      }
      if (command !== "close-tab") return;
      const id = openEntity?.entity._id;
      // `tabs` is empty when tabs are switched off in the settings.
      if (id && tabs.some((tab) => tab.id === id)) {
        void closeTab(id);
      }
    });
  }, []);

  return null;
}

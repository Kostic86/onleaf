"use strict";

/**
 * Cut, copy and paste on a right click, in every window: Electron has no such
 * menu of its own. A page that shows one itself, like the editor, keeps it,
 * as there is no event then.
 */
function addContextMenu(contents, Menu) {
  contents.on(
    "context-menu",
    (_event, { isEditable, editFlags, selectionText }) => {
      const copy = { role: "copy", enabled: editFlags.canCopy };
      const all = { role: "selectAll", enabled: editFlags.canSelectAll };
      if (isEditable) {
        const cut = { role: "cut", enabled: editFlags.canCut };
        const paste = { role: "paste", enabled: editFlags.canPaste };
        const separator = { type: "separator" };
        Menu.buildFromTemplate([cut, copy, paste, separator, all]).popup();
      } else if (selectionText.trim()) {
        Menu.buildFromTemplate([copy]).popup();
      }
    },
  );
}

module.exports = { addContextMenu };

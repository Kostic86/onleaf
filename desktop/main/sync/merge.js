"use strict";
/*
 * The decisions of a sync, without network or project folder: what to do with
 * a file given its last common version (base), the local and the server one.
 */
const { isUtf8 } = require("node:buffer");
const { decodeFile } = require("../project/Documents");
const { changedRanges, merge3 } = require("../util/lineDiff");

const CONFLICT_MARKER = /^(<<<<<<< Mac|>>>>>>> Overleaf)$/m;

/** Text that can be merged line by line, or null for binary content. */
function asText(buffer) {
  if (!isUtf8(buffer) || buffer.includes(0)) return null;
  return decodeFile(buffer).content;
}

/** Equal content; line endings and a BOM do not count, the server drops them. */
function same(a, b) {
  if (a === null || b === null) return a === b;
  if (a.equals(b)) return true;
  const textA = asText(a);
  return textA !== null && textA === asText(b);
}

/**
 * @param {Buffer | null} base
 * @param {Buffer | null} local
 * @param {Buffer | null} remote null: the file does not exist there
 * @return {"none"|"settled"|"pull"|"push"|"merge"|"conflict"|"delete-local"|"delete-remote"}
 */
function decide(base, local, remote) {
  if (same(local, remote)) return same(base, local) ? "none" : "settled";
  if (same(base, local)) return remote === null ? "delete-local" : "pull";
  if (same(base, remote)) return local === null ? "delete-remote" : "push";
  if (local === null || remote === null) return "conflict";
  if (asText(local) === null || asText(remote) === null) return "conflict";
  // Both sides added the file: there is no common version to merge from.
  if (base === null || asText(base) === null) return "conflict";
  return "merge";
}

/** The places in a text with markers: [{ mine, theirs }]. For showing only. */
function conflictPlaces(markedText) {
  const place = /^<<<<<<< Mac\n([^]*?)^=======\n([^]*?)^>>>>>>> Overleaf$/gm;
  return [...markedText.matchAll(place)].map(([, mine, theirs]) => ({
    mine: mine.trimEnd(),
    theirs: theirs.trimEnd(),
  }));
}

function occursOnce(text, part) {
  const first = text.indexOf(part);
  return first !== -1 && text.indexOf(part, first + 1) === -1;
}

/**
 * Edits for the server's edit_file that turn oldText into newText. Each
 * old_text is widened by neighbouring lines until it occurs exactly once,
 * both in the text before all edits and in the text it is applied to.
 * oldText must not be empty.
 */
function buildEdits(oldText, newText) {
  if (oldText === newText) return [];
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const join = (lines, from, to) => lines.slice(from, to).join("\n");
  const pending = changedRanges(a, b);
  const edits = [];
  let current = oldText;
  while (pending.length > 0) {
    const range = pending.shift();
    // The first pass always widens: with whole neighbouring lines around it,
    // the text no longer fits once somebody has changed that very line.
    for (let widened = false; ; widened = true) {
      const oldPart = join(a, range.a0, range.a1);
      const atBothEnds = range.a0 === 0 && range.a1 === a.length;
      if (
        (widened || atBothEnds) &&
        range.a1 > range.a0 &&
        range.b1 > range.b0 &&
        oldPart !== "" &&
        occursOnce(oldText, oldPart) &&
        occursOnce(current, oldPart)
      ) {
        const newPart = join(b, range.b0, range.b1);
        const at = current.indexOf(oldPart);
        edits.push({ old_text: oldPart, new_text: newPart });
        current =
          current.slice(0, at) + newPart + current.slice(at + oldPart.length);
        break;
      }
      const canGrowUp = range.a0 > 0;
      const canGrowDown = range.a1 < a.length;
      if (!canGrowUp && !canGrowDown) {
        // The whole text always occurs once.
        return [{ old_text: oldText, new_text: newText }];
      }
      if (canGrowUp) {
        range.a0--;
        range.b0--;
      }
      if (canGrowDown) {
        const next = pending[0];
        if (next && range.a1 >= next.a0) {
          // grown into the next change: treat both as one
          range.a1 = next.a1;
          range.b1 = next.b1;
          pending.shift();
        } else {
          range.a1++;
          range.b1++;
        }
      }
    }
  }
  // Widened ranges may overlap an earlier edit; the result decides.
  return current === newText
    ? edits
    : [{ old_text: oldText, new_text: newText }];
}

module.exports = {
  CONFLICT_MARKER,
  asText,
  same,
  decide,
  mergeTexts: merge3,
  buildEdits,
  conflictPlaces,
};

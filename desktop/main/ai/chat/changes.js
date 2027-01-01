"use strict";
/*
 * Changes that an AI tool made, as pieces of text with some lines around
 * them: enough to show them, and to take one back later without touching what
 * others wrote in the meantime.
 */

/** [{ lines: [" same", "-old", "+new"] }] -> [{ lines, before, after }] */
function piecesOf(hunks) {
  return hunks.map(({ lines }) => {
    const side = (skip) =>
      lines
        .filter((line) => line[0] !== skip && line[0] !== "\\")
        .map((line) => line.slice(1))
        .join("\n");
    return { lines, before: side("+"), after: side("-") };
  });
}

/** The pieces of a unified diff. */
function piecesOfDiff(diff) {
  const hunks = [];
  for (const line of String(diff).split("\n")) {
    if (line.startsWith("@@")) hunks.push({ lines: [] });
    else if (hunks.length > 0 && /^[-+ \\]/.test(line)) {
      hunks.at(-1).lines.push(line);
    }
  }
  return piecesOf(hunks);
}

/** A new file as one piece. */
function pieceOfNew(content) {
  const lines = String(content).replace(/\n$/, "").split("\n");
  return [{ lines: lines.map((line) => `+${line}`), before: "", after: null }];
}

/**
 * The same piece with fewer lines around it. The next change may be one of
 * them, and has altered it since.
 */
function* narrower({ lines, before, after }) {
  yield { before, after };
  let rest = lines;
  while (rest[0]?.startsWith(" ") || rest.at(-1)?.startsWith(" ")) {
    rest = rest.slice(
      rest[0].startsWith(" ") ? 1 : 0,
      rest.at(-1).startsWith(" ") ? -1 : undefined,
    );
    yield piecesOf([{ lines: rest }])[0];
  }
}

/** The text without these changes, or null if that is not clear any more. */
function takeBack(text, pieces) {
  let result = `\n${text}\n`;
  for (const piece of [...pieces].reverse()) {
    let next = null;
    for (const { before, after } of narrower(piece)) {
      if (!after) break; // nothing left to recognise the place by
      const wanted = `\n${after}\n`;
      const at = result.indexOf(wanted);
      if (at === -1) continue;
      if (result.indexOf(wanted, at + 1) !== -1) break;
      next =
        result.slice(0, at) +
        (before === "" ? "\n" : `\n${before}\n`) +
        result.slice(at + wanted.length);
      break;
    }
    if (next === null) return null;
    result = next;
  }
  return result.slice(1, -1);
}

module.exports = { piecesOf, piecesOfDiff, pieceOfNew, takeBack };

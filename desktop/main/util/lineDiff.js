"use strict";

/** The differing line ranges [a0,a1) -> [b0,b1) of two texts (Myers). */
function changedRanges(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  const whole = [{ a0: start, a1: endA, b0: start, b1: endB }];
  if (n === 0 || m === 0) return whole;

  const max = n + m;
  // shortcut: texts with over 1000 changed lines go up as one block; correct, only coarser
  const limit = Math.min(max, 1000);
  let v = new Map([[1, 0]]);
  const trace = [];
  let found = false;
  for (let d = 0; d <= limit && !found; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1))
          ? v.get(k + 1)
          : v.get(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return whole;

  const ranges = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    v = trace[d];
    const k = x - y;
    const down =
      k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = v.get(prevK);
    const prevY = prevX - prevK;
    const a0 = start + prevX;
    const b0 = start + prevY;
    const a1 = down ? a0 : a0 + 1;
    const b1 = down ? b0 + 1 : b0;
    const next = ranges[0];
    if (next && next.a0 === a1 && next.b0 === b1) {
      next.a0 = a0;
      next.b0 = b0;
    } else {
      ranges.unshift({ a0, a1, b0, b1 });
    }
    x = prevX;
    y = prevY;
  }
  return ranges;
}

/**
 * Three-way merge by lines, as `git merge-file` does it: changes that overlap
 * or touch are a conflict unless both sides did the same.
 * @param {"mine"|"theirs"} [favor] settles conflicts
 * @return {{text: string, conflicts: boolean}}
 */
function merge3(baseText, mineText, theirsText, favor) {
  const split = (text) => (text === "" ? [] : text.split(/(?<=\n)/));
  const [base, mine, theirs] = [baseText, mineText, theirsText].map(split);
  const sides = [changedRanges(base, mine), changedRanges(base, theirs)];
  const out = [];
  let conflicts = false;
  let at = 0; // in base
  const moved = [0, 0]; // how far each side is shifted against base
  while (sides[0].length > 0 || sides[1].length > 0) {
    const from = Math.min(...sides.map((list) => list[0]?.a0 ?? Infinity));
    let to = from;
    const taken = [[], []];
    for (let grown = true; grown;) {
      grown = false;
      sides.forEach((list, side) => {
        while (list.length > 0 && list[0].a0 <= to) {
          const range = list.shift();
          taken[side].push(range);
          to = Math.max(to, range.a1);
          grown = true;
        }
      });
    }
    out.push(...base.slice(at, from));
    const versions = [mine, theirs].map((lines, side) => {
      const start = from + moved[side];
      for (const { a0, a1, b0, b1 } of taken[side]) {
        moved[side] += b1 - b0 - (a1 - a0);
      }
      return lines.slice(start, to + moved[side]);
    });
    at = to;
    if (taken[0].length === 0) out.push(...versions[1]);
    else if (taken[1].length === 0) out.push(...versions[0]);
    else conflicts = settle(out, versions, favor) || conflicts;
  }
  out.push(...base.slice(at));
  return { text: out.join(""), conflicts };
}

/** Both sides changed this place. Returns whether it stays a conflict. */
function settle(out, [mine, theirs], favor) {
  let start = 0;
  while (
    start < mine.length &&
    start < theirs.length &&
    mine[start] === theirs[start]
  )
    start++;
  let end = 0;
  while (
    end < mine.length - start &&
    end < theirs.length - start &&
    mine.at(-1 - end) === theirs.at(-1 - end)
  )
    end++;
  out.push(...mine.slice(0, start));
  const [a, b] = [mine, theirs].map((lines) =>
    lines.slice(start, lines.length - end),
  );
  const open = a.length > 0 || b.length > 0;
  if (open && favor) out.push(...(favor === "mine" ? a : b));
  else if (open) {
    const block = (lines) => {
      const text = lines.join("");
      return text === "" || text.endsWith("\n") ? text : `${text}\n`;
    };
    out.push(`<<<<<<< Mac\n${block(a)}=======\n${block(b)}>>>>>>> Overleaf\n`);
  }
  out.push(...mine.slice(mine.length - end));
  return open && !favor;
}

module.exports = { changedRanges, merge3 };

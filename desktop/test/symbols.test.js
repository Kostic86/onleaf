"use strict";
// The symbol palette: TeX has to know every command, and the package named in
// the tooltip has to be the one that is needed.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const symbols = Object.values(
  require("../../services/web/modules/desktop/frontend/js/components/symbols.json"),
).flat();

const noTex = spawnSync("pdflatex", ["--version"]).error;

/** The commands that TeX complains about, each one in a line of its own. */
function rejected(rows, packages) {
  const dir = fs.mkdtempSync(Path.join(os.tmpdir(), "symbols-"));
  try {
    const head = `\\documentclass{article}${packages.map((name) => `\\usepackage{${name}}`).join("")}\\begin{document}`;
    const lines = rows.map(([command]) => `$${command}$`);
    fs.writeFileSync(
      Path.join(dir, "main.tex"),
      [head, ...lines, "\\end{document}", ""].join("\n"),
    );
    const { stdout } = spawnSync(
      "pdflatex",
      ["-interaction=nonstopmode", "-file-line-error", "main.tex"],
      { cwd: dir, encoding: "latin1" },
    );
    assert.match(stdout, /Output written/);
    const numbers = [...stdout.matchAll(/main\.tex:(\d+): /g)].map((match) =>
      Number(match[1]),
    );
    return rows.filter((_, i) => numbers.includes(i + 2)).map(([name]) => name);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("each symbol is there once, with one character", () => {
  const commands = symbols.map(([command]) => command);
  assert.equal(new Set(commands).size, commands.length);
  for (const [command, character] of symbols) {
    assert.equal([...character].length, 1, command);
  }
});

test("TeX sets every symbol with the package named", { skip: noTex }, () => {
  const plain = symbols.filter(([, , , needs]) => !needs);
  const extra = symbols.filter(([, , , needs]) => needs);
  assert.deepEqual(rejected(plain, []), []);
  for (const name of new Set(extra.map(([, , , needs]) => needs))) {
    const rows = extra.filter(([, , , needs]) => needs === name);
    assert.deepEqual(rejected(rows, [name]), []);
    // and not without it: otherwise the tooltip asks for too much
    assert.deepEqual(
      rejected(rows, []),
      rows.map(([command]) => command),
    );
  }
});

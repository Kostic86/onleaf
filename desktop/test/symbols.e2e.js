"use strict";
// The symbol palette of the built app, in a folder without any server:
//   PLAYWRIGHT=<path of playwright-core> node test/symbols.e2e.js <folder for screenshots>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { _electron } = require(process.env.PLAYWRIGHT || "playwright-core");

const shots = process.argv[2];
const APP = process.env.APP || Path.join(__dirname, "../dist/Onleaf.app");

(async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(Path.join(os.tmpdir(), "onleaf-symbols-")),
  );
  const folder = Path.join(root, "Paper");
  fs.mkdirSync(folder);
  const file = Path.join(folder, "main.tex");
  fs.writeFileSync(
    file,
    "\\documentclass{article}\n\\begin{document}\nHere: $x$\n\\end{document}\n",
  );
  const app = await _electron.launch({
    executablePath: Path.join(
      APP,
      "Contents/MacOS",
      Path.basename(APP, ".app"),
    ),
    args: ["--use-mock-keychain", "--lang=en", folder],
    env: { ...process.env, LOCALLEAF_USER_DATA: Path.join(root, "userdata") },
  });
  const shot = async (page, name) => {
    await page.waitForTimeout(500);
    if (shots) await page.screenshot({ path: Path.join(shots, name) });
  };
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.click(".cm-line >> text=Here:");
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowLeft"); // between x and $
    await page.getByRole("button", { name: "Insert symbol" }).click();
    await page.getByRole("tab", { name: "Greek" }).waitFor();
    await shot(page, "symbols.png");
    await page.getByRole("button", { name: "\\alpha", exact: true }).click();
    // the cursor is back in the text, after the symbol
    await page.keyboard.type(" y");

    const search = page.getByRole("searchbox", { name: "Search symbols" });
    await search.fill("kleiner gleich");
    await page.getByRole("button", { name: "\\leqslant" }).hover();
    await page.waitForSelector("text=needs \\usepackage{amssymb}");
    await shot(page, "symbols-search.png");
    await page.getByRole("button", { name: "\\leq", exact: true }).click();
    const expected = "Here: $x\\alpha y\\leq$";
    for (let i = 0; i < 80; i++) {
      if (fs.readFileSync(file, "utf8").includes(expected)) break;
      await page.waitForTimeout(100);
    }
    assert.ok(fs.readFileSync(file, "utf8").includes(expected));

    await search.fill("zzz");
    await page.waitForSelector("text=No symbol found");
    await page.getByRole("tab", { name: "Arrows" }).click();
    await page.getByRole("button", { name: "\\mapsto" }).waitFor();
    assert.equal(await search.inputValue(), "");
    await search.press("Escape");
    await search.waitFor({ state: "detached" });
    console.log("OK");
  } catch (error) {
    const page = app.windows()[0];
    if (shots) await page?.screenshot({ path: Path.join(shots, "failed.png") });
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})();

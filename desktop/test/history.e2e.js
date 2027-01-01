"use strict";
// The history view of the built app, in a folder without any server:
//   PLAYWRIGHT=<path of playwright-core> node test/history.e2e.js <folder for screenshots>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { _electron } = require(process.env.PLAYWRIGHT || "playwright-core");

const shots = process.argv[2];
const APP = process.env.APP || Path.join(__dirname, "../dist/Onleaf.app");

(async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(Path.join(os.tmpdir(), "onleaf-history-")),
  );
  const folder = Path.join(root, "Paper");
  fs.mkdirSync(folder);
  const file = Path.join(folder, "main.tex");
  const first =
    "\\documentclass{article}\n\\begin{document}\nThe first words.\n\\end{document}\n";
  fs.writeFileSync(file, first);
  const app = await _electron.launch({
    executablePath: Path.join(
      APP,
      "Contents/MacOS",
      Path.basename(APP, ".app"),
    ),
    args: ["--use-mock-keychain", "--lang=en", folder],
    env: { ...process.env, LOCALLEAF_USER_DATA: Path.join(root, "userdata") },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    const failed = [];
    page.on("response", (answer) => {
      if (answer.status() >= 400) failed.push(answer.url());
    });
    await page.click("text=The first words.");
    await page.keyboard.press("End");
    await page.keyboard.type(" And more of them.");
    for (let i = 0; i < 50; i++) {
      if (fs.readFileSync(file, "utf8").includes("more of them.")) break;
      await page.waitForTimeout(100);
    }
    const history = page.getByRole("button", { name: "History" });
    await history.first().click();
    await page.waitForSelector("text=Already there");
    await page.waitForSelector("[data-testid=history-version] >> nth=1");
    assert.equal(
      await page.locator("[data-testid=history-version]").count(),
      2,
    );
    await page.waitForSelector("text=And more of them.");
    await page.waitForTimeout(600);
    if (shots) await page.screenshot({ path: Path.join(shots, "history.png") });

    await page.click("[data-testid=history-version] >> nth=1");
    await page
      .getByRole("button", { name: /restore/i })
      .first()
      .click();
    await page
      .locator(".modal")
      .getByRole("button", { name: /restore/i })
      .click();
    for (let i = 0; i < 80; i++) {
      if (fs.readFileSync(file, "utf8") === first) break;
      await page.waitForTimeout(100);
    }
    assert.equal(fs.readFileSync(file, "utf8"), first);
    await page.waitForSelector(".cm-content >> text=The first words.");
    await page.waitForTimeout(600);
    if (shots) {
      await page.screenshot({ path: Path.join(shots, "history-back.png") });
    }
    const zip = await page.evaluate(async () => {
      const id = document.querySelector('meta[name="ol-project_id"]').content;
      const answer = await fetch(`/project/${id}/version/1/zip`);
      return [answer.status, (await answer.arrayBuffer()).byteLength > 100];
    });
    assert.deepEqual(zip, [200, true]);
    assert.deepEqual(failed, []);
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

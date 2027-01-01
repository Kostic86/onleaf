"use strict";
// Drives the built app against test/fakeOverleaf.js, the way of somebody who
// has never seen it. Not part of `npm test`:
//   PLAYWRIGHT=<path of playwright-core> node test/app.e2e.js <folder for screenshots>
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { _electron } = require(process.env.PLAYWRIGHT || "playwright-core");
const { FakeOverleaf, KEY, PROJECT_ID } = require("./fakeOverleaf");

const shots = process.argv[2];
const APP = process.env.APP || Path.join(__dirname, "../dist/Onleaf.app");
const began = Date.now();
const step = (text) =>
  console.log(`${((Date.now() - began) / 1000).toFixed(1)}s ${text}`);
async function until(what, check, seconds = 25) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out: ${what}`);
}

async function main() {
  const root = fs.realpathSync(
    fs.mkdtempSync(Path.join(os.tmpdir(), "localleaf-e2e-")),
  );
  const main =
    "\\documentclass{article}\n\\begin{document}\nEins.\n\nZwei.\n\nEnde.\n\\end{document}\n";
  const server = new FakeOverleaf({ "main.tex": main });
  server.live = true;
  await server.start();
  // A stand-in for an AI tool, and for the login shell that knows its folder.
  const bin = Path.join(root, "bin");
  fs.mkdirSync(bin);
  const script = (name, text) =>
    fs.writeFileSync(Path.join(bin, name), `#!/bin/sh\n${text}\n`, {
      mode: 0o755,
    });
  script(
    "claude",
    `printf 'in %s, app data %s\\n' "$PWD" "\${LOCALLEAF_USER_DATA:-hidden}"
echo "options $*"
stty size
read words
sed -i '' "s/Zwei\\./Zwei. $words/" main.tex
echo written
read nothing`,
  );
  // Codex gets a chat: it asks, changes the file and says so.
  fs.writeFileSync(
    Path.join(bin, "codex"),
    `#!${process.execPath}
const fs = require("fs");
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  if (m.method === "thread/start") out({ id: m.id, result: { thread: { id: "t" } } });
  if (m.method === "turn/start") {
    out({ id: m.id, result: { turn: { id: "u" } } });
    if (m.params.input[0].text === "Name it.") {
      const url = /http:[^"]+/.exec(process.argv.join(" "))[0];
      const call = { name: "label_version", arguments: { name: "From the chat" } };
      fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + process.env.PAPER_TOOLS_TOKEN },
        body: JSON.stringify({ id: 1, method: "tools/call", params: call }),
      })
        .then((answer) => answer.text())
        .then((text) => {
          out({ method: "item/agentMessage/delta", params: { itemId: "n", delta: text.includes("Labelled") ? "Named." : "Failed: " + text } });
          out({ method: "turn/completed", params: { turn: {} } });
        });
      return;
    }
    out({ id: 7, method: "item/commandExecution/requestApproval", params: { command: "texcount main.tex", reason: "To count" } });
  }
  if (m.id === 7) {
    if (!global.changed) {
      global.changed = true;
    const text = fs.readFileSync("main.tex", "utf8");
    fs.writeFileSync("main.tex", text.replace("Vom Werkzeug.", "Vom Chat."));
    const line = text.split("\\n").find((one) => one.includes("Vom Werkzeug."));
    const diff = "@@ -1 +1 @@\\n-" + line + "\\n+" + line.replace("Werkzeug", "Chat") + "\\n";
    out({ method: "item/completed", params: { item: { type: "fileChange", id: "f", status: "completed", changes: [{ path: process.cwd() + "/main.tex", kind: { type: "update" }, diff }] } } });
    }
    out({ method: "item/agentMessage/delta", params: { itemId: "i", delta: "**Done**, answer was " + m.result.decision + ".\\n\\n- one\\n- <img src=x onerror=alert(1)>" } });
    out({ method: "turn/completed", params: { turn: {} } });
  }
});
`,
    { mode: 0o755 },
  );
  script("shell", `PATH="${bin}:$PATH"; eval "$2"`);
  const app = await _electron.launch({
    executablePath: Path.join(
      APP,
      "Contents/MacOS",
      Path.basename(APP, ".app"),
    ),
    // Every build has a new signature, and macOS would ask for the keychain.
    args: ["--use-mock-keychain", "--lang=en"],
    env: {
      ...process.env,
      SHELL: Path.join(bin, "shell"),
      LOCALLEAF_PROJECTS_DIR: Path.join(root, "Overleaf"),
      LOCALLEAF_USER_DATA: Path.join(root, "userdata"),
    },
  });
  try {
    await app.evaluate(({ dialog }) => {
      global.dialogs = [];
      global.nextAnswer = 0;
      dialog.showMessageBox = async (...args) => {
        global.dialogs.push(args.at(-1));
        return { response: global.nextAnswer };
      };
    });
    // macOS refuses the keychain, as it happened on somebody's Mac.
    if (process.env.NO_KEYCHAIN) {
      await app.evaluate(({ safeStorage }) => {
        safeStorage.isEncryptionAvailable = () => false;
        safeStorage.encryptString = safeStorage.decryptString = () => {
          throw new Error("no keychain");
        };
      });
    }
    // The end of loading never comes, as it happened on somebody's Mac.
    await app.evaluate(({ BrowserWindow }) => {
      const { loadURL } = BrowserWindow.prototype;
      global.neverLoaded = true;
      BrowserWindow.prototype.loadURL = function (url) {
        const loading = loadURL.call(this, url);
        const project = /^localleaf:.*\/project\/[0-9a-f]{24}/.test(url);
        return project && global.neverLoaded ? new Promise(() => {}) : loading;
      };
    });
    const dialogs = () => app.evaluate(() => global.dialogs.splice(0));
    /** Run code in the page of the server, wherever it is shown. */
    const inServerPage = (path, code) =>
      app.evaluate(
        ({ webContents }, [start, script]) => {
          const found = webContents
            .getAllWebContents()
            .find((c) => c.getURL().startsWith(start));
          return found ? found.executeJavaScript(script, true) : null;
        },
        [server.url + path, code],
      );
    const live = (code) => inServerPage(`/project/${PROJECT_ID}`, code);
    const liveText = () =>
      live(
        "window.overleaf?.unstable?.store.get('editor.view')?.state.doc.toString()",
      );
    const typeLive = (after, text) =>
      live(`(() => {
        const area = document.querySelector("textarea");
        const at = area.value.indexOf(${JSON.stringify(after)}) + ${after.length};
        area.setRangeText(${JSON.stringify(text)}, at, at, "end");
        area.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const visible = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((w) =>
          w.contentView.children.some(
            (v) =>
              v.webContents &&
              v.webContents !== w.webContents &&
              v.getVisible(),
          ),
        ),
      );
    const page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    const shot = async (name) => {
      // The native view is not part of the page: take the window as it is.
      const image = await app
        .evaluate(async ({ BrowserWindow }) => {
          const win =
            BrowserWindow.getAllWindows().find(
              (w) => w.contentView.children.length > 0,
            ) ?? BrowserWindow.getAllWindows()[0];
          const view = win.contentView.children.find(
            (v) => v.webContents && v.webContents !== win.webContents,
          );
          const source = view?.getVisible()
            ? view.webContents
            : win.webContents;
          return (await source.capturePage()).toPNG().toString("base64");
        })
        .catch(() => null);
      if (image)
        fs.writeFileSync(
          Path.join(shots, `${name}-view.png`),
          Buffer.from(image, "base64"),
        );
      await page.screenshot({ path: Path.join(shots, `${name}.png`) });
    };

    // ------------------------------------------------ address and sign-in
    await page.waitForSelector("#overleaf-address");
    await shot("1-start");
    const connect = async (address) => {
      await page.fill("#overleaf-address", address);
      await page.click("button[type=submit]");
    };
    await connect("www.overleaf.com");
    await page.waitForSelector(".desktop-overleaf-error");
    step(`overleaf.com: ${await page.textContent(".desktop-overleaf-error")}`);
    await connect(`${server.url}/project/123`);
    await page.click("text=Sign in");
    await until("sign-in window", () =>
      inServerPage(
        "/login",
        "!!document.querySelector('input[name=password]')",
      ),
    );
    await shot("2-connected");
    // A right click offers to paste the password.
    const menu = await app.evaluate(async ({ Menu, webContents }) => {
      const login = webContents
        .getAllWebContents()
        .find((c) => c.getURL().endsWith("/login"));
      const { x, y } = await login.executeJavaScript(
        `(({ x, y, width, height }) => ({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) }))(document.querySelector("input[name=password]").getBoundingClientRect())`,
      );
      const { popup } = Menu.prototype;
      const shown = new Promise((done) => {
        Menu.prototype.popup = function () {
          done(this.items.map(({ role }) => role).filter(Boolean));
        };
        setTimeout(done, 5000, null);
      });
      for (const type of ["mouseDown", "mouseUp"])
        login.sendInputEvent({ type, x, y, button: "right", clickCount: 1 });
      const roles = await shown;
      Menu.prototype.popup = popup;
      return roles;
    });
    assert.deepEqual(menu, ["cut", "copy", "paste", "selectall"]);
    await inServerPage(
      "/login",
      `document.querySelector("input[name=email]").value = "a@example.org";
      document.querySelector("input[name=password]").value = "test"; document.querySelector("form").submit()`,
    );
    await page.waitForSelector("text=Test: Paper/1");
    await shot("3-projects");
    step("connected, signed in, projects listed");
    if (process.env.NO_KEYCHAIN) {
      const [told, ...more] = await dialogs();
      assert.match(told.message, /keychain/);
      assert.deepEqual(more, []);
    }

    // --------------------------------------------------------------- live
    let at = Date.now();
    const since = () => `${((Date.now() - at) / 1000).toFixed(1)} s`;
    await page.click("text=Test: Paper/1");
    await until("live view", visible, 40);
    step(`live after ${since()}`);
    const folder = Path.join(root, "Overleaf", "Test- Paper-1");
    const file = Path.join(folder, "main.tex");
    const onDisk = () => fs.readFileSync(file, "utf8");
    const bar = () => page.textContent(".desktop-live-bar");
    assert.match(await bar(), /Live/);
    at = Date.now();
    await typeLive("Eins.", " Live.");
    await until("live text on the server", () =>
      server.text("main.tex").includes("Eins. Live."),
    );
    step(`typed live, on the server after ${since()}`);
    server.set(
      "main.tex",
      server.text("main.tex").replace("Ende.", "Ende (Clara)."),
    );
    await until("other's text in the page", async () =>
      (await liveText()).includes("(Clara)"),
    );
    await shot("4-live");

    // ---------------------------------------------------------- AI panel
    const inPanel = (code) =>
      app.evaluate(({ webContents }, script) => {
        const found = webContents
          .getAllWebContents()
          .find((c) => c.getURL().endsWith("/ai/panel.html"));
        return found ? found.executeJavaScript(script, true) : null;
      }, code);
    const pageWidth = () => live("window.innerWidth");
    const whole = await pageWidth();
    await page.click(".desktop-live-bar .desktop-ai-button");
    await until("the tools of the server", async () =>
      /Check references[^]*Word file/.test(
        await inPanel("document.body.innerText"),
      ),
    );
    await until("room beside it", async () => (await pageWidth()) < whole);
    const panelShot = async (name) => {
      const png = await app.evaluate(async ({ webContents }) => {
        const found = webContents
          .getAllWebContents()
          .find((c) => c.getURL().endsWith("/ai/panel.html"));
        return (await found.capturePage()).toPNG().toString("base64");
      });
      fs.writeFileSync(Path.join(shots, name), Buffer.from(png, "base64"));
    };
    await new Promise((done) => setTimeout(done, 300));
    await panelShot("4-tools.png");
    const press = (title) =>
      inPanel(
        `[...document.querySelectorAll("#tools button")]
          .find((one) => one.innerText.startsWith(${JSON.stringify(title)}))
          .click()`,
      );
    const toolSays = (what) =>
      until(`the tool says ${what}`, async () =>
        what.test(await inPanel("document.getElementById('tools').innerText")),
      );
    await press("Check references");
    await toolSays(/without an entry[^]*smiht[^]*≈ smith/);
    await panelShot("4-tool-answer.png");
    await press("main.tex:5");
    await until(
      "the line in the live page",
      async () => (await live("window.wentTo")) === 5,
    );
    await press("‹ Back");
    await toolSays(/Name this version/);
    await press("Name this version");
    await toolSays(/Submitted/);
    await inPanel(
      `document.querySelector("#tools input").value = "Eingereicht";
       document.querySelector("#tools form").requestSubmit()`,
    );
    await until("the label", () => server.label === "Eingereicht");
    await press("‹ Back");
    await toolSays(/Word file/);
    await app.evaluate(({ app: electronApp, shell }, folder) => {
      electronApp.setPath("downloads", folder);
      shell.showItemInFolder = () => {};
    }, root);
    await press("Word file");
    await toolSays(/Word file is ready/);
    await press("Save in Downloads");
    await toolSays(/Saved as Test- Paper-1 paper.docx/);
    assert.ok(fs.existsSync(Path.join(root, "Test- Paper-1 paper.docx")));
    await press("‹ Back");
    await toolSays(/Import from Word/);
    const word = Path.join(root, "Entwurf für Ä.docx");
    fs.writeFileSync(word, "PK");
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, word);
    await press("Import from Word");
    await toolSays(/Choose a file/);
    await press("Choose a file");
    await toolSays(/Entwurf-fur-A\.tex is in the project[^]*A note\./);
    await panelShot("4-tool-import.png");
    assert.equal(server.text("Entwurf-fur-A.tex"), "From Word.\n");
    await until("the new file in the folder", () =>
      fs.existsSync(Path.join(folder, "Entwurf-fur-A.tex")),
    );
    step("tools: references, jump, label, Word file, Word import");
    await inPanel("document.getElementById('tab-ai').click()");
    await until("the choice of AI", async () =>
      /Claude Code/.test(await inPanel("document.body.innerText")),
    );
    await new Promise((done) => setTimeout(done, 200));
    await panelShot("4-ai-choice.png");
    assert.equal(
      await inPanel("fetch('https://example.org').then(() => 1, () => 0)"),
      0,
    );
    await inPanel("document.querySelector('#chooser button').click()");
    const screen = () =>
      inPanel("terminal.selectAll(), terminal.getSelection()");
    await until("the tool", async () =>
      (await screen()).includes("app data hidden"),
    );
    assert.match(await screen(), /options --permission-mode acceptEdits/);
    assert.ok(
      (await screen())
        .replaceAll("\n", "")
        .includes(Path.join(root, "Overleaf")),
    );
    await app.evaluate(async ({ webContents }) => {
      const found = webContents
        .getAllWebContents()
        .find((c) => c.getURL().endsWith("/ai/panel.html"));
      found.focus();
      await found.insertText("Vom Werkzeug.");
      for (const type of ["keyDown", "char", "keyUp"])
        found.sendInputEvent({ type, keyCode: "Return" });
    });
    at = Date.now();
    await until("its words in the live page", async () =>
      (await liveText()).includes("Zwei. Vom Werkzeug."),
    );
    await panelShot("4-ai.png");
    step(`AI tool wrote into the folder, live after ${since()}`);
    // the chat
    await inPanel("document.getElementById('other').click()");
    await until(
      "the choice again",
      async () =>
        (await inPanel(
          "document.querySelectorAll('#chooser button').length",
        )) >= 2,
    );
    await inPanel("document.querySelectorAll('#chooser button')[1].click()");
    const chatText = () => inPanel("document.getElementById('log').innerText");
    await until("the chat", async () =>
      /Write a review/.test(await chatText()),
    );
    await panelShot("4-chat-start.png");
    await app.evaluate(async ({ webContents }) => {
      const found = webContents
        .getAllWebContents()
        .find((c) => c.getURL().endsWith("/ai/panel.html"));
      found.focus();
      await found.insertText("Please change it.");
      for (const type of ["keyDown", "char", "keyUp"])
        found.sendInputEvent({ type, keyCode: "Return" });
    });
    await until("its question", async () =>
      /run this command[^]*To count[^]*texcount main.tex/.test(
        await chatText(),
      ),
    );
    await panelShot("4-chat-question.png");
    const inChat = (title) =>
      inPanel(
        `[...document.querySelectorAll("#log button")]
          .find((one) => one.innerText === ${JSON.stringify(title)}).click()`,
      );
    await inChat("Allow once");
    await until("its answer", async () =>
      /Done, answer was accept/.test(await chatText()),
    );
    assert.equal(
      await inPanel("document.querySelectorAll('#log img').length"),
      0,
    );
    await until("the change in the live page", async () =>
      (await liveText()).includes("Zwei. Vom Chat."),
    );
    assert.deepEqual(server.suggested, ["main.tex"]);
    await panelShot("4-chat.png");
    await inChat("Undo");
    await until("undone", async () => /Undone/.test(await chatText()));
    // The tasks are still there for the next question.
    const pick = (title) =>
      inPanel(
        `[...document.querySelectorAll("#composer .task")].find((b) => b.textContent === ${JSON.stringify(title)} && b.offsetHeight > 0).click(); document.getElementById("message").value`,
      );
    const review = await pick("Write a review");
    assert.ok(review.length > 10);
    assert.ok(!(await pick("Shorten a passage")).includes(review));
    await inPanel('document.getElementById("message").value = "Only page 2."');
    assert.match(await pick("Write a review"), /.+\nOnly page 2\.$/s);
    const other = await pick("Shorten a passage");
    assert.ok(!other.includes(review) && other.endsWith("\nOnly page 2."));
    await panelShot("4-chat-tasks.png");
    await inPanel('document.getElementById("message").value = ""; true');
    await until("the old words in the live page", async () =>
      (await liveText()).includes("Zwei. Vom Werkzeug."),
    );
    // Allowed for the whole chat: the open question and all later ones.
    const sendInChat = (text) =>
      inPanel(
        `document.getElementById("message").value = ${JSON.stringify(text)}; document.getElementById("send").click()`,
      );
    const answers = async () =>
      (await chatText()).split("answer was accept").length - 1;
    await sendInChat("Once more.");
    await until("a second question", () =>
      inPanel("document.querySelectorAll('.question').length === 1"),
    );
    await panelShot("4-chat-allow.png");
    await inChat("Allow everything in this chat");
    await until("the second answer", async () => (await answers()) === 2);
    assert.ok(
      await inPanel("document.getElementById('all-allowed').offsetHeight > 0"),
    );
    await sendInChat("And again.");
    await until("the third answer", async () => (await answers()) === 3);
    await panelShot("4-chat-all.png");
    await inPanel("document.getElementById('ask-again').click()");
    await sendInChat("Now ask.");
    await until("a question again", () =>
      inPanel("document.querySelectorAll('.question').length === 1"),
    );
    await inChat("Do not allow");
    await until("the refusal", async () =>
      /answer was decline/.test(await chatText()),
    );
    // A tool of the server, through the app
    await sendInChat("Name it.");
    await until("the question about the version", async () =>
      /May it name this version\?[^]*From the chat/.test(await chatText()),
    );
    await panelShot("4-chat-paper.png");
    assert.notEqual(server.label, "From the chat");
    await inChat("Allow once");
    await until("its name", async () => /Named\./.test(await chatText()));
    assert.equal(server.label, "From the chat");
    step("chat: question, change as a suggestion, undone, server tool");
    await page.click(".desktop-live-bar .desktop-ai-button");
    await until("whole width again", async () => (await pageWidth()) === whole);
    const locks = await live(`Promise.all([
      fetch("https://example.org").then(() => "open", () => "blocked"),
      Promise.resolve(typeof window.localleafBridge + typeof window.require + typeof window.process)])`);
    assert.deepEqual(locks, ["blocked", "undefinedundefinedundefined"]);
    step("the server's page reaches neither other hosts nor the app");

    // ------------------------------------------------- connection is lost
    server.cut();
    await typeLive("Zwei.", " Kurz vor dem Abbruch.");
    at = Date.now();
    await until(
      "local editor",
      async () =>
        !(await visible()) &&
        (await page.locator(".desktop-live-bar").count()) === 0,
    );
    await until("last words in the folder", () =>
      onDisk().includes("Kurz vor dem Abbruch."),
    );
    step(`local after ${since()}, with the last words`);
    await page.click('.cm-line:has-text("Eins. Live.")');
    await page.keyboard.press("End");
    await page.keyboard.type(" Offline.");
    await until("offline text on disk", () => onDisk().includes("Offline."));
    await page.keyboard.press("Meta+Enter");
    await until("PDF", () =>
      fs.existsSync(Path.join(folder, "build/main.pdf")),
    );
    await shot("5-local");
    const pill = () => page.textContent(".desktop-mode-pill [role=status]");
    await until("the pill", async () => (await pill()) === "Offline");
    step("compiled offline");
    at = Date.now();
    server.restore();
    await until("live again", visible, 60);
    const now = await liveText();
    for (const part of [
      "Eins. Live. Offline.",
      "Zwei. Kurz vor dem Abbruch.",
      "Ende (Clara).",
    ]) {
      assert.ok(now.includes(part), part);
      assert.equal(now.split(part).length, 2, `twice: ${part}`);
    }
    assert.equal(server.text("main.tex"), now);
    step(`live again after ${since()}, nothing lost or doubled`);
    assert.deepEqual(await dialogs(), []);

    // ------------------------------------------- offline by choice, conflict
    await page.click(".desktop-mode-pill-live");
    await until("local by choice", async () => !(await visible()));
    await until("the pill", async () => (await pill()) === "Offline");
    fs.writeFileSync(file, onDisk().replace("Ende (Clara).", "Ende (ich)."));
    server.set(
      "main.tex",
      server.text("main.tex").replace("Ende (Clara).", "Ende (Clara, neu)."),
    );
    await until(
      "question",
      async () =>
        (await page.textContent(".desktop-overleaf-status [role=status]")) ===
        "Question waiting",
      40,
    );
    await shot("6-question");
    // nothing in the toolbar may cover anything else, down to the smallest window
    for (const width of [720, 960, 1280]) {
      await app.evaluate(({ BrowserWindow }, w) => {
        BrowserWindow.getAllWindows()[0].setContentSize(w, 680);
      }, width);
      await page.waitForTimeout(500);
      await shot(`6-toolbar-${width}`);
      const covered = await page.evaluate(() => {
        const boxes = [
          ...document.querySelectorAll(
            ".ide-redesign-toolbar button, .ide-redesign-toolbar a, .desktop-toolbar-end button",
          ),
        ]
          .map((el) => [el.className, el.getBoundingClientRect()])
          .filter(([, r]) => r.width > 2);
        const found = [];
        boxes.forEach(([a, r], i) =>
          boxes.slice(i + 1).forEach(([b, q]) => {
            if (
              Math.min(r.right, q.right) - Math.max(r.left, q.left) > 1 &&
              Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 1
            )
              found.push(`${a} / ${b}`);
          }),
        );
        return found;
      });
      assert.deepEqual(covered, [], `toolbar at ${width}`);
    }
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setContentSize(960, 680);
    });
    await page.click("#project-title-options");
    await page.click("text=Go online");
    await page.waitForTimeout(6000);
    assert.equal(await visible(), false, "live although a question is open");
    await page.click(".desktop-overleaf-status");
    await until("live after the answer", visible, 60);
    const [conflict] = await dialogs();
    assert.match(await liveText(), /Ende \(Clara, neu\)\./);
    step(
      `conflict: ${JSON.stringify([conflict.message, conflict.buttons])}, live after the answer`,
    );

    // -------------------------------------------------------------- closing
    await typeLive("Ende", " zuletzt");
    await page.click(".desktop-live-bar-home");
    await page.waitForSelector("text=Test: Paper/1");
    await until("last words on the server", () =>
      server.text("main.tex").includes("Ende zuletzt"),
    );
    step("closed, the last words arrived");
  } catch (error) {
    const pages = await Promise.all(
      app
        .windows()
        .map(
          async (w) =>
            `${w.url()}: ${(await w.innerText("body").catch(() => "")).slice(0, 400)}`,
        ),
    );
    console.error("windows at the time:", pages);
    await app
      .windows()[0]
      ?.screenshot({ path: Path.join(shots, "failed.png") })
      .catch(() => {});
    throw error;
  } finally {
    await app.close();
    server.stop();
  }
  const leaks = fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => Path.join(entry.parentPath, entry.name))
    .filter((path) => fs.readFileSync(path).includes(KEY));
  assert.deepEqual(leaks, []);
  step("the key is nowhere in plain text");
  fs.rmSync(root, { recursive: true, force: true });
}

main().then(
  () => console.log("OK"),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

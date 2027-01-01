"use strict";
/*
 * The panel on the right for an AI tool: the command line program that the
 * user has installed and signed in to (Claude Code, Codex, ...) runs unchanged
 * in a terminal, in the folder of the project. This app knows no account of
 * it and gives it none of its own keys. What it writes to the folder gets to
 * the server like everything else there.
 *
 * It is a view of its own beside the editor, so that it stays when the window
 * changes between the live and the local one. Its page has no network and can
 * do nothing but what is listed in _listen().
 */
const fs = require("node:fs");
const Path = require("node:path");
const { session: electronSession, WebContentsView } = require("electron");
const { resolveTexEnvironment } = require("../project/TexEnvironment");
const { toolsIn, environmentFor } = require("./tools");
const { isInside } = require("../util/inside");
const { Chat } = require("./chat/Chat");
const { ProjectTools } = require("../tools/ProjectTools");

const TOP = 40; // the title bar
const MIN_WIDTH = 320;
const EDITOR_MIN_WIDTH = 480;
const PAGE = Path.join(__dirname, "panel.html");
const PRELOAD = Path.join(__dirname, "../../preload/ai.js");

const PANEL_TEXTS = Object.keys(require("../tools/strings.json").en)
  .filter((key) => key.startsWith("panel-"))
  .map((key) => key.slice("panel-".length));
const TASKS = ["review", "shorten", "language", "abstract", "keywords"];

class AiPanel {
  constructor(desktop) {
    this.desktop = desktop;
    this.tools = new ProjectTools(desktop);
    /** BrowserWindow -> its panel, also while it is hidden */
    this.panels = new Map();
  }

  get store() {
    return this.desktop.appState.store;
  }

  /** How much of a window the panel takes. */
  widthIn(win) {
    const panel = this.panels.get(win);
    if (!panel?.shown) return 0;
    const [width] = win.getContentSize();
    const wanted = this.store.get("aiPanelWidth") || 460;
    const most = Math.max(MIN_WIDTH, width - EDITOR_MIN_WIDTH);
    return Math.min(Math.max(wanted, MIN_WIDTH), most, width);
  }

  toggle(win) {
    const panel = this.panels.get(win) ?? this._create(win);
    if (!panel) return;
    panel.shown = !panel.shown;
    if (panel.shown) {
      win.contentView.addChildView(panel.view);
      panel.view.webContents.focus();
    } else {
      win.contentView.removeChildView(panel.view);
      win.webContents.focus();
    }
    this._layout(win);
  }

  /** The window shows another project, or none: the tool ends with it. */
  close(win) {
    const panel = this.panels.get(win);
    if (!panel) return;
    this.panels.delete(win);
    this._stop(panel);
    if (!win.isDestroyed()) {
      win.removeListener("resize", panel.resize);
      win.contentView.removeChildView(panel.view);
      this._layout(win);
    }
    if (!panel.view.webContents.isDestroyed()) panel.view.webContents.close();
  }

  closeAll() {
    for (const win of [...this.panels.keys()]) this.close(win);
  }

  _layout(win) {
    const width = this.widthIn(win);
    const panel = this.panels.get(win);
    if (panel?.shown) {
      const [all, height] = win.getContentSize();
      panel.view.setBounds({
        x: all - width,
        y: TOP,
        width,
        height: Math.max(0, height - TOP),
      });
      // It stays on top of a live page that was shown after it.
      win.contentView.addChildView(panel.view);
    }
    win.emit("localleaf-layout"); // the live page makes room
    this.desktop.sendCommand(win, "ai-width", width);
  }

  _create(win) {
    const session = this.desktop.getSession(win.localleafProjectId);
    if (!session) return null;
    const browserSession = electronSession.fromPartition("ai-panel");
    if (!this.locked) {
      this.desktop._lockDownSession(browserSession);
      this.locked = true;
    }
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        preload: PRELOAD,
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    const panel = {
      view,
      shown: false,
      rootPath: session.rootPath,
      pty: null,
      size: { cols: 80, rows: 24 },
      resize: () => this._layout(win),
    };
    this.panels.set(win, panel);
    win.on("resize", panel.resize);
    view.webContents.on("will-navigate", (event) => event.preventDefault());
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this._listen(win, panel);
    void view.webContents.loadFile(PAGE);
    return panel;
  }

  // ------------------------------------------------------------- its page

  _listen(win, panel) {
    const { ipc } = panel.view.webContents;
    ipc.handle("ai:state", () => this._state(panel));
    ipc.handle("ai:start", (_event, id) => this._start(panel, String(id)));
    ipc.on("ai:input", (_event, data) => panel.pty?.write(String(data)));
    ipc.on("ai:size", (_event, cols, rows) => {
      if (!(cols > 1 && cols < 1000 && rows > 1 && rows < 1000)) return;
      panel.size = { cols: Math.floor(cols), rows: Math.floor(rows) };
      panel.pty?.resize(panel.size.cols, panel.size.rows);
    });
    ipc.on("ai:stop", () => this._stop(panel));
    ipc.handle("chat:start", (_event, id) =>
      this._startChat(panel, String(id)),
    );
    ipc.handle("chat:selection", () =>
      this.desktop.live.selection(panel.rootPath),
    );
    ipc.on("chat:send", (_event, text, selection) =>
      panel.chat?.send(
        String(text),
        selection && {
          path: String(selection.path),
          line: Number(selection.line),
          text: String(selection.text),
        },
      ),
    );
    ipc.on("chat:answer", (_event, id, allowed) =>
      panel.chat?.answer(String(id), allowed === true),
    );
    ipc.on("chat:allow-all", (_event, on) => panel.chat?.allowAll(on === true));
    ipc.on("chat:interrupt", () => panel.chat?.interrupt());
    ipc.handle("chat:undo", (_event, id) =>
      panel.chat ? panel.chat.undo(String(id)) : false,
    );
    ipc.handle("chat:show", (_event, path, text) =>
      this._show(panel, String(path), String(text)),
    );
    ipc.on("chat:suggest", (_event, on) =>
      this.store.set("aiSuggest", on === true),
    );
    const { rootPath } = panel;
    ipc.handle("tools:list", () => this.tools.available(rootPath));
    ipc.handle("tools:choices", (_event, what) =>
      this.tools
        .choices(rootPath, String(what))
        .catch((error) => ({ failed: this.tools._error(error) })),
    );
    ipc.handle("tools:run", (_event, name, value) =>
      this.tools.run(rootPath, String(name), value),
    );
    ipc.handle("tools:add", (_event, work) =>
      this.tools.addFromZotero(rootPath, Object(work)),
    );
    ipc.handle("tools:import", () => this.tools.importWord(rootPath, win));
    ipc.handle("tools:save", (_event, file) =>
      this.tools.save(rootPath, Object(file)),
    );
    ipc.handle("tools:jump", (_event, path, line) =>
      this.desktop.live.jump(rootPath, String(path), Number(line)),
    );
    ipc.on("ai:hide", () => panel.shown && this.toggle(win));
    ipc.on("ai:widen", (_event, by) => {
      if (!Number.isFinite(by)) return;
      this.store.set("aiPanelWidth", Math.round(this.widthIn(win) + by));
      this._layout(win);
    });
  }

  async _tools() {
    const { texBinDir } = this.desktop.appState.getCompileSettings();
    // The PATH of the login shell: an app from the Dock has nearly none.
    const { PATH, dirs } = await resolveTexEnvironment({
      customBinDir: texBinDir,
    });
    return { PATH, tools: toolsIn(dirs) };
  }

  async _state(panel) {
    const { tools } = await this._tools();
    const t = (key, values) => this.desktop.live.t(key, values);
    const texts = { title: t("ai") };
    for (const name of PANEL_TEXTS) texts[name] = t(`panel-${name}`);
    for (const name of [
      "choose",
      "about",
      "warning",
      "none",
      "none-detail",
      "again-ai",
      "ended",
      "other",
      "hide",
      "failed",
    ]) {
      texts[name] = t(`ai-${name}`, { folder: Path.basename(panel.rootPath) });
    }
    return {
      texts,
      tools: tools.map(({ id, name }) => ({
        id,
        name,
        chat: this._canChat(id),
      })),
      tasks: TASKS.map((name) => ({
        title: t(`task-${name}`),
        text: t(`task-${name}-text`),
      })),
      suggest: this.store.get("aiSuggest") !== false,
      last: this.store.get("aiTool") ?? null,
      running: panel.pty !== null,
    };
  }

  /** Go to the line with this text. */
  async _show(panel, path, text) {
    const file = Path.join(panel.rootPath, path);
    if (!isInside(panel.rootPath, file) || !fs.existsSync(file)) return false;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const line = lines.indexOf(text) + 1;
    return (
      line > 0 && (await this.desktop.live.jump(panel.rootPath, path, line))
    );
  }

  /**
   * Anthropic lets other apps start Claude Code as it is, but not offer a
   * front end of their own for a Claude subscription without its consent. So
   * Claude gets the chat only where the user switched it on by hand:
   * "claudeChat": true in settings.json.
   */
  _canChat(id) {
    return (
      Chat.supports(id) &&
      (id !== "claude" || this.store.get("claudeChat") === true)
    );
  }

  _sessionOf({ rootPath }) {
    return [...this.desktop.sessions.values()].find(
      (session) => session.rootPath === rootPath,
    );
  }

  /** The paper on the server that a chat may work on, if there is one. */
  _paperOf(rootPath) {
    const { overleaf } = this.desktop;
    const link = overleaf.linkOf(rootPath);
    if (!link || !overleaf.hasKey) return undefined;
    return {
      projectId: link.projectId,
      client: () => overleaf.clientFor(rootPath),
      sync: () => overleaf.syncSilently(rootPath),
    };
  }

  /** Returns an error text, or nothing. */
  async _startChat(panel, id) {
    const { PATH, tools } = await this._tools();
    const tool = tools.find((one) => one.id === id);
    if (!tool || !this._canChat(id)) return "not found";
    this._stop(panel);
    const contents = panel.view.webContents;
    const { overleaf } = this.desktop;
    try {
      const chat = new Chat({
        id,
        path: tool.path,
        rootPath: panel.rootPath,
        env: environmentFor(process.env, PATH),
        folders: overleaf,
        paper: this._paperOf(panel.rootPath),
        emit: (event) => {
          if (event.type === "change")
            this._sessionOf(panel)?.history.note("ai");
          if (panel.chat === chat && !contents.isDestroyed()) {
            contents.send("chat:event", event);
          }
        },
      });
      panel.chat = chat;
      await chat.start();
      overleaf.suggesters.set(
        panel.rootPath,
        (path) =>
          this.store.get("aiSuggest") !== false && chat.touched.has(path),
      );
    } catch (error) {
      return error.message;
    }
    this.store.set("aiTool", id);
  }

  /** Returns an error text, or nothing. */
  async _start(panel, id) {
    const { PATH, tools } = await this._tools();
    const tool = tools.find((one) => one.id === id);
    if (!tool || !fs.existsSync(panel.rootPath)) return "not found";
    this._stop(panel);
    const contents = panel.view.webContents;
    const send = (...args) => {
      if (!contents.isDestroyed()) contents.send(...args);
    };
    try {
      const pty = require("node-pty").spawn(tool.path, tool.args ?? [], {
        name: "xterm-256color",
        cwd: panel.rootPath,
        env: environmentFor(process.env, PATH),
        ...panel.size,
      });
      panel.pty = pty;
      pty.onData((data) => panel.pty === pty && send("ai:data", data));
      pty.onExit(() => {
        if (panel.pty !== pty) return;
        panel.pty = null;
        send("ai:ended");
      });
    } catch (error) {
      return error.message;
    }
    this.store.set("aiTool", id);
  }

  _stop(panel) {
    const { pty, chat } = panel;
    panel.pty = panel.chat = null;
    chat?.stop();
    try {
      pty?.kill();
    } catch {
      // it has ended by itself
    }
  }
}

module.exports = { AiPanel };

"use strict";
/*
 * The connected Overleaf server as the app shows it: address, sign-in, the
 * live editor in project windows, and the switch to the local editor.
 * Syncing folders is in ../sync/SyncController.js.
 */
const Path = require("node:path");
const { createHash } = require("node:crypto");
const {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  session: electronSession,
  WebContentsView,
} = require("electron");
const { normalizeAddress, probeServer } = require("./serverAddress");
const { ServerAccount } = require("./ServerAccount");
const { log } = require("../util/log");
const { LiveView } = require("./LiveView");
const { ModeSwitch } = require("./ModeSwitch");
const { FolderHost } = require("./FolderHost");
const { languageFor, text } = require("./texts");

/** The address as a window title, with a warning if it is not encrypted. */
function addressOf(url) {
  try {
    const { protocol, origin, host } = new URL(url);
    return protocol === "https:" ? host : `⚠ ${origin}`;
  } catch {
    return "…";
  }
}

const BAR_HEIGHT = 40; // the bar that the local page shows above the live view
const REACHABLE_TIMEOUT_MS = 3000;

/**
 * Runs in the page of an editor, Overleaf's own or the local one, which are
 * the same: what is selected there.
 */
const SELECTION = `(() => {
  const store = window.overleaf?.unstable?.store;
  const view = store?.get("editor.view");
  if (!view) return null;
  const { from, to } = view.state.selection.main;
  return {
    name: store.get("editor.open_doc_name") ?? "",
    docId: window.__localleafDoc?.shown ?? null,
    line: view.state.doc.lineAt(from).number,
    text: view.state.sliceDoc(from, Math.min(to, from + 8000)),
  };
})()`;

class LiveController {
  /** @param {import('../DesktopApp').DesktopApp} desktop */
  constructor(desktop) {
    this.desktop = desktop;
    /** @type {Map<string, {session, locks, account}>} by origin */
    this.connections = new Map();
    /** @type {Map<string, {mode: ModeSwitch, link: object}>} by folder */
    this.open = new Map();
    /** @type {Map<string, BrowserWindow>} without a folder, by project */
    this.onlineWindows = new Map();
    /** Folder -> when something was last typed in the local editor. */
    this.typedAt = new Map();
  }

  get store() {
    return this.desktop.appState.store;
  }

  get language() {
    return languageFor(this.store.get("language") || app.getLocale());
  }

  t(key, values) {
    return text(this.language, key, values);
  }

  // ---------------------------------------------------------------- server

  /** { origin, sync: "ok"|"missing" } or null */
  get server() {
    // The first versions knew one server and only stored its key.
    const first = this.firstServer;
    const server =
      this.store.get("overleafServer") ||
      (first ? { origin: first, sync: "ok" } : null);
    try {
      if (server) normalizeAddress(server.origin);
      return server;
    } catch {
      return null; // the rules have become stricter
    }
  }

  /** The only server of the first versions, whose folders do not name one. */
  get firstServer() {
    const known = this.store.get("overleafFirstServer");
    if (known !== undefined) return known;
    const [origin = null] = Object.keys(this.store.get("overleafKeys") || {});
    this.store.set("overleafFirstServer", origin);
    return origin;
  }

  get signedIn() {
    return Boolean(
      this.server && this.store.get("overleafSignedIn") === this.server.origin,
    );
  }

  status() {
    const { server } = this;
    return {
      server: server && { ...server, host: new URL(server.origin).host },
      signedIn: this.signedIn,
      language: this.language,
    };
  }

  async setServer(address) {
    const { origin } = normalizeAddress(address);
    const found = await probeServer(origin);
    this.store.set("overleafServer", {
      origin: found.origin,
      sync: found.sync,
    });
    this.desktop.refreshMenu();
  }

  async forgetServer() {
    await this.signOut();
    this.store.set("overleafServer", null);
    this.desktop.refreshMenu();
  }

  connection() {
    const { origin } = this.server;
    let connection = this.connections.get(origin);
    if (!connection) {
      // A partition of its own: cookies of one server never reach another, and
      // the app's own pages keep their complete network lock.
      const name = createHash("sha256")
        .update(origin)
        .digest("hex")
        .slice(0, 16);
      const session = electronSession.fromPartition(`persist:overleaf-${name}`);
      const locks = LiveView.lockDown(session, origin);
      const account = new ServerAccount({
        origin,
        session,
        openWindow: ({ parent }) => this._signInWindow(session, parent),
      });
      connection = { session, locks, account };
      this.connections.set(origin, connection);
    }
    return connection;
  }

  _signInWindow(session, parent) {
    const win = new BrowserWindow({
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      width: 560,
      height: 760,
      webPreferences: { session, sandbox: true, contextIsolation: true },
    });
    const { locks } = this.connection();
    const { webContents } = win;
    // Single sign-on leads through other addresses: only this window may go
    // there, and only as long as it is open.
    locks.setSignInContents(webContents.id);
    win.once("closed", () => locks.setSignInContents(null));
    // A password is typed here: always say where.
    const showAddress = () => {
      if (!win.isDestroyed()) win.setTitle(addressOf(webContents.getURL()));
    };
    win.on("page-title-updated", (event) => event.preventDefault());
    webContents.on("did-navigate", showAddress);
    webContents.on("did-start-navigation", showAddress);
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    return win;
  }

  async signIn(parent) {
    if (this.signingIn) return; // its window is open
    this.signingIn = true;
    try {
      await this._signIn(parent);
    } finally {
      this.signingIn = false;
    }
  }

  async _signIn(parent) {
    const { origin } = this.server;
    const { account } = this.connection();
    const sync = this.desktop.overleaf;
    // Another server may be chosen meanwhile. What belongs to this one must
    // not reach the other.
    const check = () => {
      if (this.server?.origin !== origin) {
        throw Object.assign(new Error("server changed"), {
          code: "sign-in-cancelled",
        });
      }
    };
    await account.signIn(parent);
    check();
    this.store.set("overleafSignedIn", origin);
    this.desktop.refreshMenu();
    // overleaf-mcp may have been installed since the address was entered.
    const found = await probeServer(origin).catch(() => null);
    check();
    if (found) {
      this.store.set("overleafServer", { ...this.server, sync: found.sync });
    }
    if (sync.hasKey) {
      // It may have been revoked or have expired on the server.
      const error = await sync
        .client()
        .listProjects()
        .then(
          () => null,
          (problem) => problem,
        );
      check();
      if (error?.kind === "auth") sync.forgetKey();
    }
    await this._ensureKey();
    check();
    this._resumeOpenFolders();
  }

  /** Get the key for syncing from the server, if it has one to give. */
  async _ensureKey() {
    const { overleaf } = this.desktop;
    const { origin, sync } = this.server;
    if (sync !== "ok" || overleaf.hasKey) return;
    // Two clicks must not make two keys.
    this.makingKey ??= this.connection()
      .account.createSyncKey()
      .then((key) => overleaf.setKey(origin, key))
      .finally(() => {
        this.makingKey = null;
      });
    const stored = await this.makingKey;
    log("key", stored ? "stored" : "only until the app quits");
    if (stored || this.toldKeychain) return;
    this.toldKeychain = true;
    void dialog.showMessageBox({
      type: "info",
      message: this.t("keychain"),
      detail: this.t("keychain-detail"),
    });
  }

  /** Folders that were open before the sign-in. */
  _resumeOpenFolders() {
    for (const [id, session] of this.desktop.sessions) {
      const win = this.desktop.projectWindows.get(id);
      if (!win || win.isDestroyed()) continue;
      this.desktop.overleaf.startAuto(session.rootPath);
      this.start(session.rootPath, win);
      void this.open.get(session.rootPath)?.mode.tick();
    }
  }

  async signOut() {
    if (!this.server) return;
    await this.stopAll();
    this.desktop.overleaf.stopAll();
    const key = this.desktop.overleaf.forgetKey();
    this.store.set("overleafSignedIn", null);
    const { account } = this.connection();
    const revoked = await account.revokeSyncKey(key);
    const { host, origin } = new URL(this.server.origin);
    if (key && !revoked) {
      void dialog.showMessageBox({
        type: "warning",
        message: this.t("key-not-revoked", { host }),
        detail: this.t("key-not-revoked-detail", {
          address: `${origin}/mcp/keys`,
        }),
      });
    }
    await account.signOut();
    this.desktop.refreshMenu();
    for (const win of BrowserWindow.getAllWindows()) this._sendMode(win);
  }

  /** The server says that the sign-in has ended. */
  _signedOut() {
    this.store.set("overleafSignedIn", null);
    this.desktop.refreshMenu();
  }

  async listProjects() {
    const { overleaf } = this.desktop;
    if (this.signedIn) {
      // Overleaf's own list does not say when a project was changed.
      const [projects, dated] = await Promise.all([
        this.connection().account.listProjects(),
        overleaf.hasKey
          ? overleaf
              .client()
              .listProjects()
              .catch(() => [])
          : [],
      ]);
      const dates = new Map(dated.map((item) => [item.id, item.lastUpdated]));
      return projects
        .map((item) => ({
          ...item,
          lastUpdated: item.lastUpdated ?? dates.get(item.id),
        }))
        .sort((a, b) =>
          (b.lastUpdated ?? "").localeCompare(a.lastUpdated ?? ""),
        );
    }
    const projects = await overleaf.client().listProjects();
    return projects.map(({ id, name, lastUpdated }) => ({
      id,
      name,
      lastUpdated,
    }));
  }

  // -------------------------------------------------------------- projects

  async openProject(projectId, win) {
    const project = (await this.listProjects()).find(
      ({ id }) => id === projectId,
    );
    if (!project) throw new Error(this.t("project-gone"));
    if (this.signedIn) {
      await this._ensureKey().catch((error) => log("key", error));
    }
    if (this.desktop.overleaf.hasKey) {
      return await this.desktop.overleaf.openProject(project, win);
    }
    this._openOnlineOnly(project);
    return true;
  }

  /** Without overleaf-mcp there is no folder: a plain window, online only. */
  _openOnlineOnly({ id, name }) {
    const open = this.onlineWindows.get(id);
    if (open) return open.focus();
    log("open", "online only");
    const host = addressOf(this.server.origin);
    const dark = nativeTheme.shouldUseDarkColors;
    const win = new BrowserWindow({
      width: 1440,
      height: 900,
      title: `${name} (${host})`,
      backgroundColor: dark ? "#1b222c" : "#ffffff",
    });
    this.onlineWindows.set(id, win);
    win.once("closed", () => this.onlineWindows.delete(id));
    // Until Overleaf is there, which may take a while.
    win.on("page-title-updated", (event) => event.preventDefault());
    const style = `margin:0;height:100vh;display:grid;place-items:center;font:16px system-ui;color:${dark ? "#fff" : "#1b222c"}`;
    win
      .loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(`<body style="${style}">${this.t("opening")}`)}`,
      )
      .catch(() => {});
    const live = this._createView(win, id, { top: 0 });
    live.on("left", () => win.close());
    live.on("signed-out", () => {
      this._signedOut();
      win.close();
    });
    win.once("closed", () => live.destroy());
    live.load().then(
      () => live.show(live.area()),
      async (error) => {
        if (win.isDestroyed()) return;
        await dialog.showMessageBox(win, {
          type: "warning",
          message: this._errorText(error),
        });
        win.close();
      },
    );
  }

  _errorText(error) {
    return error.code
      ? this.t(error.code, this.status().server ?? {})
      : error.message;
  }

  /** A hidden live view in a window; `area()` is where it belongs. */
  _createView(win, projectId, { top }) {
    const { session } = this.connection();
    const view = new WebContentsView({
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        // It has to go on sending while it is hidden.
        backgroundThrottling: false,
      },
    });
    const live = new LiveView({
      window: win,
      view,
      session,
      origin: this.server.origin,
      projectId,
      openExternal: (url) => this.desktop._openExternal(url),
      saveDialogPath: (name) => Path.join(app.getPath("downloads"), name),
    });
    live.area = () => {
      const [all, height] = win.getContentSize();
      const width = all - this.desktop.ai.widthIn(win);
      return { x: 0, y: top, width, height: Math.max(0, height - top) };
    };
    const resize = () => live.setBounds(live.area());
    win.on("resize", resize);
    win.on("localleaf-layout", resize);
    const destroy = live.destroy.bind(live);
    live.destroy = () => {
      if (!win.isDestroyed()) {
        win.removeListener("resize", resize);
        win.removeListener("localleaf-layout", resize);
      }
      destroy();
    };
    live.on("other-project", (id) => {
      void this.openProject(id, null).catch(() => {});
    });
    return live;
  }

  // ------------------------------------------------------- live and local

  /** A folder was opened: show it live whenever the server can be reached. */
  start(rootPath, win) {
    const link = this.desktop.overleaf.linkOf(rootPath);
    if (!link || this.open.has(rootPath)) return;
    const host = this._hostFor(rootPath, link, win);
    const mode = new ModeSwitch({
      createLive: () => {
        const live = this._createView(win, link.projectId, { top: BAR_HEIGHT });
        const show = live.show.bind(live);
        live.show = () => {
          show(live.area());
          live.focus();
        };
        live.on("left", () => this._closeProject(win));
        live.on("signed-out", () => this._signedOut());
        live.on("crashed", () => void mode.pageGone());
        return live;
      },
      host,
      onError: (error) => log("switch", error),
      onMode: (now) => {
        log("mode", now);
        this._sendMode(win);
        this.desktop.overleaf._sendState(rootPath);
      },
    });
    this.open.set(rootPath, { mode, link });
    // The page may have asked before there was an answer.
    this._sendMode(win);
    log(
      "open",
      `signed in ${this.signedIn}, key ${this.desktop.overleaf.hasKey}`,
    );
    host.announceCopies();
    void mode.start();
  }

  /** The folder is closed. Resolves when the page's last text is safe. */
  async stop(rootPath) {
    const entry = this.open.get(rootPath);
    if (!entry) return;
    // It stays in the list meanwhile, so that nothing syncs the folder.
    await entry.mode.stop();
    if (this.open.get(rootPath) === entry) this.open.delete(rootPath);
    this.typedAt.delete(rootPath);
  }

  async stopAll() {
    await Promise.allSettled(
      [...this.open.keys()].map((path) => this.stop(path)),
    );
  }

  blocksSync(rootPath) {
    return Boolean(this.open.get(rootPath)?.mode.blocksSync);
  }

  retry(rootPath) {
    void this.open.get(rootPath)?.mode.retry();
  }

  noteTyping(rootPath) {
    this.typedAt.set(rootPath, performance.now());
  }

  async setOffline(rootPath, offline) {
    const mode = this.open.get(rootPath)?.mode;
    if (!mode) return;
    await mode.setOffline(offline);
    this._sendMode(this.desktop.overleaf.windowFor(rootPath));
  }

  /** What the page's bar shows. */
  modeOf(rootPath) {
    const entry = this.open.get(rootPath);
    return {
      mode: entry?.mode.mode ?? "local",
      to: entry?.mode.to ?? "local",
      canGoLive: Boolean(entry) && this.signedIn,
      wantsOffline: Boolean(entry?.mode.wantsOffline),
      projectName: entry?.link.name ?? "",
    };
  }

  _sendMode(win) {
    const session = win && this.desktop.getSession(win.localleafProjectId);
    if (!session) return;
    this.desktop.sendCommand(
      win,
      "overleaf-mode",
      this.modeOf(session.rootPath),
    );
  }

  /** { path, line, text } of what is selected in the editor, or null. */
  async selection(rootPath) {
    const mode = this.open.get(rootPath)?.mode;
    const live = mode?.mode === "live" ? mode.live : null;
    const contents = live
      ? live.view.webContents
      : this.desktop.overleaf.windowFor(rootPath)?.webContents;
    try {
      const found = await contents.executeJavaScript(SELECTION);
      const text = String(found?.text ?? "");
      if (text.trim() === "") return null;
      const path = live && mode.paths.get(found.docId);
      return {
        path: path || String(found.name),
        line: Number(found.line),
        text,
      };
    } catch {
      return null;
    }
  }

  /** Show a place in the editor that is open now, live or local. */
  async jump(rootPath, path, line) {
    const mode = this.open.get(rootPath)?.mode;
    if (mode?.mode === "live") {
      const tree = (await mode.live.readTree()) ?? mode.paths;
      const found = [...tree].find(([, one]) => one === path);
      return Boolean(found) && (await mode.live.goTo(found[0], line));
    }
    const win = this.desktop.overleaf.windowFor(rootPath);
    const session = win && this.desktop.getSession(win.localleafProjectId);
    const node = session?.tree.findByPath(path);
    if (!node) return false;
    this.desktop.sendCommand(win, "open-doc", { id: node.id, line });
    return true;
  }

  _closeProject(win) {
    if (!win.isDestroyed()) win.loadURL("localleaf://app/project");
  }

  async _reachable() {
    try {
      const response = await this.connection().session.fetch(
        `${this.server.origin}/status`,
        {
          signal: AbortSignal.timeout(REACHABLE_TIMEOUT_MS),
        },
      );
      return response.ok;
    } catch {
      return false;
    }
  }

  _hostFor(rootPath, link, win) {
    return new FolderHost({
      rootPath,
      projectId: link.projectId,
      folders: this.desktop.overleaf,
      reachable: () => this._reachable(),
      mayGoLive: () =>
        // Without a sign-in or key there is nothing to switch to.
        this.signedIn &&
        this.desktop.overleaf.hasKey &&
        // Paused: what is written stays on this Mac.
        !this.desktop.overleaf.autos.get(rootPath)?.paused &&
        !this.desktop.overleaf.asking.has(rootPath),
      idleMs: () =>
        performance.now() - (this.typedAt.get(rootPath) ?? -Infinity),
      openLocal: (path, cursor) => {
        const session = this.desktop.getSession(win.localleafProjectId);
        const node = session?.tree.findByPath(path);
        if (!node) return;
        this.desktop.sendCommand(win, "open-doc", { id: node.id, cursor });
      },
      onCopy: (name, file) => {
        const options = {
          type: "warning",
          message: this.t("copy-kept", { name }),
          detail: this.t("copy-kept-detail", { path: file }),
        };
        if (win.isDestroyed()) void dialog.showMessageBox(options);
        else void dialog.showMessageBox(win, options);
      },
    });
  }
}

module.exports = { LiveController };

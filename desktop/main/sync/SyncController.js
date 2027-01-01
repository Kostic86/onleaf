"use strict";
/*
 * The Overleaf account and syncing as the app shows them: access key, project
 * list, dialogs. The sync itself is in ProjectSync.js.
 */
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { BrowserWindow, dialog, safeStorage } = require("electron");
const { AutoSync } = require("./AutoSync");
const { OverleafClient, OverleafClientError } = require("./OverleafClient");
const {
  ProjectSync,
  localSignature,
  patchSignature,
} = require("./ProjectSync");
const { ServerView } = require("./ServerView");
const {
  list,
  describePlaces,
  describeError,
  describeResult,
} = require("./reports");
const { log } = require("../util/log");

const PROJECTS_DIR =
  process.env.LOCALLEAF_PROJECTS_DIR || Path.join(os.homedir(), "Overleaf");

function folderName(projectName) {
  const name = projectName
    .normalize("NFC")
    .replace(/[/:\\\0-\x1f]/g, "-")
    .replace(/^[.\s]+|\s+$/g, "")
    .slice(0, 100);
  return name || "Project";
}

class SyncController {
  /** @param {import('../DesktopApp').DesktopApp} desktop */
  constructor(desktop) {
    this.desktop = desktop;
    /**
     * Keys in use, by server; null: stored, but macOS does not hand it out.
     * @type {Map<string, string | null>}
     */
    this.keys = new Map();
    /** @type {Map<string, ProjectSync>} one per folder, so syncs never overlap */
    this.syncs = new Map();
    /** Folder -> the last of what waits for its turn there. */
    this.queues = new Map();
    /** Folder -> (path) => are changes of this file suggestions? */
    this.suggesters = new Map();
    /** @type {Map<string, AutoSync>} one per open folder of a project */
    this.autos = new Map();
    /** @type {Map<string, ServerView>} what is known of their projects */
    this.views = new Map();
    /** Folders whose sync by hand is running, perhaps with an open dialog. */
    this.asking = new Set();
  }

  // --------------------------------------------------------------- account

  get server() {
    return this.desktop.live.server;
  }

  t(key, values) {
    return this.desktop.live.t(key, values);
  }

  // Keys are stored per server: one is never sent to another address.
  get _keys() {
    return this.desktop.appState.store.get("overleafKeys") || {};
  }

  /** Whether folders can be synced with the current server. */
  get hasKey() {
    return Boolean(this.server && this._key(this.server.origin));
  }

  _key(origin) {
    const stored = this._keys[origin];
    if (!this.keys.has(origin) && stored) {
      let key = null;
      try {
        key = safeStorage.decryptString(Buffer.from(stored, "base64"));
      } catch (error) {
        log("keychain", error);
      }
      this.keys.set(origin, key);
    }
    return this.keys.get(origin) ?? null;
  }

  /**
   * `origin`: the server that made the key, whatever is connected by now.
   * Returns whether it is stored. macOS may refuse the keychain, above all
   * after an update of an app without Apple's signature; the key is then only
   * kept until the app quits, never written down without encryption.
   */
  async setKey(origin, key) {
    await new OverleafClient({ serverUrl: origin, key }).listProjects();
    this.keys.set(origin, key);
    let stored = false;
    try {
      if (safeStorage.isEncryptionAvailable()) {
        this.desktop.appState.store.set("overleafKeys", {
          ...this._keys,
          [origin]: safeStorage.encryptString(key).toString("base64"),
        });
        stored = true;
      }
    } catch (error) {
      log("keychain", error);
    }
    this._restartAutos();
    return stored;
  }

  /** Returns the key that was stored, to revoke it on the server. */
  forgetKey() {
    let key = null;
    try {
      key = this.client().key;
    } catch {
      // there is none
    }
    this.keys.delete(this.server?.origin);
    const { [this.server?.origin]: _removed, ...others } = this._keys;
    this.desktop.appState.store.set("overleafKeys", others);
    this._restartAutos();
    return key;
  }

  client() {
    const key = this.server && this._key(this.server.origin);
    if (!key) throw new OverleafClientError("Not signed in.", "auth");
    return new OverleafClient({ serverUrl: this.server.origin, key });
  }

  /** For a folder's project; fails once another server is connected. */
  clientFor(rootPath) {
    if (!this.linkOf(rootPath)) {
      throw new OverleafClientError("Another server is connected.", "auth");
    }
    return this.client();
  }

  /**
   * The project a folder belongs to, if it is one of the current server.
   * Folders of the first versions do not name a server; they belong
   * to the one that was the only one then.
   */
  linkOf(rootPath) {
    const link = ProjectSync.readLink(rootPath);
    if (!link || !this.server) return null;
    if (!link.server) {
      link.server = this.desktop.live.firstServer;
      if (!link.server) return null;
      ProjectSync.link(rootPath, {
        id: link.projectId,
        name: link.name,
        server: link.server,
      });
    }
    return link.server === this.server.origin ? link : null;
  }

  // -------------------------------------------------------------- projects

  _folderFor({ id, name }) {
    fs.mkdirSync(PROJECTS_DIR, { recursive: true });
    for (const entry of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
      const path = Path.join(PROJECTS_DIR, entry.name);
      if (entry.isDirectory() && this.linkOf(path)?.projectId === id) {
        return path;
      }
    }
    let path = Path.join(PROJECTS_DIR, folderName(name));
    if (fs.existsSync(path)) path += ` (${id.slice(-6)})`;
    if (fs.existsSync(path)) throw new Error(this.t("folder-exists", { path }));
    fs.mkdirSync(path);
    ProjectSync.link(path, { id, name, server: this.server.origin });
    return path;
  }

  /**
   * Open a project. Its folder is brought up to date first, so that work goes
   * on from what is online.
   */
  async openProject(project, win) {
    const rootPath = fs.realpathSync(this._folderFor(project));
    const done = await this.syncFolder(rootPath, { win, notes: false });
    const hasFiles = fs.existsSync(
      Path.join(rootPath, ".overleaf-sync", "base"),
    );
    if (!done && !hasFiles) return false;
    return await this.desktop.openFolder(rootPath, { win });
  }

  windowFor(rootPath, fallback) {
    for (const [id, session] of this.desktop.sessions) {
      if (session.rootPath === rootPath) {
        return this.desktop.projectWindows.get(id) || fallback;
      }
    }
    return fallback;
  }

  async _ask(rootPath, fallback, options) {
    const win = this.windowFor(rootPath, fallback);
    // The window is gone: no further questions, everything stays as it is.
    if (win?.isDestroyed()) return options.cancelId ?? 0;
    if (!win || win.isDestroyed()) {
      return (await dialog.showMessageBox(options)).response;
    }
    // A window that is closed takes its question with it: nothing is decided.
    const closed = Promise.withResolvers();
    const onClosed = () => closed.resolve({ response: options.cancelId ?? 0 });
    win.once("closed", onClosed);
    try {
      const answer = dialog.showMessageBox(win, options);
      return (await Promise.race([answer, closed.promise])).response;
    } finally {
      if (!win.isDestroyed()) win.removeListener("closed", onClosed);
    }
  }

  // ---------------------------------------------------------------- syncing

  /** Run one sync, after the one that may be running for this folder. */
  async _run(rootPath, options) {
    return await this.exclusive(rootPath, () =>
      this._runNow(rootPath, options),
    );
  }

  /** One after the other: syncs, and what the switch writes to the folder. */
  exclusive(rootPath, work) {
    const before = this.queues.get(rootPath) ?? Promise.resolve();
    const now = before.then(work, work);
    this.queues.set(rootPath, now);
    return now;
  }

  async _runNow(rootPath, { bySwitch = false, ...answers }) {
    if (!bySwitch && this.desktop.live.blocksSync(rootPath)) {
      // The switch began while this waited for its turn or the server.
      throw new OverleafClientError("The live page comes first.", "busy");
    }
    const client = this.clientFor(rootPath);
    const { projectId } = ProjectSync.readLink(rootPath);
    const view = this.views.get(rootPath) || new ServerView(client, projectId);
    view.client = client; // the key may have changed
    this.views.set(rootPath, view);
    const signature = localSignature(rootPath);
    const sync = new ProjectSync({
      rootPath,
      client,
      view,
      ...answers,
      onLocalWrite: () => this.filesChanged(rootPath),
      // While the live editor is open, only a tool writes to the folder.
      suggests: (path) =>
        !bySwitch &&
        this.desktop.live.modeOf(rootPath).mode === "live" &&
        Boolean(this.suggesters.get(rootPath)?.(path)),
    });
    this.syncs.set(rootPath, sync);
    const result = await sync.sync();
    return {
      ...result,
      version: view.version,
      // as before the sync, except for what the sync wrote itself: what was
      // typed meanwhile still counts as new
      signature: patchSignature(signature, result.written),
    };
  }

  /** Files were written from here: an open local editor has to show them. */
  filesChanged(rootPath) {
    for (const session of this.desktop.sessions.values()) {
      if (session.rootPath === rootPath) {
        session.history.note("online");
        session.documents.checkExternalChanges();
        session.tree.scheduleRescan();
      }
    }
  }

  isRunning(rootPath) {
    return Boolean(this.syncs.get(rootPath)?.running);
  }

  /** Wait for what is under way in this folder. */
  async settled(rootPath) {
    await this.queues.get(rootPath)?.catch(() => {});
  }

  /** Sync without asking: what needs an answer is left as it is. */
  async _runSilently(rootPath, options) {
    return await this._run(rootPath, {
      ...options,
      resolveConflict: async () => "skip",
      confirmDelete: async () => "later",
    });
  }

  /** Start syncing an opened folder by itself, if it belongs to a project. */
  startAuto(rootPath) {
    const link = this.linkOf(rootPath);
    if (!link || !this.hasKey || this.autos.has(rootPath)) return;
    const auto = new AutoSync({
      signature: () => localSignature(rootPath),
      readVersion: async () => {
        const client = this.clientFor(rootPath);
        const view = this.views.get(rootPath);
        if (!view) return (await client.history(link.projectId)).version;
        view.client = client;
        return await view.poll();
      },
      sync: () => this.syncSilently(rootPath),
      isBusy: () =>
        this.asking.has(rootPath) || this.desktop.live.blocksSync(rootPath),
      isFocused: () => {
        const focused = BrowserWindow.getFocusedWindow();
        return Boolean(focused) && focused === this.windowFor(rootPath);
      },
      onState: () => this._sendState(rootPath),
    });
    this.autos.set(rootPath, auto);
    if (this._pausedFolders.includes(rootPath)) auto.setPaused(true);
    void auto.start();
  }

  async syncSilently(rootPath, options) {
    const result = await this._runSilently(rootPath, options);
    const { attention, retry } = describeResult((key) => key, result);
    const { version, signature } = result;
    return { attention, retry, version, signature };
  }

  /** The folder was closed: send what was typed last. */
  stopAuto(rootPath) {
    const auto = this.autos.get(rootPath);
    if (!auto) return;
    this.autos.delete(rootPath);
    this.views.delete(rootPath);
    auto.stop();
    if (!auto.paused && this.hasKey && fs.existsSync(rootPath) && auto.dirty) {
      this._runSilently(rootPath).catch(() => {}); // the next opening catches up
    }
  }

  /** The server is left: nothing of it may go on with the next one. */
  stopAll() {
    for (const auto of this.autos.values()) auto.stop();
    this.autos.clear();
    this.views.clear();
  }

  /** Before quitting: send what was typed last, but do not wait for ever. */
  async flush(timeoutMs = 5000) {
    const open = [...this.autos].filter(
      ([, auto]) => auto.dirty && !auto.paused && !auto.unreachable,
    );
    if (open.length === 0 || !this.hasKey) return;
    const runs = open.map(async ([rootPath, auto]) => {
      const { signature } = await this._runSilently(rootPath);
      auto.syncedSignature = signature;
    });
    let timer;
    const timeout = new Promise((done) => {
      timer = setTimeout(done, timeoutMs);
    });
    await Promise.race([Promise.allSettled(runs), timeout]);
    clearTimeout(timer);
  }

  get needsFlush() {
    return [...this.autos.values()].some((auto) => auto.dirty && !auto.paused);
  }

  get _pausedFolders() {
    return this.desktop.appState.store.get("overleafPaused") || [];
  }

  setPaused(rootPath, paused) {
    const others = this._pausedFolders.filter((path) => path !== rootPath);
    this.desktop.appState.store.set(
      "overleafPaused",
      paused ? [...others, rootPath] : others,
    );
    this.autos.get(rootPath)?.setPaused(paused);
    if (!paused) void this.desktop.live.retry(rootPath);
  }

  /** What the editor's toolbar shows; null: not a folder of a project. */
  folderState(rootPath) {
    if (!this.autos.has(rootPath)) return null;
    if (this.asking.has(rootPath)) return "syncing";
    // The folder waits for the live page's last words: see ModeSwitch.js.
    if (this.desktop.live.blocksSync(rootPath)) return "offline";
    return this.autos.get(rootPath).state;
  }

  _sendState(rootPath) {
    this.desktop.sendCommand(
      this.windowFor(rootPath),
      "overleaf-state",
      this.folderState(rootPath),
    );
  }

  _restartAutos() {
    for (const auto of this.autos.values()) {
      auto.reset();
      void auto.tick();
    }
  }

  /**
   * Sync by hand: asks about conflicts and deletions, and reports what is left
   * open. Returns whether the sync ran through.
   */
  async syncFolder(rootPath, { win, notes = true } = {}) {
    if (this.asking.has(rootPath)) return false; // its dialogs are still open
    const ask = (options) => this._ask(rootPath, win, options);
    if (!this.linkOf(rootPath)) {
      const other = ProjectSync.readLink(rootPath)?.server;
      const key = other ? "other-server" : "no-project";
      const host = other && new URL(other).host;
      await ask({
        type: "info",
        message: this.t(key, { host }),
        detail: this.t(`${key}-detail`),
      });
      return false;
    }
    if (this.desktop.live.blocksSync(rootPath)) {
      // See ModeSwitch.js: now the same words could arrive twice.
      await ask({
        type: "info",
        message: this.t("wait-for-server"),
        detail: this.t("wait-for-server-detail"),
      });
      return false;
    }
    this.asking.add(rootPath);
    this._sendState(rootPath);
    this.views.get(rootPath)?.invalidate();
    try {
      const report = describeResult(
        this.t.bind(this),
        await this._run(rootPath, {
          resolveConflict: (conflict) => this._resolveConflict(ask, conflict),
          confirmDelete: (request) => this._confirmDelete(ask, request),
        }),
      );
      if (report.attention || report.retry || (notes && report.notes)) {
        await ask({
          type: "warning",
          message: report.message,
          detail: report.detail,
        });
      }
      return true;
    } catch (error) {
      const { host } = this.server ?? {};
      if (error.kind === "busy") {
        await ask({
          type: "info",
          message: this.t("wait-for-server"),
          detail: this.t("wait-for-server-detail"),
        });
        return false;
      }
      await ask({
        type: "warning",
        ...describeError(this.t.bind(this), error, host),
      });
      return false;
    } finally {
      this.asking.delete(rootPath);
      const auto = this.autos.get(rootPath);
      this._sendState(rootPath);
      if (auto && !auto.paused) {
        auto.reset(); // shows the state after the answers
        void auto.tick();
      }
      // Questions may have been what kept the folder from going live.
      this.desktop.live.retry(rootPath);
    }
  }

  async _resolveConflict(ask, { path, places, localDeleted, remoteDeleted }) {
    const t = this.t.bind(this);
    let what = t("conflict-whole");
    if (localDeleted) what = t("conflict-deleted-here");
    else if (remoteDeleted) what = t("conflict-deleted-there");
    else if (places) what = describePlaces(t, places);
    const options = [
      ["theirs", t(remoteDeleted ? "delete-here-too" : "take-online")],
      ["mine", t(localDeleted ? "delete-there-too" : "take-mine")],
      ...(places ? [["markers", t("take-both")]] : []),
      ["skip", t("later")],
    ];
    // Only a version of the text may be preselected, never a deletion.
    const defaultId = remoteDeleted ? options.length - 1 : 0;
    const response = await ask({
      type: "question",
      message: t("conflict", { path }),
      detail: `${what}\n\n${t("conflict-backup")}`,
      buttons: options.map(([, label]) => label),
      defaultId,
      cancelId: options.length - 1,
    });
    return options[response][0];
  }

  async _confirmDelete(ask, { side, paths }) {
    const t = this.t.bind(this);
    const local = side === "local";
    const response = await ask({
      type: "question",
      message: t(local ? "ask-delete-here" : "ask-delete-there"),
      detail: `${list(t, paths)}\n\n${t("delete-backup")}`,
      buttons: [
        t("later"),
        t(local ? "keep-upload" : "keep-download"),
        t("delete"),
      ],
      defaultId: 0,
      cancelId: 0,
    });
    return ["later", "restore", "delete"][response];
  }
}

module.exports = { SyncController };

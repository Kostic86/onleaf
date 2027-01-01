"use strict";
/*
 * What ModeSwitch.js needs to know and do around a project folder. Without
 * Electron, so that the tests run exactly this.
 */
const fs = require("node:fs");
const Path = require("node:path");
const { ProjectSync, SYNC_DIR, assertInside } = require("../sync/ProjectSync");
const { log } = require("../util/log");
const { mergeTexts } = require("../sync/merge");

const COPIES = Path.join("backup", "online-editor");
const UNSAVED = "unsaved-";

class FolderHost {
  /**
   * @param {object} options
   * @param {string} options.rootPath
   * @param {string} options.projectId
   * @param {object} options.folders the SyncController
   * @param {() => Promise<boolean>} options.reachable
   * @param {() => boolean} options.mayGoLive
   * @param {() => number} options.idleMs since the last local typing
   * @param {(path: string, cursor: number) => void} options.openLocal
   * @param {(name: string, file: string) => void} options.onCopy
   */
  constructor(options) {
    Object.assign(this, options);
  }

  /** Is this path still a document of the project, as far as is known? */
  hasDocument(path) {
    const { entries } = this;
    return !entries || entries.get(path) === "doc";
  }

  /** What the server was last known to have; a new object after any change. */
  get entries() {
    return this.folders.views.get(this.rootPath)?.entries ?? null;
  }

  readServer(path) {
    return this.folders
      .clientFor(this.rootPath)
      .readDocument(this.projectId, path);
  }

  /** The text of the last sync, as Overleaf has it (no CRLF). */
  _base(path) {
    try {
      const file = Path.join(this.rootPath, SYNC_DIR, "base", path);
      return fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    } catch {
      return null;
    }
  }

  /**
   * The newest text that both the page and the folder come from. The folder
   * may be ahead of the page for a moment; its last sync counts only if the
   * page already has everything that came with it.
   */
  async commonText(path, pageText, agreed) {
    const base = this._base(path);
    if (base === null || base === agreed) return agreed;
    if (base === pageText) return base;
    if (agreed === null) return null;
    // A conflict means that the page lacks something of it.
    const { text, conflicts } = mergeTexts(agreed, base, pageText);
    return !conflicts && text === pageText ? base : agreed;
  }

  async handOver(path, text, agreed) {
    await this.folders.exclusive(this.rootPath, () =>
      ProjectSync.handOver(this.rootPath, path, text, agreed),
    );
    this.folders.filesChanged(this.rootPath);
  }

  /**
   * Put the text on disk now: finding out where it belongs and a sync that
   * hangs may take longer than an app has that quits. Returns how to drop it.
   */
  keepUnsaved(path, text) {
    const copy = this._writeCopy(path, text, UNSAVED);
    return () => fs.rmSync(copy, { force: true });
  }

  /** Copies of an app that quit before it could put them where they belong. */
  announceCopies() {
    const dir = Path.join(this.rootPath, SYNC_DIR, COPIES);
    if (!fs.existsSync(dir)) return;
    try {
      assertInside(this.rootPath, Path.join(dir, UNSAVED));
    } catch {
      return; // a link to somewhere else
    }
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(UNSAVED)) continue;
      const file = Path.join(dir, name.slice(UNSAVED.length));
      if (fs.existsSync(file)) continue;
      fs.renameSync(Path.join(dir, name), file);
      this.onCopy(name.replace(/^unsaved-\d+-/, ""), file);
    }
  }

  async confirm(path, text) {
    await this.folders.exclusive(this.rootPath, async () =>
      ProjectSync.confirm(this.rootPath, path, text),
    );
  }

  /** For text that could not be put where it belongs. */
  async keepCopy(path, text) {
    this.onCopy(Path.basename(path), this._writeCopy(path, text));
  }

  _writeCopy(path, text, prefix = "") {
    const dir = Path.join(this.rootPath, SYNC_DIR, COPIES);
    let file;
    let stamp = Date.now();
    do {
      const name = `${prefix}${stamp++}-${Path.basename(path)}`;
      file = Path.join(dir, name);
    } while (fs.existsSync(file));
    assertInside(this.rootPath, file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  dirty() {
    return Boolean(this.folders.autos.get(this.rootPath)?.dirty);
  }

  /** "synced": nothing is open, and nothing was typed meanwhile. */
  async sync() {
    const result = await this.folders.syncSilently(this.rootPath, {
      bySwitch: true,
    });
    if (result.attention) {
      log("sync", "waits for an answer");
      return "attention";
    }
    if (result.retry) {
      log("sync", "not complete");
      return "error";
    }
    this.folders.autos.get(this.rootPath)?.adopt(result);
    return this.dirty() ? "error" : "synced";
  }
}

module.exports = { FolderHost };

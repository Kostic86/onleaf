"use strict";
/*
 * Keeps a folder in step with an Overleaf project. The folder
 * .overleaf-sync/ inside it holds
 *   state.json   which project this is
 *   base/        every file as both sides last had it
 *   backup/      what a sync replaced or removed, one folder per sync
 *   sent/        what is being sent, until its arrival is confirmed
 *
 * base/ only moves on for a file once both sides have it, so a sync that is
 * cut off anywhere can simply run again.
 */
const fs = require("node:fs");
const Path = require("node:path");
const FileTypes = require("../project/FileTypes");
const { requireVendored } = require("../util/vendor");
const { ServerView } = require("./ServerView");
const { decodeFile, encodeFile } = require("../project/Documents");
const {
  CONFLICT_MARKER,
  asText,
  same,
  decide,
  mergeTexts,
  buildEdits,
  conflictPlaces,
} = require("./merge");

// What Overleaf itself opens as text. FileTypes.js knows more types than that.
const { DEFAULT_TEXT_EXTENSIONS, DEFAULT_EDITABLE_FILENAMES } = requireVendored(
  "text_file_defaults.js",
);

const SYNC_DIR = ".overleaf-sync";
const MAX_ROUNDS = 3;
const ASTRAL = /[\u{10000}-\u{10ffff}]/u;
// Files that Overleaf refuses from outside (fileIgnorePattern in
// services/web/config/settings.defaults.js).
const REFUSED =
  /(^|\/)\.(?!latexmkrc$)[^/]*$|\.(dvi|aux|log|toc|out|pdfsync|synctex|synctex\(busy\)|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|doc|docx|gz|swp)$/i;

/** Why a path cannot be synced, or null. */
function pathProblem(path) {
  const parts = path.split("/");
  if (
    path.startsWith("/") ||
    /[\0\\]/.test(path) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    return "unsafe path";
  }
  const name = parts.pop();
  if (
    // A Mac takes Build for build.
    parts.some((part) => FileTypes.isIgnoredDirectory(part.toLowerCase())) ||
    FileTypes.isIgnoredFile(name.toLowerCase())
  ) {
    return "hidden in this app";
  }
  return null;
}

/** A folder in the project may be a symlink to somewhere else. */
function assertInside(rootPath, absPath) {
  let dir = Path.dirname(absPath);
  while (!fs.existsSync(dir)) dir = Path.dirname(dir);
  const root = fs.realpathSync(rootPath);
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + Path.sep)) {
    throw new Error("lies outside the project folder");
  }
  if (fs.lstatSync(absPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("is a symbolic link on this Mac");
  }
}

/** For paths that a server names: where they are below a folder, or throws. */
function safePath(rootPath, path) {
  const problem = pathProblem(path);
  if (problem) throw new Error(`${problem}: not written`);
  const absPath = Path.join(rootPath, path);
  assertInside(rootPath, absPath);
  for (const dir of ["base", "backup"]) {
    assertInside(rootPath, Path.join(rootPath, SYNC_DIR, dir, path));
  }
  return absPath;
}

function readOrNull(absPath) {
  try {
    return fs.readFileSync(absPath);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return null;
    throw error;
  }
}

function isTextInOverleaf(path) {
  const name = Path.basename(path).toLowerCase();
  return (
    DEFAULT_TEXT_EXTENSIONS.includes(Path.extname(name).slice(1)) ||
    DEFAULT_EDITABLE_FILENAMES.includes(name)
  );
}

function existsOnDisk(absPath) {
  try {
    return Boolean(fs.lstatSync(absPath, { throwIfNoEntry: false }));
  } catch (error) {
    if (error.code === "ENOTDIR") return false;
    throw error;
  }
}

const acceptLocal = (name, isDirectory) =>
  isDirectory
    ? !FileTypes.isIgnoredDirectory(name)
    : !FileTypes.isIgnoredFile(name);

const statLine = (rootPath, path) => {
  const stat = fs.statSync(Path.join(rootPath, path), {
    throwIfNoEntry: false,
  });
  return stat ? `${stat.size} ${stat.mtimeMs}` : null;
};

/** Changes whenever a file that is synced changes on disk. */
function localSignature(rootPath) {
  const files = listFiles(rootPath, acceptLocal);
  return joinSignature(files.map((path) => [path, statLine(rootPath, path)]));
}

const joinSignature = (entries) =>
  entries
    .filter(([, line]) => line !== null)
    .map(([path, line]) => `${path}\0${line}`)
    .sort()
    .join("\n");

/** The signature as it is after a sync wrote these files itself. */
function patchSignature(signature, written) {
  const entries = new Map(
    signature ? signature.split("\n").map((line) => line.split("\0")) : [],
  );
  for (const [path, line] of written) entries.set(path, line);
  return joinSignature([...entries]);
}

/** Delete a file, and the folders above it that are empty then. */
function removeFile(absPath, root) {
  fs.rmSync(absPath, { force: true });
  let dir = Path.dirname(absPath);
  while (dir.startsWith(root + Path.sep)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return; // not empty
    }
    dir = Path.dirname(dir);
  }
}

function writeAtomically(absPath, buffer) {
  fs.mkdirSync(Path.dirname(absPath), { recursive: true });
  const tmpPath = Path.join(Path.dirname(absPath), `.sync-${process.pid}.tmp`);
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, absPath);
}

/** All files below a folder as relative paths; symlinks are left out. */
function listFiles(root, accept = () => true) {
  const found = [];
  const walk = (relDir) => {
    const entries = fs.readdirSync(Path.join(root, relDir), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (accept(entry.name, true)) walk(relPath);
      } else if (entry.isFile() && accept(entry.name, false)) {
        found.push(relPath);
      }
    }
  };
  if (fs.existsSync(root)) walk("");
  return found;
}

class ProjectSync {
  /**
   * @param {object} options
   * @param {string} options.rootPath
   * @param {import('./OverleafClient').OverleafClient} options.client
   * @param {(conflict: {path: string, places: {mine: string, theirs: string}[] | null, localDeleted: boolean, remoteDeleted: boolean})
   *   => Promise<"mine"|"theirs"|"markers"|"skip">} options.resolveConflict
   * @param {(request: {side: "local"|"remote", paths: string[]}) => Promise<"delete"|"restore"|"later">} options.confirmDelete
   * @param {(path: string) => boolean} [options.suggests] send the edits of
   *   this document as suggestions
   * @param {() => void} [options.onLocalWrite] files on disk were changed
   * @param {ServerView} [options.view] what earlier syncs know of the server
   */
  constructor({
    rootPath,
    client,
    resolveConflict,
    confirmDelete,
    onLocalWrite,
    suggests = () => false,
    view = null,
  }) {
    this.rootPath = rootPath;
    this.client = client;
    this.resolveConflict = resolveConflict;
    this.confirmDelete = confirmDelete;
    this.onLocalWrite = onLocalWrite || (() => {});
    this.suggests = suggests;
    /** Lost edits found between two rounds: path -> base before them. */
    this.missing = new Map();
    this.view = view;
    this.syncDir = Path.join(rootPath, SYNC_DIR);
    this.baseDir = Path.join(this.syncDir, "base");
    this.sentDir = Path.join(this.syncDir, "sent");
    this.running = null;
  }

  /** The project a folder belongs to: { projectId, name }, or null. */
  static readLink(rootPath) {
    const raw = readOrNull(Path.join(rootPath, SYNC_DIR, "state.json"));
    if (!raw) return null;
    try {
      const state = JSON.parse(raw.toString("utf8"));
      return /^[0-9a-f]{24}$/.test(state.projectId) ? state : null;
    } catch {
      return null;
    }
  }

  static link(rootPath, { id, name, server }) {
    const file = Path.join(rootPath, SYNC_DIR, "state.json");
    assertInside(rootPath, file);
    writeAtomically(
      file,
      JSON.stringify({ projectId: id, name, server }, null, 2),
    );
  }

  /**
   * Put the text that the live page shows into the folder. Both may have
   * changes the other lacks: `agreed` is the last text that page, server
   * and folder had in common.
   */
  static async handOver(rootPath, path, text, agreed) {
    const absPath = safePath(rootPath, path);
    const syncDir = Path.join(rootPath, SYNC_DIR);
    const basePath = Path.join(syncDir, "base", path);
    const local = readOrNull(absPath);
    if (same(local, Buffer.from(text, "utf8"))) return;
    let merged = text;
    const keepLocal = () => {
      const time = new Date().toISOString().replace(/[:.]/g, "-");
      writeAtomically(Path.join(syncDir, "backup", time, "mac", path), local);
    };
    if (local !== null && agreed === null) {
      // Nobody knows what the page had seen of this file. With an empty common
      // version the next sync asks, unless the server has the same text.
      keepLocal();
      writeAtomically(basePath, Buffer.alloc(0));
    } else if (local !== null) {
      const ancestor = agreed;
      const texts = [ancestor, asText(local) ?? "", text];
      const { conflicts } = await mergeTexts(...texts);
      // At the same place the page is newer: it is what was typed last.
      merged = (await mergeTexts(...texts, "theirs")).text;
      if (conflicts) {
        keepLocal();
        // Something of the last sync may be missing now. With the older common
        // text as base that is a question later, not a deletion.
        writeAtomically(basePath, Buffer.from(ancestor, "utf8"));
      }
    }
    const style =
      local === null ? { eol: "\n", bom: false } : decodeFile(local);
    writeAtomically(
      absPath,
      Buffer.from(encodeFile({ ...style, content: merged })),
    );
  }

  /** The server had this text, and so had this folder (see ModeSwitch.js). */
  static confirm(rootPath, path, text) {
    safePath(rootPath, path);
    writeAtomically(
      Path.join(rootPath, SYNC_DIR, "base", path),
      Buffer.from(text, "utf8"),
    );
  }

  /** Sync once. A call during a running sync returns that one. */
  sync() {
    this.running ||= this._sync().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async _sync() {
    const link = ProjectSync.readLink(this.rootPath);
    if (!link)
      throw new Error("This folder does not belong to an Overleaf project.");
    this.projectId = link.projectId;
    this.view ||= new ServerView(this.client, this.projectId);
    this.backupDir = Path.join(
      this.syncDir,
      "backup",
      new Date().toISOString().replace(/[:.]/g, "-"),
    );
    this.result = {
      pulled: [],
      pushed: [],
      merged: [],
      deletedLocal: [],
      deletedRemote: [],
      open: [], // conflicts and deletions that were left as they are
      skipped: [], // { path, reason, hidden }
      errors: [], // { path, message }
      unfinished: false,
      written: new Map(), // local path -> its state on disk after writing
    };
    this.errors = new Map();
    this.leftOpen = new Set();
    for (let round = 1; ; round++) {
      // Another round checks what was sent, and picks up what others typed.
      if (!(await this._round())) break;
      if (round === MAX_ROUNDS) {
        this.result.unfinished = true;
        break;
      }
    }
    this.result.errors = [...this.errors].map(([path, message]) => ({
      path,
      message,
    }));
    // Something is not as expected: look at everything next time.
    if (this.errors.size > 0 || this.result.unfinished) this.view.invalidate();
    for (const name of ["pulled", "pushed", "merged"]) {
      this.result[name] = [...new Set(this.result[name])];
    }
    return this.result;
  }

  // ------------------------------------------------------------- one round

  /** Returns whether another round is needed. */
  async _round() {
    await this._look();
    const { missing } = this;
    this.missing = new Map();
    const { access, entries, files: downloaded } = this.view;
    this.readOnly = access !== "owner" && access !== "readAndWrite";
    this.types = entries;
    this.result.skipped = [];

    // Files are matched the way a Mac's disk does it: without regard to upper
    // and lower case, and an umlaut may be stored in two parts.
    const nfc = (path) => path.normalize("NFC");
    const keyOf = (path) => nfc(path).toLowerCase();
    const skip = (path, reason, hidden = false) => {
      this.result.skipped.push({ path, reason, hidden });
      this.leftOpen.add(keyOf(path));
    };
    /** Map key -> path; two paths with one key would overwrite each other. */
    const index = (paths) => {
      const byKey = new Map();
      for (const path of paths) {
        const other = byKey.get(keyOf(path));
        if (other)
          skip(path, `differs from ${other} only in upper and lower case`);
        else byKey.set(keyOf(path), path);
      }
      return byKey;
    };
    const remoteNames = index(
      [...downloaded.keys()].filter((name) => {
        const problem = pathProblem(name);
        if (problem) skip(name, problem, true);
        return !problem;
      }),
    );
    // A listed file that is missing in the ZIP is a broken download, not a
    // deletion.
    for (const [name, type] of entries) {
      if (type !== "folder" && !downloaded.has(name)) {
        this.leftOpen.add(keyOf(name));
        this.errors.set(name, "missing in the download");
      }
    }
    const localNames = index(listFiles(this.rootPath, acceptLocal));
    const baseNames = index(listFiles(this.baseDir));
    if (baseNames.size > 0 && remoteNames.size === 0) {
      throw new Error(
        "The project on the server is empty. Nothing was changed.",
      );
    }
    if (baseNames.size > 0 && localNames.size === 0) {
      throw new Error("The folder on this Mac is empty. Nothing was changed.");
    }

    // A new file goes into the server's folder even if that is spelled
    // differently here.
    const folders = new Map();
    for (const [name, type] of entries) {
      if (type === "folder") folders.set(keyOf(name), name);
    }
    const inServerFolder = (path) => {
      for (
        let end = path.lastIndexOf("/");
        end > 0;
        end = path.lastIndexOf("/", end - 1)
      ) {
        const folder = folders.get(keyOf(path.slice(0, end)));
        if (folder) return folder + path.slice(end);
      }
      return path;
    };

    const plan = [];
    const keys = [baseNames, localNames, remoteNames].flatMap((m) => [
      ...m.keys(),
    ]);
    for (const key of new Set(keys)) {
      if (this.leftOpen.has(key)) continue;
      const [baseName, localName, remoteName] = [
        baseNames,
        localNames,
        remoteNames,
      ].map((names) => names.get(key));
      const path = nfc(remoteName ?? localName ?? baseName);
      if (!baseName && !remoteName && REFUSED.test(path)) {
        this.result.skipped.push({
          path,
          reason: "stays on this Mac, Overleaf does not take this type",
          hidden: true,
        });
        continue;
      }
      const localPath = localName ?? path;
      if (!localName && existsOnDisk(Path.join(this.rootPath, localPath))) {
        // There, but not as a plain file: that is no deletion.
        this.result.skipped.push({
          path,
          reason: "is a link or a folder on this Mac",
          hidden: false,
        });
        continue;
      }
      if (localName && remoteName && nfc(localName) !== nfc(remoteName)) {
        this.result.skipped.push({
          path: nfc(localName),
          reason: `is called ${remoteName} in Overleaf; only the name was left as it is`,
          hidden: false,
        });
      }
      const read = (dir, name) =>
        name ? readOrNull(Path.join(dir, name)) : null;
      const file = {
        key,
        path,
        localPath,
        remotePath: remoteName ?? inServerFolder(nfc(localName ?? baseName)),
        basePath: baseName ?? path,
        base: read(this.baseDir, baseName),
        local: read(this.rootPath, localName),
        remote: remoteName ? downloaded.get(remoteName) : null,
      };
      if (missing.has(file.remotePath)) {
        // Not there, so nothing of it counts: decide as before the sending.
        file.base = missing.get(file.remotePath);
        this._setBase(file, file.base);
      }
      this._recallSent(file);
      file.action = decide(file.base, file.local, file.remote);
      if (file.action !== "none") plan.push(file);
    }
    // Deletions on the server come last and only if everything else arrived: a
    // renamed file must be there under its new name first. Except where a
    // folder has to make room for a file.
    const makesRoom = ({ path }) =>
      plan.some((other) => path.startsWith(`${other.path}/`));
    const rank = (file) => {
      if (file.action === "delete-local") return 0;
      if (file.action === "delete-remote") return makesRoom(file) ? 0 : 2;
      return 1;
    };
    for (const file of plan) file.rank = rank(file);
    plan.sort((x, y) => x.rank - y.rank);

    for (const side of ["local", "remote"]) {
      const files = plan.filter((file) => file.action === `delete-${side}`);
      if (files.length === 0) continue;
      const paths = files.map((file) => file.path);
      const blocked = side === "remote" && this.readOnly;
      const answer = blocked
        ? "later"
        : await this.confirmDelete({ side, paths });
      for (const file of files) {
        if (answer === "restore") {
          file.action = side === "remote" ? "pull" : "push";
          file.rank = 1;
        } else if (answer !== "delete") this._leaveOpen(file);
      }
    }

    let again = false;
    for (const file of plan) {
      if (this.leftOpen.has(file.key)) continue;
      if (file.rank === 2 && this.errors.size > 0) {
        this._leaveOpen(file);
        continue;
      }
      try {
        if (await this._apply(file)) again = true;
      } catch (error) {
        if (error.kind === "stale") again = true;
        else if (error.kind === "offline" || error.kind === "auth") throw error;
        else {
          this.leftOpen.add(file.key);
          this.errors.set(file.path, error.message);
        }
      }
    }
    return again;
  }

  _leaveOpen(file) {
    this.leftOpen.add(file.key);
    this.result.open.push(file.path);
  }

  /** Carry out one decision; returns whether another round is needed. */
  async _apply(file) {
    const { path, local, remote } = file;
    switch (file.action) {
      case "settled":
        this._setBase(file, remote);
        return false;
      case "pull":
        return this._pull(file, remote);
      case "delete-local":
        return this._pull(file, null);
      case "delete-remote":
        await this._deleteRemote(file);
        return false;
      case "push":
        return await this._push(file, local);
      case "merge": {
        const merged = await mergeTexts(
          asText(file.base),
          asText(local),
          asText(remote),
        );
        if (merged.conflicts) return await this._conflict(file, merged.text);
        return await this._settle(file, merged.text);
      }
      default:
        return await this._conflict(file, null);
    }
  }

  /** Bring a merged text to both sides. */
  async _settle(file, text) {
    if (this.readOnly) return this._leaveOpen(file);
    const buffer = Buffer.from(text, "utf8");
    await this._send(file, buffer);
    // The server has all of `local` now. If more was typed since, only that is
    // new in the next round.
    this._setBase(file, file.local);
    if (this._writeLocal(file, buffer)) {
      this._setBase(file, buffer);
      this.result.merged.push(file.path);
    }
    this._forgetSent(file);
    return true;
  }

  /** @param {string | null} markedText null: only whole files to choose from */
  async _conflict(file, markedText) {
    const { path, local, remote } = file;
    // Without write access only the whole file can be taken over.
    if (this.readOnly) markedText = null;
    const choice = await this.resolveConflict({
      path,
      places: markedText === null ? null : conflictPlaces(markedText),
      localDeleted: local === null,
      remoteDeleted: remote === null,
    });
    if (markedText !== null && (choice === "mine" || choice === "theirs")) {
      // Only the places in question; all other changes of both sides stay.
      this._backup("overleaf", path, remote);
      this._backup("mac", file.localPath, local);
      const texts = [file.base, local, remote].map(asText);
      return await this._settle(
        file,
        (await mergeTexts(...texts, choice)).text,
      );
    }
    if (choice === "theirs") return this._pull(file, remote);
    if (choice === "markers" && markedText !== null) {
      // From now on only the local side differs; _send holds the file back
      // until the markers are gone.
      if (!this._writeLocal(file, Buffer.from(markedText, "utf8"))) return true;
      this._setBase(file, remote);
      this._leaveOpen(file);
      return false;
    }
    if (choice === "mine") {
      if (remote !== null) this._backup("overleaf", path, remote);
      if (local === null) {
        if (this.readOnly) return this._leaveOpen(file);
        await this._deleteRemote(file);
        return false;
      }
      return await this._push(file, local);
    }
    this._leaveOpen(file);
    return false;
  }

  _pull(file, content) {
    if (!this._writeLocal(file, content)) return true;
    this._setBase(file, content);
    this.result[content === null ? "deletedLocal" : "pulled"].push(file.path);
    return false;
  }

  async _push(file, content) {
    if (this.readOnly) {
      this._leaveOpen(file);
      return false;
    }
    await this._send(file, content);
    this._setBase(file, content);
    this._forgetSent(file);
    this.result.pushed.push(file.path);
    return true;
  }

  // ---------------------------------------------------------------- server

  /**
   * The answer to the last upload may have been lost, or the app was closed
   * before it came. If the server has exactly what was sent then, both sides
   * had what was on this Mac at that time.
   */
  _recallSent(file) {
    const sent = readOrNull(Path.join(this.sentDir, "server", file.path));
    if (sent === null) return;
    const mac = readOrNull(Path.join(this.sentDir, "mac", file.path));
    if (mac !== null && same(sent, file.remote)) {
      file.base = mac;
      this._setBase(file, mac);
    }
    this._forgetSent(file);
  }

  _rememberSent({ path, local }, content) {
    this._put(Path.join(this.sentDir, "mac", path), local);
    this._put(Path.join(this.sentDir, "server", path), content);
  }

  _forgetSent({ path }) {
    this._remove(Path.join(this.sentDir, "server", path), this.syncDir);
    this._remove(Path.join(this.sentDir, "mac", path), this.syncDir);
  }

  async _look() {
    for (const [path, base] of await this.view.refresh()) {
      this.missing.set(path, base);
    }
  }

  /**
   * Before a whole file is written or deleted on the server: is it still as
   * it was when this was decided? A question may have been open for minutes.
   */
  async _assertUnchanged({ remotePath, remote }) {
    this.view.polled = null; // an answer of a second ago is too old for this
    await this._look();
    if (!same(this.view.files.get(remotePath) ?? null, remote)) {
      throw Object.assign(new Error("changed on the server meanwhile"), {
        kind: "stale",
      });
    }
  }

  async _send(file, content) {
    const { remotePath, remote } = file;
    if (same(content, remote)) return;
    const newText = asText(content);
    const oldText = remote === null ? null : asText(remote);
    if (newText !== null && CONFLICT_MARKER.test(newText)) {
      throw new Error("still contains conflict markers");
    }
    const isDoc = this.types.get(remotePath) === "doc";
    const asDoc = isDoc || (remote === null && isTextInOverleaf(remotePath));
    if (newText !== null && asDoc) {
      // Overleaf would refuse the change or store them as two broken ones.
      const line = newText.split("\n").findIndex((text) => ASTRAL.test(text));
      if (line !== -1) {
        const [character] = ASTRAL.exec(newText);
        throw new Error(
          `line ${line + 1} contains ${character}, which Overleaf cannot store`,
        );
      }
    }
    if (content.length === 0 && !isDoc && remote !== null) {
      throw new Error("is empty; Overleaf does not accept that for this file");
    }
    if (!(isDoc && newText !== null && oldText))
      await this._assertUnchanged(file);
    this._rememberSent(file, content);
    if (this.types.get(remotePath) === "folder") {
      if (
        [...this.view.files.keys()].some((name) =>
          name.startsWith(`${remotePath}/`),
        )
      ) {
        throw new Error("is a folder with files in Overleaf");
      }
      await this.client.deleteFile(this.projectId, remotePath);
    }
    if (isDoc && newText !== null) {
      if (oldText) {
        // Never write_file here: it would undo what others typed since the
        // download.
        const edits = buildEdits(oldText, newText);
        // Noted first: without an answer it may have arrived all the same.
        this.view.noteEdit(remotePath, remote, edits, file.base);
        await this.client.editDocument(
          this.projectId,
          remotePath,
          edits,
          this.suggests(remotePath),
        );
        return;
      } else {
        await this.client.writeText(this.projectId, remotePath, newText);
      }
    } else if (asDoc && newText !== null) {
      await this.client.writeText(this.projectId, remotePath, newText);
    } else {
      await this.client.putFile(this.projectId, remotePath, content);
    }
    this.view.noteOther();
  }

  async _deleteRemote(file) {
    const { path, remotePath, remote } = file;
    await this._assertUnchanged(file);
    this._backup("overleaf", path, remote);
    await this.client.deleteFile(this.projectId, remotePath);
    this.view.noteOther();
    this._setBase(file, null);
    this.result.deletedRemote.push(path);
  }

  // ------------------------------------------------------------------ disk

  /**
   * Replace a local file, unless it changed since it was read for this
   * round. No await in here: nothing can be typed between check and write.
   */
  _writeLocal({ localPath, local, base }, content) {
    const absPath = Path.join(this.rootPath, localPath);
    this._assertInside(absPath);
    const current = readOrNull(absPath);
    if (current === null ? local !== null : !local || !current.equals(local)) {
      return false;
    }
    // What the server already had is in Overleaf's history.
    if (current !== null && (content === null || !same(current, base))) {
      this._backup("mac", localPath, current);
    }
    if (content === null) {
      removeFile(absPath, this.rootPath);
    } else {
      let bytes = content;
      const text = asText(content);
      if (current !== null && text !== null && asText(current) !== null) {
        // keep the file's own line endings
        bytes = Buffer.from(
          encodeFile({ ...decodeFile(current), content: text }),
        );
      }
      writeAtomically(absPath, bytes);
    }
    this.result.written.set(localPath, statLine(this.rootPath, localPath));
    this.onLocalWrite();
    return true;
  }

  // The data of the sync too: a folder from somebody else may have links in it.
  _put(absPath, content) {
    this._assertInside(absPath);
    writeAtomically(absPath, content);
  }

  _remove(absPath, root) {
    this._assertInside(absPath);
    removeFile(absPath, root);
  }

  _assertInside(absPath) {
    assertInside(this.rootPath, absPath);
  }

  _setBase({ basePath }, content) {
    const absPath = Path.join(this.baseDir, basePath);
    if (content === null) this._remove(absPath, this.baseDir);
    else this._put(absPath, content);
  }

  // shortcut: backups are never cleaned up, add a limit when they get large
  /** Never replaces an earlier backup: a file may change in every round. */
  _backup(side, path, content) {
    for (let n = 1; ; n++) {
      const dir = n === 1 ? side : `${side}-${n}`;
      const absPath = Path.join(this.backupDir, dir, path);
      if (readOrNull(absPath)?.equals(content)) return; // already there
      if (existsOnDisk(absPath)) continue;
      this._put(absPath, content);
      return;
    }
  }
}

module.exports = {
  assertInside,
  ProjectSync,
  SYNC_DIR,
  localSignature,
  patchSignature,
  pathProblem,
};

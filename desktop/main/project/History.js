"use strict";
/*
 * Versions of a folder, for the history view of Overleaf's editor.
 *
 * They are kept in the app's own folder, not in the project: a content once,
 * packed and named by its hash, and for each version what changed since the
 * one before. A version is taken when nothing has changed for a moment, at the
 * latest every few minutes, when the folder is opened or closed, and around a
 * restore. Old ones are thinned out; named ones stay.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const Path = require("node:path");
const zlib = require("node:zlib");
const { isUtf8 } = require("node:buffer");
const { HttpError } = require("../util/errors");
const { isInside } = require("../util/inside");
const { decodeFile, diffToOp } = require("./Documents");
const FileTypes = require("./FileTypes");

const IDLE_MS = 20 * 1000;
const MAX_WAIT_MS = 3 * 60 * 1000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MIN_COUNT = 10;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** Of versions older than [age], one for each [span] is enough. */
const THINNING = [
  [90 * DAY, DAY],
  [7 * DAY, 60 * MINUTE],
  [DAY, 10 * MINUTE],
];
const MAX_OPS_SHOWN = 20;

/** A file that is too large to keep: only that it was there. */
const isBig = (hash) => hash.startsWith("big:");

class History {
  /**
   * @param {object} options
   * @param {string} options.dir
   * @param {import('./ProjectTree').ProjectTree} options.tree
   * @param {import('./Documents').Documents} options.documents
   * @param {() => number} [options.now]
   */
  constructor({ dir, tree, documents, now = Date.now }) {
    Object.assign(this, { dir, tree, documents, now });
    /** { v, ts, by: string[], files: {path: hash | null}, origin? } */
    this.versions = [];
    this.labels = [];
    /** The files of the newest version: path -> hash */
    this.latest = new Map();
    /** path -> { size, mtimeMs, hash } of what was read last */
    this.seen = new Map();
    /** Who has changed something since: "me", "online", "ai", "start" */
    this.by = new Set();
    this.timer = null;
    this.waitingSince = null;
  }

  // ----------------------------------------------------------------- store

  get _list() {
    return Path.join(this.dir, "versions.jsonl");
  }

  _object(hash) {
    return Path.join(this.dir, "objects", hash.slice(0, 2), hash.slice(2));
  }

  open() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const read = (file) => {
      try {
        return fs.readFileSync(Path.join(this.dir, file), "utf8");
      } catch {
        return "";
      }
    };
    for (const line of read("versions.jsonl").split("\n")) {
      try {
        const version = JSON.parse(line);
        if (version.v > (this.versions.at(-1)?.v ?? 0)) {
          this.versions.push(version);
        }
      } catch {
        // the empty end, or a line that was cut off when the Mac went out
      }
    }
    try {
      this.labels = JSON.parse(read("labels.json"));
    } catch {
      this.labels = [];
    }
    this._thinOut();
    this.latest = this._stateAt(Infinity);
    if (this.versions.length === 0) this.by.add("start");
    this.take();
  }

  close() {
    clearTimeout(this.timer);
    this.timer = null;
    this.take();
    this.closed = true;
  }

  _replace(file, text) {
    const path = Path.join(this.dir, file);
    fs.writeFileSync(`${path}.new`, text, { mode: 0o600 });
    fs.renameSync(`${path}.new`, path);
  }

  _keep(buffer) {
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    const path = this._object(hash);
    if (!fs.existsSync(path)) {
      fs.mkdirSync(Path.dirname(path), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${path}.new`, zlib.gzipSync(buffer), { mode: 0o600 });
      fs.renameSync(`${path}.new`, path);
    }
    return hash;
  }

  _content(hash) {
    if (isBig(hash)) {
      throw new HttpError(422, "this file was too large to be kept");
    }
    try {
      return zlib.gunzipSync(fs.readFileSync(this._object(hash)));
    } catch {
      throw new HttpError(404, "this version is not there any more");
    }
  }

  /** path -> hash after version `v` */
  _stateAt(v) {
    const state = new Map();
    for (const version of this.versions) {
      if (version.v > v) break;
      for (const [path, hash] of Object.entries(version.files)) {
        if (hash === null) state.delete(path);
        else state.set(path, hash);
      }
    }
    return state;
  }

  _thinOut() {
    const named = new Set(this.labels.map(({ version }) => version));
    const now = this.now();
    const kept = [];
    let dropped = null; // what it changed goes into the next one
    let removed = false;
    for (const [i, version] of this.versions.entries()) {
      const next = this.versions[i + 1];
      const span = THINNING.find(([age]) => now - version.ts > age)?.[1];
      // The last one of each span stays.
      const same =
        span &&
        next &&
        Math.floor(next.ts / span) === Math.floor(version.ts / span);
      const merged = dropped
        ? {
            ...version,
            by: [...new Set([...dropped.by, ...version.by])],
            files: { ...dropped.files, ...version.files },
          }
        : version;
      if (same && !named.has(version.v)) {
        dropped = merged;
        removed = true;
      } else {
        kept.push(merged);
        dropped = null;
      }
    }
    if (!removed) return;
    this.versions = kept;
    this._replace(
      "versions.jsonl",
      kept.map((one) => `${JSON.stringify(one)}\n`).join(""),
    );
    const used = new Set(kept.flatMap(({ files }) => Object.values(files)));
    const objects = Path.join(this.dir, "objects");
    for (const start of fs.existsSync(objects) ? fs.readdirSync(objects) : []) {
      for (const rest of fs.readdirSync(Path.join(objects, start))) {
        if (!used.has(start + rest)) {
          fs.rmSync(Path.join(objects, start, rest), { force: true });
        }
      }
    }
  }

  // --------------------------------------------------------- new versions

  /** Something has changed, or may have. */
  note(by) {
    if (this.closed) return;
    if (by) this.by.add(by);
    const now = this.now();
    this.waitingSince ??= now;
    clearTimeout(this.timer);
    const left = this.waitingSince + MAX_WAIT_MS - now;
    this.timer = setTimeout(
      () => this.take(),
      Math.max(0, Math.min(IDLE_MS, left)),
    );
    this.timer.unref?.();
  }

  /** Keep the folder as it is now. Nothing happens if nothing has changed. */
  take(origin) {
    clearTimeout(this.timer);
    this.timer = null;
    this.waitingSince = null;
    const by = [...this.by];
    this.by.clear();
    try {
      const files = this._changes();
      if (Object.keys(files).length === 0) return;
      const last = this.versions.at(-1);
      const version = {
        v: (last?.v ?? 0) + 1,
        ts: Math.max(this.now(), (last?.ts ?? 0) + 1),
        by,
        files,
        ...(origin ? { origin } : {}),
      };
      fs.appendFileSync(this._list, `${JSON.stringify(version)}\n`, {
        mode: 0o600,
      });
      this.versions.push(version);
      for (const [path, hash] of Object.entries(files)) {
        if (hash === null) this.latest.delete(path);
        else this.latest.set(path, hash);
      }
    } catch (error) {
      // A full disk must not keep anybody from writing.
      console.warn("history:", error.message);
    }
  }

  _changes() {
    const files = {};
    const there = new Set();
    for (const node of this.tree.walk()) {
      if (node.type === "folder") continue;
      const path = this.tree.relPath(node);
      const absPath = this.tree.absPath(node);
      const stat = fs.statSync(absPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || !isInside(this.tree.rootPath, absPath)) continue;
      there.add(path);
      const seen = this.seen.get(path);
      let hash = seen?.hash;
      if (seen?.size !== stat.size || seen?.mtimeMs !== stat.mtimeMs) {
        hash =
          stat.size > MAX_FILE_BYTES
            ? `big:${stat.size}:${stat.mtimeMs}`
            : this._keep(fs.readFileSync(absPath));
        this.seen.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, hash });
      }
      if (this.latest.get(path) !== hash) files[path] = hash;
    }
    for (const path of this.latest.keys()) {
      if (!there.has(path)) files[path] = null;
    }
    return files;
  }

  // ------------------------------------------------ what the view asks for

  _before(index) {
    return this.versions[index - 1]?.v ?? 0;
  }

  /** @param {(by: string) => object} user who that is, for the view */
  updates({ before = Infinity, count = MIN_COUNT, user }) {
    const updates = [];
    let more = false;
    let state = null;
    for (let i = this.versions.length - 1; i >= 0; i--) {
      const version = this.versions[i];
      if (version.ts >= before) continue;
      if (updates.length >= Math.max(count, 1)) {
        more = true;
        break;
      }
      const from = this._before(i);
      state = this._stateAt(from);
      const pathnames = [];
      const ops = [];
      for (const [pathname, hash] of Object.entries(version.files)) {
        if (hash === null) ops.push({ remove: { pathname }, atV: version.v });
        else if (state.has(pathname)) pathnames.push(pathname);
        else ops.push({ add: { pathname }, atV: version.v });
      }
      updates.push({
        fromV: from,
        toV: version.v,
        meta: this._meta([version], user),
        labels: this.labelsFor(user, version.v),
        pathnames,
        project_ops: ops.slice(0, MAX_OPS_SHOWN),
      });
    }
    return {
      updates,
      ...(more ? { nextBeforeTimestamp: updates.at(-1).meta.end_ts } : {}),
    };
  }

  _meta(versions, user) {
    const by = [...new Set(versions.flatMap((one) => one.by))];
    const origin = versions.length === 1 ? versions[0].origin : undefined;
    return {
      users: (by.length > 0 ? by : ["other"]).map(user),
      start_ts: versions[0]?.ts ?? 0,
      end_ts: versions.at(-1)?.ts ?? 0,
      ...(origin ? { origin } : {}),
    };
  }

  /** What is different between two versions, and what is not. */
  fileDiff(from, to) {
    const old = this._stateAt(from);
    const now = this._stateAt(to);
    const editable = (path) =>
      FileTypes.isTextFilename(Path.posix.basename(path));
    const gone = new Map(); // hash -> path
    for (const [path, hash] of old) if (!now.has(path)) gone.set(hash, path);
    const diff = [];
    for (const [pathname, hash] of now) {
      const before = old.get(pathname);
      if (before === hash) {
        diff.push({ pathname, editable: editable(pathname) });
      } else if (before !== undefined) {
        diff.push({ pathname, operation: "edited" });
      } else if (gone.has(hash)) {
        diff.push({
          pathname: gone.get(hash),
          newPathname: pathname,
          operation: "renamed",
          editable: editable(pathname),
        });
        gone.delete(hash);
      } else {
        diff.push({
          pathname,
          operation: "added",
          editable: editable(pathname),
        });
      }
    }
    for (const pathname of gone.values()) {
      diff.push({
        pathname,
        operation: "removed",
        editable: editable(pathname),
        deletedAtV: this._lastWith(pathname, to),
      });
    }
    return diff.sort((a, b) => a.pathname.localeCompare(b.pathname));
  }

  /** The newest version up to `v` that has this file. */
  _lastWith(path, v) {
    let has = false;
    let last = 0;
    for (const version of this.versions) {
      if (version.v > v) break;
      if (path in version.files) has = version.files[path] !== null;
      if (has) last = version.v;
    }
    return last;
  }

  docDiff(from, to, path, user) {
    const old = this._stateAt(from);
    const now = this._stateAt(to);
    const hash = now.get(path);
    let before = old.get(path);
    if (before === undefined && hash !== undefined) {
      // it had another name
      for (const [name, other] of old) {
        if (other === hash && !now.has(name)) before = other;
      }
    }
    const texts = [before, hash].map((one) =>
      one === undefined ? "" : this._text(one),
    );
    if (texts.includes(null)) return { binary: true };
    const meta = this._meta(
      this.versions.filter(({ v }) => v > from && v <= to),
      user,
    );
    return chunks(texts[0], texts[1], meta);
  }

  _text(hash) {
    if (isBig(hash)) return null;
    const buffer = this._content(hash);
    return isUtf8(buffer) && !buffer.includes(0)
      ? decodeFile(buffer).content
      : null;
  }

  /** Put a version into an empty folder; returns the paths. */
  writeTo(folder, v) {
    const paths = [];
    for (const [path, hash] of this._stateAt(v)) {
      if (isBig(hash)) continue;
      const absPath = Path.join(folder, ...path.split("/"));
      fs.mkdirSync(Path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, this._content(hash), { flag: "wx" });
      paths.push(path);
    }
    if (paths.length === 0) throw new HttpError(404, "no such version");
    return paths;
  }

  // ---------------------------------------------------------------- labels

  labelsFor(user, version) {
    return this.labels
      .filter((label) => version === undefined || label.version === version)
      .map((label) => {
        const { id, first_name: name } = user("me");
        return { ...label, user_id: id, user_display_name: name };
      });
  }

  addLabel(comment, version, user) {
    const text = String(comment ?? "")
      .trim()
      .slice(0, 200);
    if (!text) throw new HttpError(400, "a name is missing");
    if (!this.versions.some(({ v }) => v === version)) {
      throw new HttpError(404, "no such version");
    }
    const label = {
      id: crypto.randomBytes(12).toString("hex"),
      comment: text,
      version,
      created_at: new Date(this.now()).toISOString(),
    };
    this.labels.push(label);
    this._replace("labels.json", JSON.stringify(this.labels));
    return this.labelsFor(user, version).find(({ id }) => id === label.id);
  }

  removeLabel(id) {
    this.labels = this.labels.filter((label) => label.id !== id);
    this._replace("labels.json", JSON.stringify(this.labels));
  }

  // --------------------------------------------------------------- restore

  _write(path, buffer) {
    const absPath = Path.join(this.tree.rootPath, ...path.split("/"));
    if (!isInside(this.tree.rootPath, absPath)) {
      throw new HttpError(422, `${path} leads out of the project`);
    }
    fs.mkdirSync(Path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, buffer);
  }

  async _restored(origin) {
    this.documents.checkExternalChanges();
    await this.tree.rescan();
    this.by.add("me");
    this.take(origin);
  }

  /** Bring one file back as it was. */
  async restoreFile(version, path) {
    this.take(); // what is there now can be brought back, too
    const hash = this._stateAt(version).get(path);
    if (!hash) throw new HttpError(404, "that version does not have this file");
    this._write(path, this._content(hash));
    await this._restored({
      kind: "file-restore",
      path,
      version,
      timestamp: this._time(version),
    });
    return this._entity(path);
  }

  /** Bring the whole folder back as it was. */
  async restoreAll(version) {
    if (!this.versions.some(({ v }) => v === version)) {
      throw new HttpError(404, "no such version");
    }
    this.take();
    const wanted = this._stateAt(version);
    const now = new Map(this.latest);
    // Read everything first: all of it, or nothing.
    const contents = new Map();
    for (const [path, hash] of wanted) {
      if (now.get(path) === hash || isBig(hash)) continue;
      contents.set(path, this._content(hash));
    }
    for (const [path, buffer] of contents) this._write(path, buffer);
    for (const [path, hash] of now) {
      if (wanted.has(path) || isBig(hash)) continue;
      const node = this.tree.findByPath(path);
      if (node) await this.tree.delete(node.id); // into the Trash
    }
    await this._restored({
      kind: "project-restore",
      version,
      timestamp: this._time(version),
    });
    return [...contents.keys()].map((path) => ({
      path,
      ...this._entity(path),
    }));
  }

  _time(version) {
    return this.versions.find(({ v }) => v === version)?.ts ?? this.now();
  }

  _entity(path) {
    const node = this.tree.findByPath(path);
    if (!node) throw new HttpError(500, `${path} did not come back`);
    return { id: node.id, type: node.type };
  }
}

/** Two texts as the pieces that Overleaf's diff view draws. */
function chunks(before, after, meta) {
  const pieces = [];
  let at = 0;
  // From the end to the start, each for the old text: turn them round.
  const places = new Map();
  for (const part of diffToOp(before, after)) {
    const place = places.get(part.p) ?? { p: part.p, d: "", i: "" };
    if (part.d !== undefined) place.d = part.d;
    if (part.i !== undefined) place.i = part.i;
    places.set(part.p, place);
  }
  for (const { p, d, i } of [...places.values()].sort((a, b) => a.p - b.p)) {
    if (p > at) pieces.push({ u: before.slice(at, p) });
    if (d) pieces.push({ d, meta });
    if (i) pieces.push({ i, meta });
    at = p + d.length;
  }
  if (at < before.length) pieces.push({ u: before.slice(at) });
  return pieces;
}

module.exports = { History, chunks };

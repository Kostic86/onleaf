"use strict";
/*
 * What is known of a project on the server. The first look downloads
 * everything; after that the history tells which documents were edited, and
 * only those are read again. Anything else (new, deleted or renamed files,
 * gaps, unknown wording) leads to a full download.
 */
const FULL_AFTER_MS = 30 * 60 * 1000; // look at everything again now and then
const POLL_IS_FRESH_MS = 1000;
// The server confirms a change moments before it can be read there.
const CONFIRM_TRIES = 6;
const CONFIRM_WAIT_MS = 300;

/**
 * The documents edited after version `since`, or null if the history does not
 * say it for certain. Lines look like
 *   v3 → v5  2026-12-31 15:45 UTC  Clara: edited main.tex, a/b.tex
 */
function editedSince(history, since, isDoc) {
  const paths = new Set();
  let expected = history.version;
  for (const line of history.lines) {
    if (expected <= since) break;
    const range = /^v(\d+) → v(\d+) {2}/.exec(line);
    const at = line.lastIndexOf(": edited ");
    if (!range || Number(range[2]) !== expected || at === -1) return null;
    for (const path of line.slice(at + ": edited ".length).split(", ")) {
      if (!isDoc(path)) return null;
      paths.add(path);
    }
    expected = Number(range[1]);
  }
  return expected <= since ? [...paths] : null;
}

/**
 * Is an edit visible in a document? That the text differs from before is not
 * enough: somebody else may have changed another place.
 */
function hasEdits(text, edits) {
  return edits.every(({ old_text: oldText, new_text: newText }) =>
    newText === "" ? !text.includes(oldText) : text.includes(newText),
  );
}

class ServerView {
  constructor(client, projectId, now = () => performance.now()) {
    this.client = client;
    this.projectId = projectId;
    this.now = now;
    this.sends = 0;
    /**
     * Documents just edited: the text before, the edits, and the common
     * version to go back to if they do not arrive.
     * @type {Map<string, {before: Buffer, edits: object[], base: Buffer | null}>}
     */
    this.sent = new Map();
    this.invalidate();
  }

  /** Look at everything next time. */
  invalidate() {
    /** @type {Map<string, Buffer> | null} */
    this.files = null;
    this.entries = null;
    this.version = null;
    this.polled = null;
  }

  /** The server's version now; the next refresh builds on this answer. */
  async poll() {
    return (await this._poll()).version;
  }

  async _poll() {
    const { sends } = this;
    const history = await this.client.history(this.projectId);
    // Something was sent while this was asked: the answer may be too old.
    if (sends === this.sends) this.polled = { history, at: this.now() };
    return history;
  }

  /** An existing document was edited; `before`: its text until then. */
  noteEdit(path, before, edits, base) {
    this.sends++;
    this.polled = null;
    if (!this.sent.has(path)) this.sent.set(path, { before, edits, base });
  }

  /** A file was created, replaced or deleted. */
  noteOther() {
    this.sends++;
    this.invalidate();
  }

  /**
   * Bring the view up to date. Returns the documents whose last edit cannot be
   * seen on the server, as Map path -> common version before it.
   */
  async refresh() {
    const startedAt = this.now();
    const fresh = this.polled && startedAt - this.polled.at <= POLL_IS_FRESH_MS;
    // Read before the files: a change in between is seen again next time.
    const history = fresh ? this.polled.history : await this._poll();
    this.polled = null;
    const edited =
      this.files && startedAt - this.fullAt < FULL_AFTER_MS
        ? editedSince(
            history,
            this.version,
            (path) => this.entries.get(path) === "doc" && this.files.has(path),
          )
        : null;
    if (edited) {
      for (const path of edited) {
        if (!this.sent.has(path)) await this._read(path);
      }
    } else {
      const { access, entries } = await this.client.getProject(this.projectId);
      this.files = await this.client.download(this.projectId);
      this.access = access;
      this.entries = entries;
      this.fullAt = startedAt;
    }
    this.version = history.version;
    return await this._confirmEdits();
  }

  async _read(path) {
    const text = await this.client.readDocument(this.projectId, path);
    this.files.set(path, Buffer.from(text, "utf8"));
  }

  async _confirmEdits() {
    const missing = new Map();
    for (const [path, { before, edits, base }] of this.sent) {
      if (this.entries.get(path) !== "doc") continue; // deleted meanwhile
      for (let tries = 1; ; tries++) {
        await this._read(path);
        const now = this.files.get(path);
        if (!now.equals(before) && hasEdits(now.toString("utf8"), edits)) break;
        if (tries === CONFIRM_TRIES) {
          missing.set(path, base);
          break;
        }
        await this.client.wait(CONFIRM_WAIT_MS);
      }
    }
    this.sent.clear();
    return missing;
  }
}

module.exports = { ServerView, editedSince };

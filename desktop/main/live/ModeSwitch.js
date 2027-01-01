"use strict";
/*
 * Switches an open project between the server's own editor ("live") and the
 * local one ("local").
 *
 * The danger is text typed right before the connection was lost: the page may
 * still hold it, or have sent it without an answer. So it goes to the folder
 * at once, and the page stays alive, hidden. Back online the page sends its
 * rest by itself. Once the server has exactly the page's text, both sides are
 * known to have had what was handed over, and only what was written since then
 * is new. A page that cannot be confirmed is destroyed BEFORE the folder is
 * synced, or the same words would arrive twice.
 *
 * Documents are known by the server's ids, never by their names.
 */
const TICK_MS = 2000;
const LOST_AFTER_MS = 4000; // without any answer from the server
const CHECK_LOCAL_MS = 5000; // how often to look for the server while local
const IDLE_MS = 3000; // pause in typing before the local editor is taken away
const LOCAL_SAVE_MS = 2500; // the local editor writes to disk within 2 s
const CONFIRM_MS = 20 * 1000;
const CLOSE_MS = 4000; // how long closing waits for the last words to arrive
const RETRY_MS = 30 * 1000;
const TREE_MS = 1500;
const SAVE_MS = 500;

/** A promise's value, or null if it fails or takes too long. */
async function orNull(ms, promise) {
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(done, Math.max(0, ms), null);
  });
  try {
    return await Promise.race([promise.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

class ModeSwitch {
  /**
   * @param {object} options
   * @param {() => LiveView} options.createLive a new, hidden live page
   * @param {object} options.host see FolderHost.js
   * @param {(mode: "live"|"local"|"switching") => void} options.onMode
   */
  constructor({
    createLive,
    host,
    onMode = () => {},
    onError = () => {},
    now = () => performance.now(),
    wait = (ms) => new Promise((done) => setTimeout(done, ms)),
    within = orNull,
  }) {
    Object.assign(this, {
      createLive,
      host,
      onMode,
      onError,
      now,
      wait,
      within,
    });
    this.mode = "local";
    this.to = "local"; // where a switch leads to
    this.live = null;
    this.wantsOffline = false;
    /** Page text that is in the folder but not known to be on the server. */
    this.handedOver = null;
    this.last = null; // the page's state when it was last readable
    /** @type {Map<string, string>} docId -> path in the project */
    this.paths = new Map();
    /**
     * docId -> { path, text }: a text that page, server and folder all come
     * from. Under another path the folder may have another document.
     */
    this.agreed = new Map();
    this.lastAnswer = this.now();
    this.misses = 0;
    this.nextTry = -Infinity;
    this.working = null;
  }

  /** The folder must not be synced now: see the top of this file. */
  get blocksSync() {
    return (
      this.mode === "switching" || this.closing || this.handedOver !== null
    );
  }

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    return this.tick();
  }

  /** Close the project. What the page shows is in the folder when this ends. */
  async stop() {
    clearInterval(this.timer);
    this.stopped = this.closing = true;
    try {
      // Saved first, and only then waited for: an app that quits may not get
      // the time to do it later.
      const shown =
        this.mode === "live" ||
        (this.mode === "switching" && this.to === "local");
      this.live?.hide();
      if (shown) await this._save();
      else if (!this.handedOver) this._destroyLive(); // ends its loading
      await this.working;
      if (this.handedOver) await this._confirm(CLOSE_MS, true);
    } finally {
      // Before anything syncs the folder.
      this._destroyLive();
      this.handedOver = null;
      this.closing = false;
    }
  }

  async setOffline(offline) {
    this.wantsOffline = offline;
    this.nextTry = -Infinity;
    await this.working;
    await this.tick();
  }

  /** Something changed that may make going live possible. */
  retry() {
    this.nextTry = -Infinity;
    return this.tick();
  }

  /** The page crashed: what it showed last goes to the folder. */
  pageGone() {
    this.gone = true;
    return this.tick();
  }

  /** One step; never two at the same time. */
  tick() {
    if (this.stopped) return Promise.resolve();
    this.working ||= this._tick()
      .catch((error) => this._failed(error))
      .finally(() => {
        this.working = null;
      });
    return this.working;
  }

  async _tick() {
    if (this.mode === "live") {
      const [, answers] = await Promise.all([
        this._read(),
        this.host.reachable(),
      ]);
      if (this.stopped) return;
      if (answers) {
        this.lastAnswer = this.now();
        this.misses = 0;
      } else this.misses++;
      // Twice: after a sleep the last answer is always old.
      const lost =
        this.misses >= 2 && this.now() - this.lastAnswer >= LOST_AFTER_MS;
      if (lost || this.gone || this.wantsOffline) await this._goLocal();
      return;
    }
    if (this.wantsOffline || this.now() < this.nextTry) return;
    if (!this.host.mayGoLive() || this.host.idleMs() < IDLE_MS) return;
    this.nextTry = this.now() + CHECK_LOCAL_MS;
    if (await this.host.reachable()) await this._goLive();
  }

  _failed(error) {
    this.error = error;
    this.onError(error);
    // Nothing is taken away: the local editor shows what is in the folder.
    this.live?.hide();
    this._setMode("local");
    this.nextTry = this.now() + RETRY_MS;
  }

  _setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.onMode(mode);
  }

  /** The page's document, with its path; null while none can be told. */
  async _read(fresh = false) {
    const state = await this.live?.readState();
    if (!state) return null;
    const path = await this._pathOf(state.docId, fresh);
    this.last = { ...state, path };
    if (path) {
      const agreed = await this.host.commonText(
        path,
        state.text,
        this._agreedOn(state.docId, path),
      );
      if (agreed !== null) {
        this.agreed.set(state.docId, { path, text: agreed });
      }
    }
    return this.last;
  }

  _agreedOn(docId, path) {
    const agreed = this.agreed.get(docId);
    return agreed?.path === path ? agreed.text : null;
  }

  async _pathOf(docId, fresh) {
    // A file may be new, or have been renamed or moved.
    const known = this.paths.get(docId);
    const { entries } = this.host;
    const current = !fresh && entries === this.treeOf;
    if (known && current && this.host.hasDocument(known)) return known;
    if (this.misses > 0 || !this.live) return known ?? null;
    const tree = await this.within(TREE_MS, this.live.readTree());
    if (!tree) return known ?? null;
    this.paths = tree;
    this.treeOf = entries;
    return tree.get(docId) ?? null;
  }

  // ------------------------------------------------------------ live -> local

  async _goLocal() {
    this.to = "local";
    this._setMode("switching");
    this.live.hide();
    // Hidden now: nothing can be typed there any more.
    await this._save();
    const online = this.misses === 0 && !this.gone;
    if (online && this.handedOver && (await this._confirm(CLOSE_MS))) {
      await this.host.sync().catch(() => {});
    }
    if (this.gone) {
      this._destroyLive();
      this.handedOver = null;
    }
    this.gone = false;
    this._setMode("local");
    this.nextTry = this.now() + CHECK_LOCAL_MS;
    if (this.last?.path) this.host.openLocal(this.last.path, this.last.cursor);
  }

  /** Put what the page shows into the folder, or at least beside it. */
  async _save() {
    const first = (await this.within(SAVE_MS, this._shown())) ?? this.last;
    if (!first) return;
    const name = this.paths.get(first.docId) ?? "document.tex";
    let drop = null;
    try {
      drop = this.host.keepUnsaved(name, first.text);
    } catch (error) {
      this.error = error;
    }
    // Another document may have got this name a moment ago.
    // If the page does not answer any more, what it just showed is the newest.
    const state = (await this._read(true)) ?? {
      ...first,
      path: await this._pathOf(first.docId),
    };
    const { path, text, docId } = state;
    try {
      if (path) {
        await this.host.handOver(path, text, this._agreedOn(docId, path));
        this.handedOver = { path, text, docId };
        drop?.();
        return;
      }
    } catch (error) {
      this.error = error;
    }
    await this.host.keepCopy(path ?? "document.tex", text);
    drop?.();
  }

  async _shown() {
    return (await this.live?.readState()) ?? null;
  }

  /**
   * Wait until the server has what was handed over. If not, the page is
   * destroyed: from then on the folder is the only place that sends it.
   */
  async _confirm(timeoutMs, closing = false) {
    const given = this.handedOver;
    const arrived = await this._arrived(
      given.docId,
      given.path,
      timeoutMs,
      closing,
    );
    if (arrived) await this.host.confirm(given.path, given.text);
    else this._destroyLive();
    this.handedOver = null;
    return arrived;
  }

  /** Does the server have exactly the text of this document in the page? */
  async _arrived(docId, path, timeoutMs, closing = false) {
    const until = this.now() + timeoutMs;
    for (;;) {
      // Closing has its own, shorter time for this.
      if (this.stopped && !closing) return false;
      const state = await this.live?.readState();
      if (!state?.samePage || state.docId !== docId) return false;
      const text = await this.within(
        until - this.now(),
        this.host.readServer(path),
      );
      if (text !== null && text === state.text) return true;
      if (this.now() >= until) return false;
      await this.wait(500);
    }
  }

  // ------------------------------------------------------------ local -> live

  async _goLive() {
    this.nextTry = this.now() + RETRY_MS;
    this.misses = 0;
    // All of this while the local editor can still be used: most of what can
    // go wrong goes wrong here.
    if (this.handedOver) await this._confirm(CONFIRM_MS);
    if ((await this.host.sync()) !== "synced") return;
    await this._loadLive();
    if (this.stopped || this.wantsOffline) return;
    if (this.host.idleMs() < IDLE_MS) {
      this.nextTry = this.now() + CHECK_LOCAL_MS;
      return;
    }

    this.to = "live";
    this._setMode("switching");
    // The local editor is locked now; let it write what was typed last.
    if (this.host.idleMs() < 60 * 1000) await this.wait(LOCAL_SAVE_MS);
    const synced = !this.host.dirty() || (await this.host.sync()) === "synced";
    if (!synced || this.stopped || !(await this._pageIsCurrent())) {
      this._setMode("local");
      return;
    }
    this.lastAnswer = this.now();
    this.live.show();
    this._setMode("live");
  }

  async _loadLive() {
    if (this.live && !(await this.live.readState())?.samePage) {
      this._destroyLive();
    }
    if (this.live) return;
    this.live = this.createLive();
    this.last = null;
    this.gone = false;
    try {
      await this.live.load();
    } catch (error) {
      this._destroyLive();
      throw error;
    }
  }

  /** What was written offline has to be in the page before it is shown. */
  async _pageIsCurrent() {
    const state = await this._read();
    const current =
      state?.path && (await this._arrived(state.docId, state.path, CONFIRM_MS));
    if (!current) this._destroyLive();
    return Boolean(current);
  }

  _destroyLive() {
    this.live?.destroy();
    this.live = null;
  }
}

module.exports = { ModeSwitch, TICK_MS, IDLE_MS, LOST_AFTER_MS };

"use strict";
/*
 * Decides when an open folder is synced: after a pause in typing, when the
 * server has a new version, and when the server can be reached again. Never
 * asks anything; what needs an answer shows up as "attention".
 */
const TICK_MS = 3000; // also the pause in typing that is waited for
const MAX_WAIT_MS = 20 * 1000; // sync at the latest after this much typing
const POLL_MS = 10 * 1000; // also the shortest time between two syncs
const POLL_IN_BACKGROUND_MS = 60 * 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;

class AutoSync {
  /**
   * @param {object} options
   * @param {() => string} options.signature changes when a local file changes
   * @param {() => Promise<number>} options.readVersion the server's version
   * @param {() => Promise<{attention: boolean, retry: boolean,
   *   version: number, signature: string}>} options.sync
   *   `version` and `signature`: the state that both sides had afterwards
   * @param {() => boolean} options.isBusy a sync started by hand is running
   * @param {() => boolean} options.isFocused
   * @param {(state: string) => void} options.onState
   *   "syncing" | "synced" | "offline" | "attention" | "auth" | "error" | "paused"
   * @param {() => number} [options.now] must not jump when the clock is set
   */
  constructor({
    signature,
    readVersion,
    sync,
    isBusy,
    isFocused,
    onState,
    now = () => performance.now(),
  }) {
    Object.assign(this, { signature, readVersion, sync, isBusy, isFocused });
    Object.assign(this, { onState, now });
    this.state = "syncing";
    this.paused = false;
    this.working = false;
    this.reset();
  }

  /** Forget what is known, so that the next tick syncs. */
  reset() {
    this.syncedSignature = null;
    this.syncedVersion = null;
    this.lastSignature = null;
    this.dirtySince = null;
    this.lastPoll = -Infinity;
    this.lastSync = -Infinity;
    this.unreachable = false;
    this.retryAt = null;
    this.retryMs = 0;
  }

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this._setState(this.state);
    return this.tick();
  }

  stop() {
    clearInterval(this.timer);
    this.stopped = true;
  }

  /** A sync that somebody else ran left both sides in this state. */
  adopt({ signature, version }) {
    this.syncedSignature = signature;
    this.syncedVersion = version;
    this.lastSync = this.lastPoll = this.now();
    this.unreachable = false;
    this._setState("synced");
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) this._setState("paused");
    else {
      this.reset();
      this._setState("syncing");
      void this.tick();
    }
  }

  get dirty() {
    return this.signature() !== this.syncedSignature;
  }

  _setState(state) {
    if (this.stopped || (this.paused && state !== "paused")) return;
    this.state = state;
    this.onState(state);
  }

  async tick() {
    if (this.stopped || this.paused || this.working || this.isBusy()) return;
    this.working = true;
    try {
      await this._tick();
    } catch (error) {
      if (error.kind === "busy") {
        this.syncedVersion = null; // look again as soon as possible
        return;
      }
      const known = { offline: "offline", auth: "auth" };
      this._setState(known[error.kind] || "error");
      this.unreachable = true;
      this.lastPoll = this.now();
    } finally {
      this.working = false;
    }
  }

  async _tick() {
    const now = this.now();
    const signature = this.signature();
    const first = this.syncedSignature === null;
    const changed = signature !== this.syncedSignature;
    const settled = signature === this.lastSignature;
    this.lastSignature = signature;
    if (!changed) this.dirtySince = null;
    else this.dirtySince ??= now;
    // "Synced" must not stand there while something waits to be sent.
    if (changed && this.state === "synced") this._setState("syncing");
    // … and not "syncing" when that was undone again.
    if (!changed && this.state === "syncing") this._setState("synced");

    const pollMs = this.isFocused() ? POLL_MS : POLL_IN_BACKGROUND_MS;
    const pollDue = now - this.lastPoll >= pollMs;
    if (!this.unreachable) {
      const localDue =
        changed &&
        now - this.lastSync >= POLL_MS &&
        (first || settled || now - this.dirtySince >= MAX_WAIT_MS);
      const retryDue = this.retryAt !== null && now >= this.retryAt;
      if (!localDue && !retryDue) {
        if (!pollDue) return;
        this.lastPoll = now;
        if ((await this.readVersion()) === this.syncedVersion) return;
      }
    } else if (!pollDue) return; // not on every tick while offline

    this.lastPoll = this.lastSync = now;
    this._setState("syncing");
    const result = await this.sync();
    this.unreachable = false;
    this.syncedSignature = result.signature;
    this.syncedVersion = result.version;
    this.dirtySince = null;
    this.retryMs = result.retry
      ? Math.min(Math.max(POLL_MS, this.retryMs * 2), MAX_RETRY_MS)
      : 0;
    this.retryAt = result.retry ? this.now() + this.retryMs : null;
    const state = result.retry ? "error" : "synced";
    this._setState(result.attention ? "attention" : state);
  }
}

module.exports = {
  AutoSync,
  TICK_MS,
  MAX_WAIT_MS,
  POLL_MS,
  POLL_IN_BACKGROUND_MS,
};

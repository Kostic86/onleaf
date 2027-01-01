"use strict";
// A live page without a browser, for ModeSwitch: several documents with ids,
// one of them shown. Edits are sent with Overleaf's own text type, at most one
// in flight, kept while offline. As in Overleaf, another document opens only
// when everything typed in the last one was sent.
const { requireVendored } = require("../main/util/vendor");
const { diffToOp } = require("../main/project/Documents");
const otText = requireVendored("sharejs/text.js");

class FakeLive {
  /**
   * @param {object} server FakeOverleaf
   * @param {Map<string, string>} ids docId -> path, kept by the test
   * @param net { up: boolean, loseAnswer: () => boolean }
   * @param {string} docId opened first
   */
  constructor(server, ids, net, docId) {
    Object.assign(this, { server, ids, net, visible: false, alive: true });
    this.wanted = docId;
  }

  async load() {
    if (!this.net.up) {
      throw Object.assign(new Error("x"), { code: "server-unreachable" });
    }
    this._show(this.wanted);
    this.samePage = true;
  }

  _show(docId) {
    this.shown = this.wanted = docId;
    this.seen = this.text = this.server.text(this.ids.get(docId));
    this.inflight = this.pending = this.arrived = null;
  }

  get unsent() {
    return Boolean(this.inflight || this.pending);
  }

  show() {
    this.visible = true;
  }

  hide() {
    this.visible = false;
  }

  destroy() {
    this.alive = false;
  }

  async readState() {
    if (!this.alive || this.text === undefined) return null;
    const { text, samePage, shown: docId } = this;
    return { text, samePage, docId, readOnly: false, cursor: 0 };
  }

  async readTree() {
    return this.alive && this.net.up ? new Map(this.ids) : null;
  }

  reload() {
    this.samePage = false;
    if (this.net.up) this._show(this.wanted);
    else this.inflight = this.pending = this.arrived = null;
  }

  /** A click in the file tree. */
  open(docId) {
    this.wanted = docId;
    if (!this.unsent && this.net.up) this._show(docId);
  }

  type(newText) {
    const op = diffToOp(this.text, newText);
    if (op.length === 0) return;
    this.pending = this.pending ? otText.compose(this.pending, op) : op;
    this.text = newText;
  }

  /** One exchange with the server. */
  step() {
    if (!this.alive || !this.net.up || this.text === undefined) return;
    const path = this.ids.get(this.shown);
    const now = this.server.text(path);
    if (now === undefined) return; // deleted or just being renamed
    if (this.arrived !== null) {
      // The answer was lost: Overleaf recognises its own edit by its id.
      const others = diffToOp(this.arrived, now);
      this.inflight = null;
      this.arrived = null;
      this._remote(others);
    } else this._remote(diffToOp(this.seen, now));
    this.seen = now;
    if (!this.inflight) {
      this.inflight = this.pending;
      this.pending = null;
    }
    if (this.inflight?.length === 0) this.inflight = null;
    if (this.inflight) {
      const after = otText.apply(now, this.inflight);
      this.server.set(path, after);
      if (this.net.loseAnswer()) {
        this.arrived = after;
        return;
      }
      this.seen = after;
      this.inflight = null;
    }
    if (this.wanted !== this.shown && !this.unsent) this._show(this.wanted);
  }

  _remote(op) {
    if (op.length === 0) return;
    for (const name of ["inflight", "pending"]) {
      if (!this[name]) continue;
      const mine = this[name];
      this[name] = otText.transform(mine, op, "left");
      op = otText.transform(op, mine, "right");
    }
    this.text = otText.apply(this.text, op);
  }
}

module.exports = { FakeLive };

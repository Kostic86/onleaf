"use strict";

const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");

const sessions = new WeakMap();
// Not "clipboard-read": a page could look for passwords. ⌘V works without.
const clipboardPermissions = new Set(["clipboard-sanitized-write"]);
const GESTURE_MS = 1500;

function parseURL(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isOrigin(value, origin) {
  const url = parseURL(value);
  return !!url && url.origin === origin && /^https?:$/.test(url.protocol);
}

function requestAllowed(value, origin, signingIn) {
  const url = parseURL(value);
  if (!url) return false;
  if (["data:", "blob:", "devtools:"].includes(url.protocol)) return true;
  if (signingIn && url.protocol === "https:") return true;
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return isOrigin(url.href, origin);
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * Runs in the page as soon as it has a document. Overleaf's store names the
 * document that was clicked, while the editor may go on showing the previous
 * one (without a connection: for as long as that lasts). This notes which one
 * the editor really shows.
 */
const PAGE_HOOK = `(() => {
  if (window.__localleafDoc) return;
  const doc = (window.__localleafDoc = { shown: null, opening: false });
  let wanted = null;
  let watched = null;
  let clicks = 0;
  let quiet;
  const settle = () => {
    clearTimeout(quiet);
    if (wanted === null) return;
    doc.shown = wanted;
    wanted = null;
    clicks = 0;
    doc.opening = false;
  };
  const shown = () => {
    if (clicks < 2) return settle();
    // Somebody who clicks fast gets several states, and nothing tells which
    // is which: only the last one counts.
    clearTimeout(quiet);
    quiet = setTimeout(settle, 1000);
  };
  // Overleaf gives the editor a new state for each document, and only then.
  const watch = () => {
    const view = window.overleaf?.unstable?.store?.get("editor.view");
    if (!view || view === watched) return view;
    watched = view;
    const setState = view.setState;
    view.setState = function (...args) {
      const result = setState.apply(this, args);
      shown();
      return result;
    };
    return view;
  };
  window.addEventListener("doc:after-opened", (event) => {
    const { docId: id, isNewDoc } = event.detail ?? {};
    // false: that one is open already, or still being loaded.
    if (!id || isNewDoc === false) return;
    if (id === doc.shown && wanted === null) return;
    clearTimeout(quiet);
    const before = watch()?.state.doc;
    const began = performance.now();
    wanted = id;
    clicks++;
    doc.opening = true;
    (function check() {
      if (wanted !== id) return;
      const now = watch()?.state.doc;
      // The editor may have got its first document before it could be watched.
      const late = performance.now() - began > 1500;
      if (now && (now.length === 0 ? late : now !== before)) shown();
      else if (performance.now() - began < 10000) setTimeout(check, 20);
    })();
  });
})()`;

/**
 * Runs in the page while it shows no document. A project without a main
 * document, or whose last one is gone, opens with an empty editor and would
 * stay so: open main.tex, or else the first text. Only once Overleaf has said
 * for a moment that nothing is selected, so that it is not just slow.
 */
const PAGE_OPEN = `(() => {
  if (!document.querySelector(".no-file-selection")) {
    window.__localleafEmptySince = null;
    return;
  }
  const since = (window.__localleafEmptySince ??= performance.now());
  if (performance.now() - since < 1000) return;
  window.__localleafEmptySince = null;
  const docs = [...document.querySelectorAll('[data-file-type="doc"]')];
  // The icon's name is part of the whole text.
  const named = (pattern) =>
    docs.find((one) =>
      pattern.test(one.querySelector(".item-name")?.textContent ?? ""),
    );
  const doc = named(/^main\\.tex$/) ?? named(/\\.tex$/) ?? docs[0];
  if (doc) return doc.click();
  for (const folder of document.querySelectorAll(
    '[role="treeitem"][aria-expanded="false"] .file-tree-entity-button',
  )) folder.click();
})()`;

/**
 * Runs in the page: the project's documents as [id, path], from the answer the
 * server gives to every editor that connects.
 */
const PAGE_TREE = `new Promise((resolve, reject) => {
  const meta = (name) =>
    document.querySelector('meta[name="' + name + '"]')?.content;
  const url = new URL(meta("ol-wsUrl") || "/socket.io", window.origin);
  const socket = window.io.connect(url.origin, {
    resource: url.pathname.slice(1),
    "force new connection": true,
    reconnect: false,
    query: "projectId=" + meta("ol-project_id"),
  });
  const end = (settle) => (value) => {
    clearTimeout(timer);
    try { socket.disconnect(); } catch {}
    settle(value);
  };
  const fail = end(reject);
  const timer = setTimeout(fail, 5000, "timeout");
  socket.on("joinProjectResponse", (answer) => {
    const docs = [];
    const walk = (folder, path) => {
      for (const doc of folder.docs || []) docs.push([doc._id, path + doc.name]);
      for (const sub of folder.folders || []) walk(sub, path + sub.name + "/");
    };
    walk(answer.project.rootFolder[0], "");
    end(resolve)(docs);
  });
  for (const name of ["connectionRejected", "connect_failed", "error"]) {
    socket.on(name, fail);
  }
})`;

class LiveView extends EventEmitter {
  static lockDown(session, origin) {
    const url = parseURL(origin);
    if (!url || !isOrigin(origin, url.origin)) throw failure("address-invalid");
    origin = url.origin;
    const existing = sessions.get(session);
    if (existing) {
      if (existing.origin !== origin) throw failure("address-invalid");
      return existing.control;
    }

    const state = { origin, signInContents: null, guards: new Map() };
    state.control = {
      /** The one window that may go to other addresses (https), or null. */
      setSignInContents(id) {
        state.signInContents = id ?? null;
      },
    };
    sessions.set(session, state);
    session.webRequest.onBeforeRequest(
      { urls: ["<all_urls>"] },
      (details, callback) => {
        const guard = state.guards.get(details.webContentsId);
        const navigationAllowed =
          details.resourceType !== "mainFrame" || !guard || guard(details.url);
        callback({
          cancel:
            !navigationAllowed ||
            !requestAllowed(
              details.url,
              origin,
              state.signInContents !== null &&
                details.webContentsId === state.signInContents,
            ),
        });
      },
    );
    session.setPermissionRequestHandler(
      (_contents, permission, callback, details) => {
        callback(
          clipboardPermissions.has(permission) &&
            isOrigin(details?.requestingUrl, origin),
        );
      },
    );
    session.setPermissionCheckHandler(
      (_contents, permission, requestingOrigin) =>
        clipboardPermissions.has(permission) &&
        isOrigin(requestingOrigin, origin),
    );
    return state.control;
  }

  constructor({
    window,
    view,
    session,
    origin,
    projectId,
    openExternal,
    saveDialogPath,
  }) {
    super();
    LiveView.lockDown(session, origin);
    Object.assign(this, {
      window,
      view,
      session,
      projectId,
      openExternal,
      saveDialogPath,
    });
    this.origin = sessions.get(session).origin;
    this.url = `${this.origin}/project/${encodeURIComponent(projectId)}`;
    this._listeners = [];
    this._contents = new Map();
    this._children = new Set();
    this._visible = false;
    this._destroyed = false;
    this._gestureAt = -Infinity;
    this._marker = null;
    this._generation = 0;
    view.setVisible(false);
    this._guard(view.webContents, this.url);
    this._listen(session, "will-download", (event, item, contents) => {
      if (!this._contents.has(contents)) return;
      try {
        item.setSaveDialogOptions({
          defaultPath: saveDialogPath(item.getFilename()),
        });
      } catch {
        event.preventDefault();
      }
    });
  }

  _listen(emitter, name, listener) {
    emitter.on(name, listener);
    this._listeners.push([emitter, name, listener]);
  }

  /**
   * Hand an address to the user's browser: only after a click or key press in
   * the page, once for each. Otherwise a server could open any address there,
   * also those in the home network.
   */
  _external(url) {
    if (Date.now() - this._gestureAt > GESTURE_MS) return;
    this._gestureAt = -Infinity;
    const parsed = parseURL(url);
    if (!parsed || !/^https?:$/.test(parsed.protocol)) return;
    try {
      Promise.resolve(this.openExternal(url)).catch(() => {});
    } catch {
      // Opening the browser must not undo the navigation block.
    }
  }

  _allowNavigation(url, mainFrame = true, loading = false, external = true) {
    if (this._destroyed) return false;
    if (!isOrigin(url, this.origin)) {
      if (external) this._external(url);
      if (loading) this._loading?.fail("server-unreachable");
      return false;
    }
    if (!mainFrame) return true;
    const { pathname } = new URL(url);
    let event;
    let id;
    if (/^\/login\/?$/.test(pathname)) event = "signed-out";
    else if (/^\/project\/?$/.test(pathname)) event = "left";
    else {
      const match = /^\/project\/([^/]+)(?:\/|$)/.exec(pathname);
      if (match) {
        try {
          id = decodeURIComponent(match[1]);
        } catch {
          return false;
        }
        if (id !== this.projectId) event = "other-project";
      }
    }
    if (!event) return true;
    if (loading)
      this._loading?.fail(
        event === "signed-out" ? "signed-out" : "server-unreachable",
      );
    if (event === "other-project") this.emit(event, id);
    else this.emit(event);
    return false;
  }

  _guard(contents, initialURL) {
    const state = sessions.get(this.session);
    const root = contents === this.view.webContents;
    // Only what the user clicked goes to the browser, see _external: no
    // redirects, nothing from frames.
    const guard = (url) => this._allowNavigation(url, root, root, false);
    state.guards.set(contents.id, guard);
    this._contents.set(contents, guard);
    let lastURL = initialURL;
    const before = (event, url) => {
      const mainFrame = event.isMainFrame !== false;
      if (
        !this._allowNavigation(
          event.url ?? url,
          root && mainFrame,
          root && mainFrame,
          mainFrame,
        )
      ) {
        event.preventDefault();
      }
    };
    this._listen(contents, "input-event", (_event, input) => {
      if (
        ["mouseDown", "mouseUp", "keyDown", "rawKeyDown"].includes(input?.type)
      ) {
        this._gestureAt = Date.now();
      }
    });
    // WebRTC does not pass the request filter of the session.
    contents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    this._listen(contents, "will-navigate", before);
    this._listen(contents, "will-frame-navigate", before);
    this._listen(
      contents,
      "will-redirect",
      (event, url, _inPlace, isMainFrame) => {
        const mainFrame = event.isMainFrame ?? isMainFrame ?? true;
        if (
          !this._allowNavigation(
            event.url ?? url,
            root && mainFrame,
            root && mainFrame,
            false,
          )
        ) {
          event.preventDefault();
        }
      },
    );
    const after = (event, url, _inPlace, isMainFrame) => {
      if ((event.isMainFrame ?? isMainFrame) === false) return;
      url = event.url ?? url;
      if (this._allowNavigation(url, root, root, false)) {
        lastURL = url;
      } else {
        // History API changes have already happened when Electron reports them.
        try {
          Promise.resolve(contents.loadURL(lastURL)).catch(() => {});
        } catch {}
      }
    };
    this._listen(contents, "did-navigate", (event, url) => after(event, url));
    this._listen(contents, "did-navigate-in-page", (event, url, isMainFrame) =>
      after(event, url, true, isMainFrame),
    );
    this._listen(
      contents,
      "did-start-navigation",
      (event, _url, isInPlace, isMainFrame) => {
        if (
          root &&
          (event.isMainFrame ?? isMainFrame) !== false &&
          !(event.isSameDocument ?? isInPlace)
        )
          this._generation++;
      },
    );
    this._listen(contents, "render-process-gone", () => {
      this._loading?.fail("server-unreachable");
      this.emit("crashed");
    });
    this._listen(contents, "destroyed", () => {
      state.guards.delete(contents.id);
      this._contents.delete(contents);
      if (contents === this.view.webContents)
        this._loading?.fail("server-unreachable");
    });
    if (root) {
      this._listen(contents, "dom-ready", () => {
        Promise.resolve(contents.executeJavaScript(PAGE_HOOK)).catch(() => {});
      });
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (!this._allowNavigation(url, false)) return { action: "deny" };
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          // An ordinary window, whatever the page asks for: it must not look
          // like a dialog of the system.
          frame: true,
          titleBarStyle: "default",
          transparent: false,
          alwaysOnTop: false,
          kiosk: false,
          fullscreen: false,
          closable: true,
          title: new URL(this.origin).host,
          webPreferences: {
            session: this.session,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInWorker: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
            preload: "",
            webSecurity: true,
            allowRunningInsecureContent: false,
            backgroundThrottling: false,
          },
        },
      };
    });
    this._listen(contents, "did-create-window", (child, details) => {
      this._children.add(child);
      this._guard(child.webContents, details.url);
      this._listen(child, "page-title-updated", (event) =>
        event.preventDefault(),
      );
      this._listen(child, "closed", () => this._children.delete(child));
    });
    this._listen(contents, "will-attach-webview", (event) =>
      event.preventDefault(),
    );
    this._listen(
      contents,
      "did-fail-load",
      (event, _code, _description, _url, isMainFrame) => {
        if (
          contents === this.view.webContents &&
          (event.isMainFrame ?? isMainFrame) !== false
        ) {
          this._loading?.fail("server-unreachable");
        }
      },
    );
  }

  load() {
    if (this._destroyed || this.view.webContents.isDestroyed()) {
      return Promise.reject(failure("server-unreachable"));
    }
    this._loading?.fail("server-unreachable");
    this._marker = randomUUID();
    const marker = this._marker;
    const contents = this.view.webContents;
    return new Promise((resolve, reject) => {
      let active = true;
      let ready = false;
      let marked = false;
      let reading = false;
      const finish = (code) => {
        if (!active) return;
        active = false;
        clearTimeout(timeout);
        clearInterval(interval);
        this._loading = null;
        if (code) reject(failure(code));
        else resolve();
      };
      const poll = async () => {
        if (!active || !ready || reading) return;
        reading = true;
        try {
          if (
            !this._allowNavigation(contents.getURL(), true, true, false) ||
            !active
          )
            return;
          if (!marked) {
            await contents.executeJavaScript(
              `window.__localleafLivePage = ${JSON.stringify(marker)}; true;`,
            );
            marked = true;
          }
          if (!active) return;
          const document = await this.readState();
          if (active && document?.samePage) finish();
          else if (!document) {
            try {
              await contents.executeJavaScript(PAGE_OPEN);
            } catch {
              // the page is not that far yet
            }
          }
        } catch {
          finish("server-unreachable");
        } finally {
          reading = false;
        }
      };
      const timeout = setTimeout(() => finish("server-unreachable"), 30_000);
      const interval = setInterval(() => void poll(), 100);
      this._loading = { fail: finish };
      try {
        Promise.resolve(contents.loadURL(this.url)).then(
          () => {
            ready = true;
            void poll();
          },
          () => finish("server-unreachable"),
        );
      } catch {
        finish("server-unreachable");
      }
    });
  }

  async readState() {
    const contents = this.view.webContents;
    if (this._destroyed || contents.isDestroyed()) return null;
    let timeout;
    try {
      const generation = this._generation;
      const marker = JSON.stringify(this._marker);
      const result = await Promise.race([
        contents.executeJavaScript(`(() => {
          const v = window.overleaf?.unstable?.store?.get("editor.view");
          const doc = window.__localleafDoc;
          if (!v || !doc?.shown || doc.opening) return null;
          return {
            text: v.state.doc.toString(),
            docId: doc.shown,
            readOnly: v.state.readOnly,
            cursor: v.state.selection.main.head,
            samePage: ${marker} !== null && window.__localleafLivePage === ${marker}
          };
        })()`),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(null), 2000);
        }),
      ]);
      if (
        this._destroyed ||
        contents.isDestroyed() ||
        generation !== this._generation ||
        marker !== JSON.stringify(this._marker)
      )
        return null;
      return result ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Show a line of a document; false if the page does not get there. */
  async goTo(docId, line) {
    const contents = this.view.webContents;
    if (this._destroyed || contents.isDestroyed()) return false;
    const values = JSON.stringify([String(docId), Number(line)]);
    try {
      return await contents.executeJavaScript(`(async () => {
        const [id, line] = ${values};
        const pause = (ms) => new Promise((done) => setTimeout(done, ms));
        const shown = () => window.__localleafDoc?.shown === id;
        if (!shown()) {
          const entry = () =>
            [...document.querySelectorAll("[data-file-id]")]
              .find((one) => one.dataset.fileId === id);
          // Closed folders are not in the page: open them, one level a turn.
          for (let level = 0; level < 10 && !entry(); level++) {
            const closed = document.querySelectorAll(
              '[role="treeitem"][aria-expanded="false"] .file-tree-entity-button',
            );
            if (closed.length === 0) break;
            for (const folder of closed) folder.click();
            await pause(100);
          }
          if (!entry()) return false;
          entry().click();
          for (let i = 0; i < 50 && !shown(); i++) await pause(100);
          if (!shown()) return false;
          await pause(300);
        }
        window.dispatchEvent(
          new CustomEvent("editor:gotoLine", { detail: { gotoLine: line } }),
        );
        return true;
      })()`);
    } catch {
      return false;
    }
  }

  /** docId -> path of every document in the project, or null. */
  async readTree() {
    const contents = this.view.webContents;
    if (this._destroyed || contents.isDestroyed()) return null;
    let timer;
    try {
      const docs = await Promise.race([
        contents.executeJavaScript(PAGE_TREE),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 6000, null);
        }),
      ]);
      const usable = ([id, path]) =>
        typeof id === "string" && typeof path === "string";
      return Array.isArray(docs) ? new Map(docs.filter(usable)) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  show(bounds) {
    if (
      this._destroyed ||
      this.window.isDestroyed() ||
      this.view.webContents.isDestroyed()
    )
      return;
    if (bounds) this.setBounds(bounds);
    if (!this._visible) this.window.contentView.addChildView(this.view);
    this._visible = true;
    this.view.setVisible(true);
  }

  hide() {
    if (this._destroyed) return;
    const contents = this.view.webContents;
    const focused = !contents.isDestroyed() && contents.isFocused();
    this.view.setVisible(false);
    if (this._visible && !this.window.isDestroyed())
      this.window.contentView.removeChildView(this.view);
    this._visible = false;
    if (focused && !this.window.isDestroyed()) this.window.webContents.focus();
  }

  setBounds(bounds) {
    if (!this._destroyed) this.view.setBounds(bounds);
  }

  focus() {
    if (
      this._visible &&
      !this._destroyed &&
      !this.view.webContents.isDestroyed()
    ) {
      this.view.webContents.focus();
    }
  }

  destroy() {
    if (this._destroyed) return;
    this.hide();
    this._destroyed = true;
    this._loading?.fail("server-unreachable");
    for (const [emitter, name, listener] of this._listeners) {
      emitter.removeListener(name, listener);
    }
    this._listeners = [];
    const { guards } = sessions.get(this.session);
    for (const [contents, guard] of this._contents) {
      if (guards.get(contents.id) === guard) guards.delete(contents.id);
      if (!contents.isDestroyed())
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
    }
    this._contents.clear();
    for (const child of this._children) {
      if (!child.isDestroyed()) child.destroy();
    }
    this._children.clear();
    if (!this.view.webContents.isDestroyed()) this.view.webContents.close();
  }
}

module.exports = { LiveView };

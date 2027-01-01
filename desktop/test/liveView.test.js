"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const { LiveView } = require("../main/live/LiveView");

const ORIGIN = "https://tex.example.org";
const PROJECT = "project-a";
const PROJECT_URL = `${ORIGIN}/project/${PROJECT}`;
const foreignURLs = [
  "https://tex.example.org.evil.com/project/a",
  "https://tex.example.org@evil.com/project/a",
  "https://tex.example.org:444/project/a",
  "http://tex.example.org/project/a",
  "https://evil.com/project/a",
  "http://localhost:3000/project/a",
];

function event(details = {}) {
  return {
    ...details,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.registrations = 0;
    this.webRequest = {
      onBeforeRequest: (filter, listener) => {
        this.registrations++;
        this.filter = filter;
        this.beforeRequest = listener;
      },
    };
  }

  setPermissionRequestHandler(handler) {
    this.permissionRequest = handler;
  }
  setPermissionCheckHandler(handler) {
    this.permissionCheck = handler;
  }

  request(url, extra = {}) {
    let result;
    this.beforeRequest({ url, resourceType: "xhr", ...extra }, (value) => {
      result = value;
    });
    assert.equal(typeof result?.cancel, "boolean");
    return result.cancel;
  }

  permission(permission, requestingUrl) {
    let result;
    this.permissionRequest(
      null,
      permission,
      (value) => {
        result = value;
      },
      { requestingUrl },
    );
    return result;
  }
}

let nextContentsId = 0;

class FakeContents extends EventEmitter {
  constructor(session) {
    super();
    this.id = ++nextContentsId;
    this.session = session;
    this.url = "about:blank";
    this.loads = [];
    this.scripts = [];
    this.focused = false;
    this.closed = false;
    this.newPage();
  }

  newPage({
    text = "\\documentclass{article}",
    docId = "doc-a",
    readOnly = false,
    cursor = 17,
    editor = true,
  } = {}) {
    this.values = new Map([
      [
        "editor.view",
        {
          state: {
            doc: { toString: () => text },
            readOnly,
            selection: { main: { head: cursor } },
          },
        },
      ],
    ]);
    // As PAGE_HOOK leaves it; the hook itself has its own test.
    this.page = { __localleafDoc: { shown: docId, opening: false } };
    if (editor) this.page.overleaf = { unstable: { store: this.values } };
    this.context = vm.createContext({ window: this.page });
  }

  commit(url, options) {
    this.emit(
      "did-start-navigation",
      event({ url, isMainFrame: true, isSameDocument: false }),
    );
    this.url = url;
    this.newPage(options);
    this.emit("did-navigate", event({ url, isMainFrame: true }));
  }

  loadURL(url) {
    if (this.closed) throw new Error("Object has been destroyed");
    this.loads.push(url);
    if (this.loadHook) return this.loadHook(url);
    const cancel = this.session.request(url, {
      resourceType: "mainFrame",
      webContentsId: this.id,
    });
    if (cancel) return Promise.reject(new Error("ERR_BLOCKED_BY_CLIENT"));
    this.commit(url, this.pageOptions);
    return Promise.resolve();
  }

  executeJavaScript(source) {
    if (this.closed) throw new Error("Object has been destroyed");
    this.scripts.push(source);
    if (this.scriptHook) return this.scriptHook(source);
    return Promise.resolve(
      structuredClone(vm.runInContext(source, this.context)),
    );
  }

  setWindowOpenHandler(handler) {
    if (this.closed) throw new Error("Object has been destroyed");
    this.windowOpen = handler;
  }
  setWebRTCIPHandlingPolicy(policy) {
    this.webRTCPolicy = policy;
  }
  getURL() {
    return this.url;
  }
  isDestroyed() {
    return this.closed;
  }
  isFocused() {
    if (this.closed) throw new Error("Object has been destroyed");
    return this.focused;
  }
  focus() {
    if (this.closed) throw new Error("Object has been destroyed");
    this.focused = true;
  }
  close() {
    this.closed = true;
    this.emit("destroyed");
  }
}

class FakeWindow extends EventEmitter {
  constructor(session) {
    super();
    this.webContents = new FakeContents(session);
    this.children = new Set();
    this.contentView = {
      addChildView: (view) => this.children.add(view),
      removeChildView: (view) => {
        this.children.delete(view);
        view.webContents.focused = false;
      },
    };
  }

  isDestroyed() {
    return !!this.closed;
  }
  destroy() {
    this.closed = true;
    this.webContents.close();
    this.emit("closed");
  }
}

class FakeView {
  constructor(session) {
    this.webContents = new FakeContents(session);
    this.visible = true;
  }

  setVisible(value) {
    this.visible = value;
  }
  setBounds(value) {
    this.bounds = value;
  }
}

function makeWorld(t, options = {}) {
  const session = options.session ?? new FakeSession();
  const window = new FakeWindow(session);
  const view = new FakeView(session);
  const external = [];
  const filenames = [];
  const live = new LiveView({
    window,
    view,
    session,
    origin: ORIGIN,
    projectId: PROJECT,
    openExternal: (url) => external.push(url),
    saveDialogPath: (filename) => {
      filenames.push(filename);
      return `/downloads/${filename}`;
    },
    ...options,
  });
  t.after(() => live.destroy());
  return {
    live,
    window,
    view,
    session,
    contents: view.webContents,
    external,
    filenames,
  };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function mockTime(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
}

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    return true;
  };
}

describe("LiveView session locks", () => {
  test("installs one listener per session, reuses its control and rejects conflicting origins", () => {
    const session = new FakeSession();
    const control = LiveView.lockDown(session, ORIGIN);
    assert.deepEqual(session.filter, { urls: ["<all_urls>"] });
    assert.equal(LiveView.lockDown(session, ORIGIN), control);
    assert.equal(session.registrations, 1);
    assert.throws(
      () => LiveView.lockDown(session, "https://elsewhere.example.org"),
      assertCode("address-invalid"),
    );
    assert.throws(
      () => LiveView.lockDown(new FakeSession(), "file:///app"),
      assertCode("address-invalid"),
    );
    assert.throws(
      () => LiveView.lockDown(new FakeSession(), "bad URL"),
      assertCode("address-invalid"),
    );
    assert.equal(session.registrations, 1);
  });

  test("allows only exact origin HTTP and websocket requests plus data, blob and devtools", () => {
    const session = new FakeSession();
    LiveView.lockDown(session, ORIGIN);
    for (const url of [
      `${ORIGIN}/project/a?x=1`,
      `${ORIGIN}:443/file`,
      "wss://tex.example.org/socket.io/?transport=websocket",
      "wss://tex.example.org:443/socket.io/",
      "data:text/plain,hello",
      `blob:${ORIGIN}/some-id`,
      "blob:https://elsewhere.example.org/id",
      "devtools://devtools/bundled/inspector.html",
    ])
      assert.equal(session.request(url), false, url);
    for (const url of [
      ...foreignURLs,
      "wss://tex.example.org.evil.com/socket",
      "wss://tex.example.org:444/socket",
      "ws://tex.example.org/socket",
      "wss://evil.com/socket",
      "file:///Applications/LocalLeaf/index.html",
      "localleaf://app/index.html",
      "javascript:alert(1)",
      "about:blank",
      "ftp://tex.example.org/file",
      "broken",
    ])
      assert.equal(session.request(url), true, url);
  });

  test("keeps explicit HTTP and nondefault ports distinct, including websocket ports", () => {
    const session = new FakeSession();
    LiveView.lockDown(session, "http://tex.example.org:8080");
    for (const url of [
      "http://tex.example.org:8080/file",
      "ws://tex.example.org:8080/socket",
    ]) {
      assert.equal(session.request(url), false, url);
    }
    for (const url of [
      "http://tex.example.org/file",
      "ws://tex.example.org/socket",
      "https://tex.example.org:8080/file",
      "wss://tex.example.org:8080/socket",
    ]) {
      assert.equal(session.request(url), true, url);
    }
  });

  test("sign-in permits foreign HTTPS only for the selected contents ID until cleared", () => {
    const session = new FakeSession();
    const other = new FakeSession();
    const control = LiveView.lockDown(session, ORIGIN);
    LiveView.lockDown(other, ORIGIN);
    assert.equal(control.setSignInMode, undefined);
    control.setSignInContents(42);
    const url = "https://identity.example.net/login";
    assert.equal(session.request(url, { webContentsId: 42 }), false);
    for (const webContentsId of [undefined, null, 0, 41, "42"]) {
      assert.equal(session.request(url, { webContentsId }), true);
    }
    assert.equal(other.request("https://identity.example.net/login"), true);
    for (const url of [
      "http://identity.example.net/login",
      "wss://identity.example.net/socket",
      "file:///app/index.html",
    ])
      assert.equal(session.request(url, { webContentsId: 42 }), true);
    control.setSignInContents(43);
    assert.equal(session.request(url, { webContentsId: 42 }), true);
    assert.equal(session.request(url, { webContentsId: 43 }), false);
    control.setSignInContents(null);
    assert.equal(session.request(url, { webContentsId: 43 }), true);
    assert.equal(session.request(url), true);
    assert.equal(session.registrations, 1);
  });

  test("both permission handlers allow only sanitized clipboard writes for the exact origin", () => {
    const session = new FakeSession();
    const control = LiveView.lockDown(session, ORIGIN);
    control.setSignInContents(42);
    for (const permission of ["clipboard-sanitized-write"]) {
      assert.equal(session.permission(permission, `${ORIGIN}/project/a`), true);
      assert.equal(session.permissionCheck(null, permission, ORIGIN), true);
      for (const url of [
        ...foreignURLs,
        undefined,
        "null",
        "file:///app",
        `blob:${ORIGIN}/id`,
      ]) {
        assert.equal(session.permission(permission, url), false, String(url));
        assert.equal(
          session.permissionCheck(null, permission, url),
          false,
          String(url),
        );
      }
    }
    for (const permission of [
      "clipboard-read",
      "clipboard-write",
      "media",
      "geolocation",
      "notifications",
      "fullscreen",
      "unknown",
    ]) {
      assert.equal(session.permission(permission, ORIGIN), false, permission);
      assert.equal(
        session.permissionCheck(null, permission, ORIGIN),
        false,
        permission,
      );
    }
    let allowed;
    session.permissionRequest(null, "clipboard-read", (value) => {
      allowed = value;
    });
    assert.equal(allowed, false);
  });
});

describe("LiveView loading and page state", () => {
  test("is an EventEmitter, loads the project and reads the real store script", async (t) => {
    const { live, contents } = makeWorld(t);
    assert.ok(live instanceof EventEmitter);
    contents.pageOptions = {
      text: "hello\nworld",
      docId: "doc-b",
      readOnly: true,
      cursor: 9,
    };
    await live.load();
    assert.deepEqual(contents.loads, [PROJECT_URL]);
    assert.deepEqual(await live.readState(), {
      text: "hello\nworld",
      docId: "doc-b",
      readOnly: true,
      cursor: 9,
      samePage: true,
    });
  });

  test("the page hook names the document the editor shows, not the clicked one", async (t) => {
    const { contents } = makeWorld(t);
    const sources = [];
    contents.scriptHook = async (source) => sources.push(source);
    contents.emit("dom-ready");
    const listeners = [];
    const timers = new Map();
    let ids = 0;
    let now = 0;
    const empty = { length: 0 }; // CodeMirror has one object for all of them
    const view = {
      state: { doc: empty },
      setState(state) {
        this.state = state;
      },
    };
    const store = new Map();
    const window = {
      overleaf: { unstable: { store } },
      addEventListener: (name, listener) => {
        assert.equal(name, "doc:after-opened");
        listeners.push(listener);
      },
    };
    const context = vm.createContext({
      window,
      performance: { now: () => now },
      setTimeout: (run) => (timers.set(++ids, run), ids),
      clearTimeout: (id) => timers.delete(id),
    });
    vm.runInContext(sources[0], context);
    vm.runInContext(sources[0], context); // once is enough
    assert.equal(listeners.length, 1);
    const open = (docId, isNewDoc = true) =>
      listeners[0]({ detail: { docId, isNewDoc } });
    const state = () => [
      window.__localleafDoc.shown,
      window.__localleafDoc.opening,
    ];
    const later = (ms) => {
      now += ms;
      const due = [...timers.values()];
      timers.clear();
      for (const run of due) run();
    };
    // The first document is an empty one, in an editor that came first.
    open("doc-empty");
    store.set("editor.view", view);
    later(20);
    assert.deepEqual(state(), [null, true]);
    later(1600);
    assert.deepEqual(state(), ["doc-empty", false]);
    // From one empty document to another.
    open("doc-empty-2");
    later(20);
    assert.deepEqual(state(), ["doc-empty", true]);
    view.setState({ doc: empty });
    assert.deepEqual(state(), ["doc-empty-2", false]);
    // The click on a document that is still being loaded says nothing.
    open("doc-two", false);
    view.state = { doc: { length: 5 } }; // somebody types in the old one
    later(20);
    assert.deepEqual(state(), ["doc-empty-2", false]);
    open("doc-two");
    later(20);
    assert.deepEqual(state(), ["doc-empty-2", true]);
    view.setState({ doc: { length: 7 } });
    assert.deepEqual(state(), ["doc-two", false]);
    // To the next one and back at once: the last click counts.
    open("doc-three");
    open("doc-two");
    view.setState({ doc: { length: 3 } });
    assert.deepEqual(state(), ["doc-two", true]);
    view.setState({ doc: { length: 7 } });
    later(1000);
    assert.deepEqual(state(), ["doc-two", false]);
  });

  test("the file tree becomes a map; anything else is no tree", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.scriptHook = async () => [["id", "a/b.tex"], [1, "x"], ["y"]];
    assert.deepEqual([...(await live.readTree())], [["id", "a/b.tex"]]);
    contents.scriptHook = async () => ({ id: "a" });
    assert.equal(await live.readTree(), null);
    contents.scriptHook = async () => {
      throw new Error("no socket");
    };
    assert.equal(await live.readTree(), null);
  });

  test("encodes the project ID as one path segment", async (t) => {
    const { live, contents } = makeWorld(t, { projectId: "a/b?c#d" });
    await live.load();
    assert.equal(contents.loads[0], `${ORIGIN}/project/a%2Fb%3Fc%23d`);
  });

  test("waits for the editor document after the page loads", async (t) => {
    mockTime(t);
    const { live, contents } = makeWorld(t);
    contents.pageOptions = { editor: false };
    let settled = false;
    const loading = live.load().then(() => {
      settled = true;
    });
    await flush();
    assert.equal(settled, false);
    contents.page.overleaf = { unstable: { store: contents.values } };
    t.mock.timers.tick(100);
    await loading;
    assert.equal(settled, true);
  });

  for (const [names, opened] of [
    [["refs.bib", "main.tex", "a.tex"], "main.tex"],
    [["refs.bib", "domain.tex"], "domain.tex"],
    [["notes.md"], "notes.md"],
  ]) {
    test(`no document is open: ${opened} of ${names} is opened`, async (t) => {
      mockTime(t);
      const { live, contents } = makeWorld(t);
      let clock = 0;
      let nothing = true;
      const clicked = [];
      contents.pageOptions = { docId: null };
      const files = names.map((name) => ({
        querySelector: () => ({ textContent: name }),
        click() {
          clicked.push(name);
          nothing = false;
          contents.page.__localleafDoc.shown = name;
        },
      }));
      const loading = live.load();
      await flush();
      contents.context.performance = { now: () => clock };
      contents.context.document = {
        querySelector: () => (nothing ? {} : null),
        querySelectorAll: () => files,
      };
      for (clock = 0; clock < 1500; clock += 100) {
        // It may only be slow: nothing is touched in the first second.
        if (clock === 900) assert.deepEqual(clicked, []);
        t.mock.timers.tick(100);
        await flush();
      }
      await loading;
      assert.deepEqual(clicked, [opened]);
    });
  }

  test("an empty document is a loaded document and cursor zero is preserved", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.pageOptions = { text: "", cursor: 0 };
    await live.load();
    const state = await live.readState();
    assert.equal(state.text, "");
    assert.equal(state.cursor, 0);
    assert.equal(state.readOnly, false);
  });

  test("a reload between reads loses the load marker, even at the same URL", async (t) => {
    const { live, contents } = makeWorld(t);
    await live.load();
    assert.equal((await live.readState()).samePage, true);
    await contents.loadURL(PROJECT_URL);
    assert.equal((await live.readState()).samePage, false);
    assert.equal((await live.readState()).samePage, false);
    await live.load();
    assert.equal((await live.readState()).samePage, true);
  });

  test("a state result from before a reload is discarded if it arrives after the reload", async (t) => {
    const { live, contents } = makeWorld(t);
    await live.load();
    let answer;
    contents.scriptHook = (source) => {
      const oldState = structuredClone(
        vm.runInContext(source, contents.context),
      );
      return new Promise((resolve) => {
        answer = () => resolve(oldState);
      });
    };
    const reading = live.readState();
    await contents.loadURL(PROJECT_URL);
    answer();
    assert.equal(await reading, null);
    contents.scriptHook = null;
    assert.equal((await live.readState()).samePage, false);
  });

  test("an in-page navigation during a read keeps that document valid", async (t) => {
    const { live, contents } = makeWorld(t);
    await live.load();
    let answer;
    contents.scriptHook = (source) => {
      const state = structuredClone(vm.runInContext(source, contents.context));
      return new Promise((resolve) => {
        answer = () => resolve(state);
      });
    };
    const reading = live.readState();
    const url = `${PROJECT_URL}#section`;
    contents.emit(
      "did-start-navigation",
      event({ url, isMainFrame: true, isSameDocument: true }),
    );
    contents.emit("did-navigate-in-page", event({ url, isMainFrame: true }));
    answer();
    assert.equal((await reading).samePage, true);
  });

  test("an allowed in-page route keeps the marker and later blocked routes restore that URL", async (t) => {
    const { live, contents } = makeWorld(t);
    await live.load();
    const url = `${PROJECT_URL}#section-two`;
    contents.url = url;
    contents.emit("did-navigate-in-page", event({ url, isMainFrame: true }));
    assert.equal((await live.readState()).samePage, true);
    contents.url = `${ORIGIN}/project`;
    contents.emit(
      "did-navigate-in-page",
      event({ url: contents.url, isMainFrame: true }),
    );
    assert.equal(contents.loads.at(-1), url);
    assert.equal((await live.readState()).samePage, false);
  });

  test("state before load has no matching page marker", async (t) => {
    const { live } = makeWorld(t);
    assert.equal((await live.readState()).samePage, false);
  });

  test("missing editor, throwing store, rejected execution and destroyed contents return null", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.newPage({ editor: false });
    assert.equal(await live.readState(), null);
    contents.newPage();
    contents.values.delete("editor.view");
    assert.equal(await live.readState(), null);
    contents.newPage();
    contents.values.get("editor.view").state.doc.toString = () => {
      throw new Error("secret page contents");
    };
    assert.equal(await live.readState(), null);
    contents.scriptHook = () => Promise.reject(new Error("secret cookies"));
    assert.equal(await live.readState(), null);
    contents.scriptHook = () => {
      throw new Error("destroyed");
    };
    assert.equal(await live.readState(), null);
    live.destroy();
    assert.equal(await live.readState(), null);
  });

  test("a page whose script never answers returns null within two seconds", async (t) => {
    mockTime(t);
    const { live, contents } = makeWorld(t);
    contents.scriptHook = () => new Promise(() => {});
    let settled = false;
    const reading = live.readState().then((value) => {
      settled = true;
      return value;
    });
    t.mock.timers.tick(1999);
    await flush();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assert.equal(await reading, null);
  });

  test("a script rejection after the timeout is contained", async (t) => {
    mockTime(t);
    const { live, contents } = makeWorld(t);
    let rejectScript;
    contents.scriptHook = () =>
      new Promise((_resolve, reject) => {
        rejectScript = reject;
      });
    const reading = live.readState();
    t.mock.timers.tick(2000);
    assert.equal(await reading, null);
    rejectScript(new Error("late page failure"));
    await flush();
  });

  test("undefined execution results are treated as failure, and destroy discards pending state", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.scriptHook = () => Promise.resolve(undefined);
    assert.equal(await live.readState(), null);
    let answer;
    contents.scriptHook = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const reading = live.readState();
    live.destroy();
    answer({ text: "stale document", samePage: true });
    assert.equal(await reading, null);
  });

  test("load rejects signed-out when a server redirect attempts /login", async (t) => {
    const { live, contents } = makeWorld(t);
    let signedOut = 0;
    live.on("signed-out", () => signedOut++);
    contents.loadHook = () => {
      const redirect = event({
        url: `${ORIGIN}/login?next=project`,
        isMainFrame: true,
      });
      contents.emit("will-redirect", redirect);
      assert.equal(redirect.prevented, true);
      return Promise.reject(new Error("ERR_ABORTED"));
    };
    await assert.rejects(live.load(), assertCode("signed-out"));
    assert.equal(signedOut, 1);
  });

  test("load checks the final URL even when loadURL emits no will-navigate", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.loadHook = () => {
      contents.url = `${ORIGIN}/login`;
      return Promise.resolve();
    };
    await assert.rejects(live.load(), assertCode("signed-out"));
  });

  test("loadURL failures and thrown failures expose only the specified coded Error", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.loadHook = () =>
      Promise.reject(new Error("password=secret; private HTML"));
    await assert.rejects(live.load(), assertCode("server-unreachable"));
    contents.loadHook = () => {
      throw new Error("cookie=secret");
    };
    await assert.rejects(live.load(), assertCode("server-unreachable"));
  });

  test("main-frame load failure rejects, while a subframe failure does not", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.loadHook = () => new Promise(() => {});
    let settled = false;
    const loading = live.load();
    loading.catch(() => {
      settled = true;
    });
    contents.emit("did-fail-load", event(), -105, "secret", PROJECT_URL, false);
    await flush();
    assert.equal(settled, false);
    contents.emit("did-fail-load", event(), -105, "secret", PROJECT_URL, true);
    await assert.rejects(loading, assertCode("server-unreachable"));
  });

  for (const kind of [
    "navigation never finishes",
    "no editor",
    "script never answers",
  ]) {
    test(`load reaches its 30-second deadline: ${kind}`, async (t) => {
      mockTime(t);
      const { live, contents } = makeWorld(t);
      if (kind === "navigation never finishes")
        contents.loadHook = () => new Promise(() => {});
      if (kind === "no editor") contents.pageOptions = { editor: false };
      if (kind === "script never answers")
        contents.scriptHook = () => new Promise(() => {});
      let settled = false;
      const loading = live.load();
      loading.catch(() => {
        settled = true;
      });
      await flush();
      t.mock.timers.tick(29_999);
      await flush();
      assert.equal(settled, false);
      t.mock.timers.tick(1);
      await assert.rejects(loading, assertCode("server-unreachable"));
    });
  }
});

describe("LiveView navigation and popups", () => {
  for (const name of [
    "will-navigate",
    "will-frame-navigate",
    "will-redirect",
  ]) {
    test(`${name} prevents leaving, signing out and switching projects`, (t) => {
      const { live, contents } = makeWorld(t);
      const seen = [];
      live.on("left", () => seen.push(["left"]));
      live.on("signed-out", () => seen.push(["signed-out"]));
      live.on("other-project", (id) => seen.push(["other-project", id]));
      for (const path of [
        "/project?sort=name",
        "/login/?next=project",
        "/project/project-b/editor",
      ]) {
        const navigation = event({ url: ORIGIN + path, isMainFrame: true });
        contents.emit(name, navigation);
        assert.equal(navigation.prevented, true, path);
      }
      assert.deepEqual(seen, [
        ["left"],
        ["signed-out"],
        ["other-project", "project-b"],
      ]);
      for (const path of [
        `/project/${PROJECT}`,
        `/project/${PROJECT}/output/output.pdf`,
        "/fonts/font.woff",
      ]) {
        const navigation = event({ url: ORIGIN + path, isMainFrame: true });
        contents.emit(name, navigation);
        assert.equal(navigation.prevented, false, path);
      }
    });

    test(`${name} rejects lookalikes, app pages and unsafe schemes`, (t) => {
      const { contents, external } = makeWorld(t);
      for (const url of [
        ...foreignURLs,
        "file:///app/index.html",
        "localleaf://app/",
        "javascript:alert(1)",
        "data:text/html,hi",
        `blob:${ORIGIN}/id`,
        "devtools://devtools/",
        "bad URL",
      ]) {
        contents.emit("input-event", event(), { type: "mouseDown" });
        const navigation = event({ url, isMainFrame: true });
        contents.emit(name, navigation);
        assert.equal(navigation.prevented, true, url);
      }
      assert.deepEqual(external, name === "will-redirect" ? [] : foreignURLs);
    });
  }

  test("supports positional navigation events and ignores subframe project routes", (t) => {
    const { live, contents, external } = makeWorld(t);
    let signedOut = 0;
    live.on("signed-out", () => signedOut++);
    const redirect = event();
    contents.emit("will-redirect", redirect, `${ORIGIN}/login`, false, false);
    assert.equal(redirect.prevented, false);
    const frame = event({ url: `${ORIGIN}/login`, isMainFrame: false });
    contents.emit("will-frame-navigate", frame);
    assert.equal(frame.prevented, false);
    assert.equal(signedOut, 0);
    contents.emit("input-event", event(), { type: "keyDown" });
    const foreign = event();
    contents.emit("will-navigate", foreign, foreignURLs[0]);
    assert.equal(foreign.prevented, true);
    assert.deepEqual(external, [foreignURLs[0]]);
  });

  test("direct loadURL calls get the same request guards without will-navigate", async (t) => {
    const { live, contents, external } = makeWorld(t);
    const seen = [];
    live.on("left", () => seen.push("left"));
    live.on("signed-out", () => seen.push("signed-out"));
    live.on("other-project", (id) => seen.push(id));
    await live.load();
    for (const url of [
      ...foreignURLs,
      `${ORIGIN}/project`,
      `${ORIGIN}/login`,
      `${ORIGIN}/project/other`,
      "file:///app/index.html",
      "data:text/html,hi",
      `blob:${ORIGIN}/id`,
    ]) {
      contents.emit("input-event", event(), { type: "mouseDown" });
      await assert.rejects(contents.loadURL(url));
      assert.equal(contents.getURL(), PROJECT_URL);
    }
    assert.deepEqual(seen, ["left", "signed-out", "other"]);
    assert.deepEqual(external, []);
  });

  test("blocked popups and subframes do not abort the main page's pending load", async (t) => {
    mockTime(t);
    const { live, contents, external } = makeWorld(t);
    contents.pageOptions = { editor: false };
    const loading = live.load();
    await flush();
    assert.deepEqual(contents.windowOpen({ url: foreignURLs[0] }), {
      action: "deny",
    });
    const frame = event({ url: foreignURLs[1], isMainFrame: false });
    contents.emit("will-frame-navigate", frame);
    assert.equal(frame.prevented, true);
    contents.page.overleaf = { unstable: { store: contents.values } };
    t.mock.timers.tick(100);
    await loading;
    assert.deepEqual(external, []);
  });

  test("in-page project-list, login and other-project changes emit events and restore the page", async (t) => {
    const { live, contents } = makeWorld(t);
    await live.load();
    const seen = [];
    live.on("left", () => seen.push("left"));
    live.on("signed-out", () => seen.push("signed-out"));
    live.on("other-project", (id) => seen.push(id));
    for (const path of ["/project", "/login", "/project/another%20id"]) {
      contents.url = ORIGIN + path;
      contents.emit("did-navigate-in-page", event(), contents.url, true);
      assert.equal(contents.getURL(), PROJECT_URL);
    }
    contents.emit("did-navigate-in-page", event(), `${ORIGIN}/login`, false);
    assert.deepEqual(seen, ["left", "signed-out", "another id"]);
  });

  test("a committed forbidden navigation is restored even if no cancellable event ran", async (t) => {
    const { live, contents, external } = makeWorld(t);
    await live.load();
    contents.emit("input-event", event(), { type: "mouseDown" });
    contents.url = foreignURLs[0];
    contents.emit("did-navigate", event({ url: contents.url }));
    assert.equal(contents.url, PROJECT_URL);
    assert.deepEqual(external, []);
  });

  test("same-origin popups have the same session and explicit sandbox preferences", (t) => {
    const { contents, session } = makeWorld(t);
    const result = contents.windowOpen({
      url: `${ORIGIN}/output.pdf`,
      features:
        "nodeIntegration=yes,frame=no,alwaysOnTop=yes,kiosk=yes,transparent=yes,fullscreen=yes,title=System Login",
    });
    assert.equal(result.action, "allow");
    const { webPreferences, ...windowOptions } =
      result.overrideBrowserWindowOptions;
    assert.deepEqual(windowOptions, {
      frame: true,
      titleBarStyle: "default",
      transparent: false,
      alwaysOnTop: false,
      kiosk: false,
      fullscreen: false,
      closable: true,
      title: "tex.example.org",
    });
    assert.deepEqual(webPreferences, {
      session,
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
    });
    for (const path of ["/project", "/login", "/project/project-b"]) {
      assert.equal(
        contents.windowOpen({ url: ORIGIN + path }).action,
        "allow",
        path,
      );
    }
  });

  test("foreign HTTP popups go to the browser and every other scheme is denied", (t) => {
    const { contents, external } = makeWorld(t);
    for (const url of [
      ...foreignURLs,
      "file:///app/index.html",
      "javascript:alert(1)",
      "about:blank",
      "data:text/html,hi",
      `blob:${ORIGIN}/id`,
      "mailto:a@example.org",
    ]) {
      contents.emit("input-event", event(), { type: "mouseUp" });
      assert.deepEqual(contents.windowOpen({ url }), { action: "deny" }, url);
    }
    assert.deepEqual(external, foreignURLs);
  });

  test("popup children and grandchildren receive navigation, request and window locks", async (t) => {
    const { live, contents, session, external } = makeWorld(t);
    const child = new FakeWindow(session);
    contents.emit("did-create-window", child, { url: `${ORIGIN}/output.pdf` });
    contents.emit("input-event", event(), { type: "mouseDown" });
    const redirect = event({ url: foreignURLs[0], isMainFrame: true });
    child.webContents.emit("will-redirect", redirect);
    assert.equal(redirect.prevented, true);
    await child.webContents.loadURL(`${ORIGIN}/project/project-b`);
    await assert.rejects(child.webContents.loadURL(foreignURLs[2]));
    assert.deepEqual(
      child.webContents.windowOpen({ url: "file:///app/index.html" }),
      { action: "deny" },
    );
    const grandchild = new FakeWindow(session);
    child.webContents.emit("did-create-window", grandchild, {
      url: `${ORIGIN}/output.pdf`,
    });
    assert.deepEqual(external, []);
    grandchild.webContents.emit("input-event", event(), { type: "keyDown" });
    assert.deepEqual(
      grandchild.webContents.windowOpen({ url: foreignURLs[1] }),
      { action: "deny" },
    );
    assert.deepEqual(external, [foreignURLs[1]]);
    for (const popup of [child, grandchild]) {
      const title = event();
      popup.emit("page-title-updated", title, "System password required");
      assert.equal(title.prevented, true);
      assert.equal(popup.webContents.webRTCPolicy, "disable_non_proxied_udp");
    }
    assert.equal(session.registrations, 1);
    live.destroy();
    assert.equal(child.isDestroyed(), true);
    assert.equal(grandchild.isDestroyed(), true);
  });

  test("external browser failures cannot escape or change a denial", async (t) => {
    const { live, contents } = makeWorld(t, {
      openExternal: () => {
        throw new Error("browser failure");
      },
    });
    contents.emit("input-event", event(), { type: "mouseDown" });
    assert.deepEqual(contents.windowOpen({ url: foreignURLs[0] }), {
      action: "deny",
    });
    live.openExternal = () => Promise.reject(new Error("browser failure"));
    contents.emit("input-event", event(), { type: "rawKeyDown" });
    const navigation = event({ url: foreignURLs[0] });
    contents.emit("will-navigate", navigation);
    assert.equal(navigation.prevented, true);
    await flush();
  });

  test("only the four accepted input types permit one browser opening per gesture", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 10000 });
    const { contents, external } = makeWorld(t);
    assert.equal(contents.webRTCPolicy, "disable_non_proxied_udp");
    contents.emit("before-input-event", event(), { type: "keyDown" });
    contents.windowOpen({ url: foreignURLs[0] });
    assert.deepEqual(external, []);
    for (const type of [
      "mouseMove",
      "mouseWheel",
      "keyUp",
      "char",
      undefined,
    ]) {
      contents.emit("input-event", event(), { type });
      assert.deepEqual(contents.windowOpen({ url: foreignURLs[0] }), {
        action: "deny",
      });
      const navigation = event({ url: foreignURLs[0], isMainFrame: true });
      contents.emit("will-navigate", navigation);
      assert.equal(navigation.prevented, true);
    }
    assert.deepEqual(external, []);
    for (const type of ["mouseDown", "mouseUp", "keyDown", "rawKeyDown"]) {
      contents.emit("input-event", event(), { type });
      const navigation = event({ url: foreignURLs[0], isMainFrame: true });
      contents.emit("will-navigate", navigation);
      assert.equal(navigation.prevented, true);
      contents.windowOpen({ url: foreignURLs[1] });
      contents.emit(
        "will-frame-navigate",
        event({ url: foreignURLs[2], isMainFrame: true }),
      );
    }
    assert.deepEqual(external, Array(4).fill(foreignURLs[0]));
  });

  test("browser gestures expire after 1.5 seconds and belong to one view", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 10000 });
    const first = makeWorld(t);
    const second = makeWorld(t, { session: first.session });
    first.contents.emit("input-event", event(), { type: "mouseDown" });
    second.contents.windowOpen({ url: foreignURLs[0] });
    assert.deepEqual(second.external, []);
    t.mock.timers.tick(1500);
    first.contents.windowOpen({ url: foreignURLs[0] });
    assert.deepEqual(first.external, [foreignURLs[0]]);
    first.contents.emit("input-event", event(), { type: "mouseDown" });
    t.mock.timers.tick(1501);
    first.contents.windowOpen({ url: foreignURLs[1] });
    assert.deepEqual(first.external, [foreignURLs[0]]);
  });

  test("redirects, subframes, request filters and history never open the browser even after input", async (t) => {
    const { live, contents, external } = makeWorld(t);
    await live.load();
    for (const name of ["will-redirect", "will-frame-navigate"]) {
      contents.emit("input-event", event(), { type: "mouseDown" });
      const navigation = event({
        url: foreignURLs[0],
        isMainFrame: name === "will-redirect",
      });
      contents.emit(name, navigation);
      assert.equal(navigation.prevented, true);
    }
    contents.emit("input-event", event(), { type: "mouseDown" });
    await assert.rejects(contents.loadURL(foreignURLs[0]));
    for (const name of ["did-navigate", "did-navigate-in-page"]) {
      contents.emit("input-event", event(), { type: "mouseDown" });
      contents.url = foreignURLs[0];
      contents.emit(name, event({ url: contents.url, isMainFrame: true }));
      assert.equal(contents.url, PROJECT_URL);
    }
    assert.deepEqual(external, []);
    const click = event({ url: foreignURLs[0], isMainFrame: true });
    contents.emit("will-frame-navigate", click);
    assert.equal(click.prevented, true);
    assert.deepEqual(external, [foreignURLs[0]]);
  });

  test("WebRTC policy remains optional on contents without that API", (t) => {
    const session = new FakeSession();
    const view = new FakeView(session);
    view.webContents.setWebRTCIPHandlingPolicy = undefined;
    const { live } = makeWorld(t, { session, view });
    assert.equal(live.view, view);
    const popup = new FakeWindow(session);
    popup.webContents.setWebRTCIPHandlingPolicy = undefined;
    view.webContents.emit("did-create-window", popup, {
      url: `${ORIGIN}/output.pdf`,
    });
    assert.equal(
      popup.webContents.windowOpen({ url: "file:///app" }).action,
      "deny",
    );
  });

  test("embedded webviews are denied", (t) => {
    const { contents } = makeWorld(t);
    const attachment = event();
    contents.emit("will-attach-webview", attachment, {
      preload: "/app/preload.js",
    });
    assert.equal(attachment.prevented, true);
  });
});

describe("LiveView lifecycle and downloads", () => {
  test("show, bounds, focus and hide manage visibility and keyboard access without closing the page", async (t) => {
    const { live, view, window, contents } = makeWorld(t);
    await live.load();
    assert.equal(view.visible, false);
    live.focus();
    assert.equal(contents.focused, false);
    const bounds = { x: 0, y: 40, width: 900, height: 600 };
    live.show(bounds);
    assert.equal(view.visible, true);
    assert.equal(window.children.has(view), true);
    assert.deepEqual(view.bounds, bounds);
    live.show();
    assert.equal(window.children.size, 1);
    live.focus();
    assert.equal(contents.focused, true);
    live.hide();
    assert.equal(view.visible, false);
    assert.equal(window.children.has(view), false);
    assert.equal(contents.focused, false);
    assert.equal(window.webContents.focused, true);
    assert.equal(contents.isDestroyed(), false);
    live.focus();
    assert.equal(contents.focused, false);
    assert.equal((await live.readState()).samePage, true);
    live.setBounds({ ...bounds, width: 500 });
    live.show();
    assert.equal(view.bounds.width, 500);
  });

  test("renderer loss emits crashed and rejects a pending load", async (t) => {
    const { live, contents } = makeWorld(t);
    let crashed = 0;
    live.on("crashed", () => crashed++);
    contents.loadHook = () => new Promise(() => {});
    const loading = live.load();
    contents.emit("render-process-gone", event(), { reason: "crashed" });
    await assert.rejects(loading, assertCode("server-unreachable"));
    assert.equal(crashed, 1);
  });

  test("destroy is idempotent, releases listeners, closes contents and aborts loading", async (t) => {
    const { live, contents, session, window } = makeWorld(t);
    live.show();
    contents.loadHook = () => new Promise(() => {});
    const loading = live.load();
    live.destroy();
    await assert.rejects(loading, assertCode("server-unreachable"));
    live.destroy();
    live.show();
    live.hide();
    live.focus();
    live.setBounds({ x: 0, y: 0, width: 1, height: 1 });
    assert.equal(contents.isDestroyed(), true);
    assert.equal(window.children.size, 0);
    assert.deepEqual(contents.eventNames(), []);
    assert.equal(session.listenerCount("will-download"), 0);
    assert.deepEqual(contents.windowOpen({ url: `${ORIGIN}/file` }), {
      action: "deny",
    });
    assert.equal(session.request(foreignURLs[0]), true);
    await assert.rejects(live.load(), assertCode("server-unreachable"));
  });

  test("unexpected content destruction also aborts loading", async (t) => {
    const { live, contents } = makeWorld(t);
    contents.loadHook = () => new Promise(() => {});
    const loading = live.load();
    contents.close();
    await assert.rejects(loading, assertCode("server-unreachable"));
    assert.equal(await live.readState(), null);
    await assert.rejects(live.load(), assertCode("server-unreachable"));
    live.hide();
    live.show();
    live.focus();
    live.destroy();
  });

  test("contents destroyed during a pending read cannot return stale state", async (t) => {
    const { live, contents } = makeWorld(t);
    let answer;
    contents.scriptHook = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const reading = live.readState();
    contents.close();
    answer({ text: "stale document", samePage: true });
    assert.equal(await reading, null);
  });

  test("multiple views share one request lock and keep independent navigation and download ownership", async (t) => {
    const first = makeWorld(t);
    const second = makeWorld(t, {
      session: first.session,
      projectId: "project-b",
    });
    assert.equal(first.session.registrations, 1);
    await first.live.load();
    await second.live.load();
    const item = {
      getFilename: () => "output.pdf",
      setSaveDialogOptions: (options) => {
        item.options = options;
      },
    };
    first.session.emit("will-download", event(), item, second.contents);
    assert.deepEqual(first.filenames, []);
    assert.deepEqual(second.filenames, ["output.pdf"]);
    first.live.destroy();
    await second.contents.loadURL(`${ORIGIN}/project/project-b`);
    await assert.rejects(
      second.contents.loadURL(`${ORIGIN}/project/project-a`),
    );
    assert.equal(first.session.request(foreignURLs[0]), true);
    assert.equal(first.session.registrations, 1);
  });

  test("downloads from the view and popups use the supplied default save path", (t) => {
    const { contents, session, filenames } = makeWorld(t);
    const child = new FakeWindow(session);
    contents.emit("did-create-window", child, { url: `${ORIGIN}/output.pdf` });
    for (const source of [contents, child.webContents]) {
      const item = {
        getFilename: () => "paper.pdf",
        setSaveDialogOptions: (options) => {
          item.options = options;
        },
      };
      session.emit("will-download", event(), item, source);
      assert.deepEqual(item.options, { defaultPath: "/downloads/paper.pdf" });
    }
    assert.deepEqual(filenames, ["paper.pdf", "paper.pdf"]);
    const unrelated = {
      getFilename: () => {
        throw new Error("not ours");
      },
    };
    session.emit(
      "will-download",
      event(),
      unrelated,
      new FakeContents(session),
    );
    session.emit("will-download", event(), unrelated, undefined);
  });

  test("a failed save-path lookup cancels the download without exposing its error", (t) => {
    const { contents, session } = makeWorld(t, {
      saveDialogPath: () => {
        throw new Error("private path");
      },
    });
    const download = event();
    session.emit(
      "will-download",
      download,
      {
        getFilename: () => "paper.pdf",
        setSaveDialogOptions: () => assert.fail("must be cancelled"),
      },
      contents,
    );
    assert.equal(download.prevented, true);
  });
});

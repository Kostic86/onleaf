"use strict";
// ServerAccount against a small stand-in for the Overleaf pages it uses,
// with the rules of the real server: a login that sets a cookie, csrf and
// form tokens that die on the next page load, a key page that refuses a
// foreign Origin header.  The session is global fetch plus a cookie jar,
// the sign-in window is played by the test.
//   node --test desktop/test/serverAccount.test.js
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const { ServerAccount } = require("../main/live/ServerAccount");

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const tick = () => new Promise((done) => setImmediate(done));

/** The Electron session of the tests: global fetch plus a cookie jar. */
class FakeSession {
  constructor() {
    this.cookies = new Map();
    this.clears = 0;
  }

  async fetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (this.cookies.size) {
      headers.cookie = [...this.cookies]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");
    }
    const response = await fetch(url, { ...options, headers });
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }

  async clearStorageData() {
    this.cookies.clear();
    this.clears++;
  }
}

/** A stand-in for the BrowserWindow; the test plays the browser. */
class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.webContents = new EventEmitter();
    this.loaded = [];
    this.loadImpl = null;
    this.open = true;
  }

  async loadURL(url) {
    this.loaded.push(url);
    if (this.loadImpl) return this.loadImpl(url);
  }

  navigate(url) {
    this.webContents.emit("did-navigate", url);
  }

  close() {
    this._closed();
  }

  destroy() {
    this._closed();
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit("closed");
  }
}

function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/'/g, "&#39;");
}

function redirect(res, to) {
  res.statusCode = 302;
  res.setHeader("Location", to);
  res.end();
}

function send(res, status, type, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.end(body);
}

/** The pages ServerAccount talks to. Sentinel strings (SENTINEL...) sit in
 *  cookies, tokens and pages: none of them may ever reach an error text. */
class FakePages {
  constructor() {
    this.origin = null;
    this.server = null;
    this.projects = [];
    this.projectsAnswer = null; // answered in place instead of the JSON
    this.projectsRedirect = null; // /user/projects redirects to this path
    this.projectsDelayMs = 0;
    this.cookie = null; // the one value that counts as signed in
    this.csrf = null; // token of the last GET /project
    this.formToken = null; // raw token of the last GET /mcp/keys
    this.keys = [];
    this.noFormToken = false;
    this.refuseKeyPost = false;
    this.refuseLogout = false;
    this.loggedOut = false;
    this.calls = [];
    this.received = 0; // /user/projects requests seen ...
    this.answered = 0; // ... and answered
    this.count = 0;
  }

  pendingProjects() {
    return this.received - this.answered;
  }

  async start() {
    this.server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const params = Object.fromEntries(
        new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
      );
      const url = new URL(req.url, "http://127.0.0.1");
      this.calls.push({
        method: req.method,
        path: url.pathname,
        origin: req.headers.origin,
        params,
      });
      const cookies = Object.fromEntries(
        (req.headers.cookie || "")
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const at = part.indexOf("=");
            return [part.slice(0, at), part.slice(at + 1)];
          }),
      );
      const signedIn = cookies.sid !== undefined && cookies.sid === this.cookie;
      if (url.pathname === "/user/projects") {
        this.received++;
        if (this.projectsDelayMs) await wait(this.projectsDelayMs);
        this.answered++;
        if (!signedIn) return redirect(res, "/login");
        if (this.projectsAnswer !== null) {
          return send(res, 200, "text/html", this.projectsAnswer);
        }
        return send(
          res,
          200,
          "application/json",
          JSON.stringify({ projects: this.projects }),
        );
      }
      if (url.pathname === "/login" && req.method === "POST") {
        if (params.password !== "right") {
          return send(res, 403, "text/html", "<html>wrong PAGESENTINEL</html>");
        }
        this.cookie = `SENTINELCOOKIE-${++this.count}`;
        // No redirect: a fetch that follows it itself would hide the cookie.
        res.setHeader("Set-Cookie", `sid=${this.cookie}; Path=/`);
        return send(res, 200, "text/html", "<html>signed in</html>");
      }
      if (url.pathname === "/login") {
        return send(res, 200, "text/html", "<html>login PAGESENTINEL</html>");
      }
      if (url.pathname === "/project" && req.method === "GET") {
        if (!signedIn) return redirect(res, "/login");
        this.csrf = `tok-${++this.count}`;
        return send(
          res,
          200,
          "text/html",
          `<html><head><meta name="ol-csrfToken" content="${this.csrf}">` +
            "</head><body>project PAGESENTINEL</body></html>",
        );
      }
      if (url.pathname === "/logout") {
        if (!signedIn || this.refuseLogout || params._csrf !== this.csrf) {
          return send(
            res,
            403,
            "text/html",
            "<html>refused PAGESENTINEL</html>",
          );
        }
        this.cookie = null;
        this.loggedOut = true;
        res.setHeader("Set-Cookie", "sid=; Path=/");
        return send(res, 200, "text/html", "<html>bye</html>");
      }
      if (url.pathname === "/mcp/keys") {
        // As the real page: a form is refused without its own Origin.
        if (
          req.method === "POST" &&
          req.headers.origin !== `http://${req.headers.host}`
        ) {
          return send(
            res,
            403,
            "text/html",
            "<html>origin PAGESENTINEL</html>",
          );
        }
        if (req.method === "GET") {
          if (!signedIn) return redirect(res, "/login");
          if (this.noFormToken) {
            return send(
              res,
              200,
              "text/html",
              "<html>keys PAGESENTINEL</html>",
            );
          }
          this.formToken = `ft&'SENTINELTOKEN-${++this.count}`;
          return send(
            res,
            200,
            "text/html",
            `<html><input type="hidden" name="form_token" value="${escapeHtml(this.formToken)}"></html>`,
          );
        }
        if (
          params.form_token !== this.formToken ||
          params.name !== "Desktop app"
        ) {
          return send(
            res,
            403,
            "text/html",
            `<html>refused ${this.formToken} PAGESENTINEL</html>`,
          );
        }
        if (this.refuseKeyPost) {
          return send(
            res,
            403,
            "text/html",
            "<html>no key PAGESENTINEL</html>",
          );
        }
        const key = `olmcp_${randomBytes(32).toString("hex")}`;
        this.keys.push(key);
        return send(res, 200, "text/html", `<html><code>${key}</code></html>`);
      }
      send(res, 404, "text/html", "<html>not there</html>");
    });
    await new Promise((done) => this.server.listen(0, "127.0.0.1", done));
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() {
    if (!this.server) return;
    this.server.closeAllConnections();
    this.server.close();
    this.server = null;
  }
}

describe("ServerAccount", () => {
  let server, session, account, win;
  const opened = [];

  beforeEach(async () => {
    server = new FakePages();
    await server.start();
    session = new FakeSession();
    opened.length = 0;
    win = null;
    account = new ServerAccount({
      origin: server.origin,
      session,
      openWindow: (options) => {
        opened.push(options);
        win = new FakeWindow();
        return win;
      },
    });
  });

  afterEach(() => {
    server.stop();
  });

  /** The user fills the login form: the session gets its cookie. */
  async function login() {
    const response = await session.fetch(server.origin + "/login", {
      method: "POST",
      body: new URLSearchParams({ email: "a@b.c", password: "right" }),
    });
    assert.equal(response.status, 200);
  }

  // Keys, cookies and page contents must never reach an error text.
  function noSecrets(error) {
    const text = `${error.message}\n${error.stack || ""}`;
    assert.doesNotMatch(text, /olmcp_[0-9a-f]/, "a key leaked");
    assert.doesNotMatch(text, /SENTINEL/, "page or token leaked");
    assert.doesNotMatch(text, /sid=/, "a cookie leaked");
  }

  async function rejectsCoded(promise, code) {
    try {
      await promise;
    } catch (error) {
      assert.equal(error.code, code);
      noSecrets(error);
      return error;
    }
    assert.fail(`expected a rejection with code ${code}`);
  }

  test("is signed in when the projects page answers in place", async () => {
    server.projects = [{ _id: "p1", name: "One" }];
    await login();
    assert.equal(await account.isSignedIn(), true);
  });

  test("is not signed in when the page was redirected to the login", async () => {
    assert.equal(await account.isSignedIn(), false);
    assert.ok(server.calls.some((call) => call.path === "/user/projects"));
  });

  test("is not signed in when the answer is no projects JSON", async () => {
    server.projectsAnswer = "<html>strange PAGESENTINEL</html>";
    await login();
    assert.equal(await account.isSignedIn(), false);
  });

  test("a network failure throws server-unreachable, never false", async () => {
    server.stop();
    await rejectsCoded(account.isSignedIn(), "server-unreachable");
  });

  test("opens a window for the parent at /login; a user close cancels", async () => {
    const parent = { tag: "the parent" };
    const done = account.signIn(parent);
    await tick();
    assert.deepEqual(opened, [{ parent }]);
    assert.deepEqual(win.loaded, [server.origin + "/login"]);
    win.close();
    await rejectsCoded(done, "sign-in-cancelled");
  });

  test("resolves after a signed-in navigation and closes the window", async () => {
    const done = account.signIn(null);
    await tick();
    await login();
    win.navigate(server.origin + "/project");
    await done;
    assert.equal(win.open, false);
  });

  test("resolves without a navigation when already signed in", async () => {
    await login();
    const done = account.signIn(null);
    await done;
    assert.equal(win.open, false);
  });

  test("single sign-on may pass through other origins", async () => {
    const done = account.signIn(null);
    let settled = false;
    done.then(
      () => (settled = true),
      () => (settled = true),
    );
    await tick();
    win.navigate("https://sso.example.test/idp?back=" + server.origin);
    await wait(30);
    // It asked our server while the window sat on another origin, and
    // kept waiting instead of giving up.
    for (
      let n = 0;
      n < 200 && !server.calls.some((call) => call.path === "/user/projects");
      n++
    )
      await wait(5);
    assert.ok(server.calls.some((call) => call.path === "/user/projects"));
    assert.equal(settled, false);
    await login(); // the round trip set the session cookie
    win.navigate(server.origin + "/project");
    await done;
    assert.equal(win.open, false);
  });

  test("a dead server during sign-in reports server-unreachable", async () => {
    server.stop();
    const done = account.signIn(null);
    win.loadImpl = () => Promise.reject(new Error("ERR_CONNECTION_REFUSED"));
    await rejectsCoded(done, "server-unreachable");
  });

  test("the window closed during the first load: sign-in-cancelled", async () => {
    const done = account.signIn(null);
    win.loadImpl = () => new Promise(() => {});
    await tick();
    assert.deepEqual(win.loaded, [server.origin + "/login"]);
    win.close();
    await rejectsCoded(done, "sign-in-cancelled");
  });

  test("a slow isSignedIn loses against the window being closed", async () => {
    await login();
    server.projectsDelayMs = 1000;
    const done = account.signIn(null);
    for (let i = 0; i < 100 && !server.pendingProjects(); i++) await wait(5);
    // One probe is under way and would answer true; the user closes now.
    assert.equal(server.pendingProjects(), 1);
    win.close();
    await rejectsCoded(done, "sign-in-cancelled");
    assert.equal(server.pendingProjects(), 1); // cancelled without the answer
    await wait(1050); // let the delayed answer land before the server stops
  });

  test("lists active projects newest first, without a date at the end", async () => {
    server.projects = [
      { _id: "p1", name: "Old", lastUpdated: "2026-01-02T00:00:00.000Z" },
      {
        _id: "p2",
        name: "Archived",
        lastUpdated: "2026-06-01T00:00:00.000Z",
        archived: true,
      },
      { _id: "p3", name: "New", lastUpdated: "2026-12-31T10:00:00.000Z" },
      { _id: "p4", name: "Trashed", trashed: true },
      { _id: "p5", name: "No date", accessLevel: "owner" },
      { _id: "p6", name: "Mid", lastUpdated: "2026-06-15T00:00:00.000Z" },
    ];
    await login();
    assert.deepEqual(await account.listProjects(), [
      { id: "p3", name: "New", lastUpdated: "2026-12-31T10:00:00.000Z" },
      { id: "p6", name: "Mid", lastUpdated: "2026-06-15T00:00:00.000Z" },
      { id: "p1", name: "Old", lastUpdated: "2026-01-02T00:00:00.000Z" },
      { id: "p5", name: "No date", lastUpdated: undefined },
    ]);
  });

  test("listProjects without a sign-in: signed-out", async () => {
    await rejectsCoded(account.listProjects(), "signed-out");
  });

  test("listProjects with the server gone: server-unreachable", async () => {
    await login();
    server.stop();
    await rejectsCoded(account.listProjects(), "server-unreachable");
  });

  test("creates a key: fresh token unescaped, with the own origin", async () => {
    await login();
    const key = await account.createSyncKey();
    assert.match(key, /^olmcp_[0-9a-f]{64}$/);
    assert.equal(key, server.keys[0]);
    // The raw token carries & and ': only an unescaped POST passes.
    assert.match(server.formToken, /&'/);
    const posts = server.calls.filter(
      (call) => call.path === "/mcp/keys" && call.method === "POST",
    );
    assert.equal(posts.length, 1);
    assert.equal(posts[0].origin, account.origin);
    assert.equal(posts[0].params.form_token, server.formToken);
    assert.equal(posts[0].params.name, "Desktop app");
    const gets = server.calls.findIndex(
      (call) => call.path === "/mcp/keys" && call.method === "GET",
    );
    assert.ok(gets >= 0 && gets < server.calls.indexOf(posts[0]));
  });

  test("createSyncKey without a sign-in: key-failed", async () => {
    await rejectsCoded(account.createSyncKey(), "key-failed");
  });

  test("createSyncKey when the page has no form token: key-failed", async () => {
    await login();
    server.noFormToken = true;
    await rejectsCoded(account.createSyncKey(), "key-failed");
  });

  test("createSyncKey when the POST is refused: key-failed, no leak", async () => {
    await login();
    server.refuseKeyPost = true;
    await rejectsCoded(account.createSyncKey(), "key-failed");
  });

  test("createSyncKey with the server gone: server-unreachable", async () => {
    await login();
    server.stop();
    await rejectsCoded(account.createSyncKey(), "server-unreachable");
  });

  test("signs out: fresh csrf page, POST, storage cleared", async () => {
    await login();
    // This token dies with the next page load; the sign-out must not use it.
    await session.fetch(server.origin + "/project");
    await account.signOut();
    assert.equal(server.loggedOut, true); // only the fresh token passes
    assert.equal(session.clears, 1);
    const post = server.calls.find((call) => call.path === "/logout");
    assert.ok(post);
    assert.equal(post.params._csrf, server.csrf); // its own GET's token
    assert.equal(await account.isSignedIn(), false); // the server session is gone
  });

  test("signOut without a sign-in: clears anyway, no logout POST", async () => {
    await account.signOut();
    assert.equal(session.clears, 1);
    assert.equal(
      server.calls.some((call) => call.path === "/logout"),
      false,
    );
  });

  test("signOut with the server gone: clears anyway", async () => {
    await login();
    server.stop();
    await account.signOut();
    assert.equal(session.clears, 1);
  });

  test("signOut when the POST is refused: clears anyway", async () => {
    await login();
    server.refuseLogout = true;
    await account.signOut();
    assert.equal(session.clears, 1);
  });

  test("the contract: no electron import, no logging", async () => {
    const source = readFileSync(
      join(__dirname, "../main/live/ServerAccount.js"),
      "utf8",
    );
    assert.doesNotMatch(source, /require\(\s*["']electron["']\s*\)/);
    assert.doesNotMatch(source, /console\./);
  });
});

describe("requests as a real server wants them", () => {
  const answer = (text) => ({
    ok: true,
    url: "",
    text: async () => text,
    json: async () => JSON.parse(text),
  });
  const KEY = `olmcp_${"ab12cd".padEnd(64, "0")}`;
  const row = (hint, id) =>
    `<tr><td><code>olmcp_${hint}…</code></td><td><form method="post"><input type="hidden" name="form_token" value="t&amp;1"><input type="hidden" name="id" value="${id}"></form></td></tr>`;

  function makeAccount(page) {
    const posts = [];
    const session = {
      fetch: async (url, options) => {
        if (options?.method === "POST") {
          posts.push({
            url,
            origin: options.headers?.Origin,
            body: String(options.body),
          });
        }
        return answer(page);
      },
      clearStorageData: async () => {},
    };
    const account = new ServerAccount({
      origin: "https://tex.example.org",
      session,
      openWindow: null,
    });
    return { account, posts };
  }

  test("forms name their origin, or overleaf-mcp refuses them", async () => {
    const { account, posts } = makeAccount(
      `<meta name="ol-csrfToken" content="c"><input name="form_token" value="t"> ${KEY}`,
    );
    assert.equal(await account.createSyncKey(), KEY);
    await account.signOut();
    assert.deepEqual(
      posts.map((p) => p.origin),
      ["https://tex.example.org", "https://tex.example.org"],
    );
  });

  test("revokes its own key and no other", async () => {
    const { account, posts } = makeAccount(
      row("ffffff", "other") + row("ab12cd", "mine") + row("eeeeee", "third"),
    );
    await account.revokeSyncKey(KEY);
    assert.deepEqual(posts, [
      {
        url: "https://tex.example.org/mcp/keys/revoke",
        origin: "https://tex.example.org",
        body: "form_token=t%261&id=mine",
      },
    ]);
    await account.revokeSyncKey(`olmcp_${"9".repeat(64)}`);
    await account.revokeSyncKey(null);
    assert.equal(posts.length, 1);
  });
});

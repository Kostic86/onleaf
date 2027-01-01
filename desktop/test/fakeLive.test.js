"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const net = require("node:net");
const { once } = require("node:events");
const { FakeOverleaf, PROJECT_ID, KEY } = require("./fakeOverleaf");

const PROJECT = `/project/${PROJECT_ID}`;
const MAIN = "Alpha one; middle two; Omega three.\n";

// The same page and request handlers run here without a browser or wall-clock waits.
function route(server, path, init = {}) {
  let status, body;
  const headers = {};
  const res = {
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code, values) {
      status = code;
      for (const [name, value] of Object.entries(values))
        this.setHeader(name, value);
    },
    end(value = "") {
      body = value;
    },
  };
  server.sessions.add("unit-session");
  server.page(
    {
      method: init.method || "GET",
      headers: { cookie: "fake_session=unit-session" },
    },
    res,
    new URL(path, "http://127.0.0.1"),
    Buffer.from(init.body || ""),
  );
  return {
    status,
    headers,
    body,
    ok: status === 200,
    json: async () => JSON.parse(body),
  };
}

function pageScript(server) {
  const page = route(server, PROJECT);
  assert.equal(page.status, 200);
  return /<script>([^]*?)<\/script>/.exec(page.body)[1];
}

function fakeClock() {
  let time = 0;
  let nextId = 0;
  const timers = new Map();
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    now: () => time,
    setTimeout(callback, ms) {
      const id = ++nextId;
      timers.set(id, { at: time + ms, callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = time + ms;
      await settle();
      for (;;) {
        const next = [...timers]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        time = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
        await settle();
      }
      time = target;
      await settle();
    },
  };
}

let peerId = 0;
function makePeer(t, server, clock, options = {}) {
  const context = vm.createContext({ AbortController, URL });
  vm.runInContext(pageScript(server), context);
  const id = ++peerId;
  let editId = 0;
  const transport = async (url, init) => {
    if (server.cutOff) throw new Error("Connection cut");
    return route(server, url, init);
  };
  const editor = context.createLiveEditor(server.liveSnapshot(), {
    ...clock,
    uuid: () => `${id}-${++editId}`,
    fetch: transport,
    ...options,
  });
  t.after(() => editor.stop());
  editor.start();
  return editor;
}

const text = (peer) => peer.store.get("editor.view").state.doc.toString();

function liveServer(content = MAIN) {
  const server = new FakeOverleaf({ "main.tex": content });
  server.live = true;
  return server;
}

function unescapeHTML(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

async function login(server) {
  const response = await fetch(`${server.url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ email: "any@example.test", password: "test" }),
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/project");
  return response.headers.get("set-cookie").split(";")[0];
}

test("live is opt-in; health and the existing MCP tools still work", async (t) => {
  const server = await new FakeOverleaf({ "main.tex": MAIN }).start();
  t.after(() => server.stop());
  assert.equal(server.live, false);
  for (const path of [
    "/login",
    "/logout",
    "/status",
    "/user/projects",
    "/project",
    PROJECT,
    "/mcp/keys",
  ]) {
    assert.equal((await fetch(server.url + path)).status, 404, path);
  }
  assert.deepEqual(await (await fetch(`${server.url}/mcp/health`)).json(), {
    ok: true,
  });
  const response = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      id: 1,
      params: { name: "list_projects", arguments: {} },
    }),
  });
  const answer = await response.json();
  assert.equal(JSON.parse(answer.result.content[0].text)[0].id, PROJECT_ID);
});

test("HTTP sign-in, project list, single-display key form, and sign-out", async (t) => {
  const server = liveServer();
  await server.start();
  t.after(() => server.stop());
  const get = (path, cookie) =>
    fetch(server.url + path, {
      redirect: "manual",
      headers: cookie ? { Cookie: cookie } : {},
    });
  const page = await (await get("/login")).text();
  assert.match(page, /<meta name="ol-csrfToken" content="[^"]+">/);
  assert.match(page, /<form method="post" action="\/login">/);
  assert.match(page, /type="email" name="email"/);
  assert.match(page, /type="password" name="password"/);
  assert.equal(await (await get("/status")).text(), "web is alive");
  for (const path of ["/user/projects", "/project", PROJECT, "/mcp/keys"]) {
    const response = await get(path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/login");
  }
  assert.equal(
    (
      await fetch(`${server.url}/login`, {
        method: "POST",
        body: new URLSearchParams({ email: "a@b.test", password: "wrong" }),
      })
    ).status,
    401,
  );
  const cookie = await login(server);
  const projects = await (await get("/user/projects", cookie)).json();
  assert.deepEqual(projects.projects, [
    {
      _id: PROJECT_ID,
      name: "Test: Paper/1",
      lastUpdated: "2026-12-31T10:00:00.000Z",
      archived: false,
      trashed: false,
    },
  ]);
  const projectPage = await (await get("/project", cookie)).text();
  const csrf = unescapeHTML(
    /name="ol-csrfToken" content="([^"]+)"/.exec(projectPage)[1],
  );
  const keyForm = await (await get("/mcp/keys", cookie)).text();
  assert.ok(!keyForm.includes(KEY));
  const formToken = unescapeHTML(
    /name="form_token" value="([^"]+)"/.exec(keyForm)[1],
  );
  const post = (path, fields) =>
    fetch(server.url + path, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: cookie },
      body: new URLSearchParams(fields),
    });
  assert.equal((await post("/mcp/keys", { form_token: "wrong" })).status, 403);
  const keyPage = await (
    await post("/mcp/keys", { form_token: formToken, name: "Desktop app" })
  ).text();
  assert.equal(keyPage.split(KEY).length - 1, 1);
  assert.ok(!(await (await get("/mcp/keys", cookie)).text()).includes(KEY));
  assert.equal((await get("/project/unknown", cookie)).status, 404);
  assert.equal((await post("/logout", { _csrf: "wrong" })).status, 403);
  const logout = await post("/logout", { _csrf: csrf });
  assert.equal(logout.status, 302);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(
    (await get("/user/projects", cookie)).headers.get("location"),
    "/login",
  );
});

test("HTTP page edits use the tools' file, version and history, once per edit ID", async (t) => {
  const server = liveServer();
  await server.start();
  t.after(() => server.stop());
  const cookie = await login(server);
  const headers = { Cookie: cookie };
  assert.match(
    await (await fetch(server.url + PROJECT, { headers })).text(),
    /<textarea id="editor"/,
  );
  const snapshot = server.liveSnapshot();
  const version = server.version;
  const change = {
    version: snapshot.version,
    id: "http-1",
    op: [{ p: 0, i: "Live " }],
  };
  for (let i = 0; i < 2; i++) {
    const result = await fetch(server.url + snapshot.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(change),
    });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).changes.length, 1);
  }
  assert.equal(server.text("main.tex"), "Live " + MAIN);
  assert.equal(server.version, version + 1);
  assert.match(server.history[0], /edited main\.tex/);
  assert.ok(
    server.tool("read_file", { path: "main.tex" }).includes("Live " + MAIN),
  );
  assert.match(
    server.tool("list_history", { limit: 1 }),
    new RegExp(`current version v${version + 1}`),
  );
  server.tool("edit_file", {
    path: "main.tex",
    edits: [{ old_text: "Omega", new_text: "Clara" }],
  });
  const response = await fetch(
    `${server.url}${snapshot.endpoint}&since=${snapshot.version}`,
    { headers },
  );
  assert.equal((await response.json()).changes.length, 2);
});

test("cut destroys open and new connections; restore keeps the port and session", async (t) => {
  const server = liveServer();
  await server.start();
  t.after(() => server.stop());
  const cookie = await login(server);
  const url = server.url;
  const socket = net.createConnection(
    server.server.address().port,
    "127.0.0.1",
  );
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const requested = once(server.server, "request");
  socket.write(
    "POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{",
  );
  await requested;
  const closed = once(socket, "close");
  server.cut();
  await closed;
  for (const path of ["/status", "/mcp/health", "/mcp"]) {
    await assert.rejects(
      fetch(url + path, { signal: AbortSignal.timeout(1000) }),
    );
  }
  server.restore();
  assert.equal(server.url, url);
  assert.equal(await (await fetch(url + "/status")).text(), "web is alive");
  assert.equal(
    (await fetch(url + "/user/projects", { headers: { Cookie: cookie } }))
      .status,
    200,
  );
});

test("page exposes editor state and debounces typing for 300 ms", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  const peer = makePeer(t, server, clock);
  const initialVersion = server.version;
  assert.equal(peer.store.get("editor.open_doc_name"), "main.tex");
  assert.match(peer.store.get("editor.open_doc_id"), /^[0-9a-f]{24}$/);
  assert.equal(peer.view.state.readOnly, false);
  peer.input("A" + MAIN, 1);
  assert.equal(peer.view.state.selection.main.head, 1);
  await clock.advance(200);
  peer.input("AB" + MAIN, 2);
  await clock.advance(299);
  assert.equal(server.text("main.tex"), MAIN);
  await clock.advance(1);
  assert.equal(server.text("main.tex"), "AB" + MAIN);
  assert.equal(text(peer), "AB" + MAIN);
  assert.equal(server.version, initialVersion + 1);
});

test("two live pages merge typing at different places on one line", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  const a = makePeer(t, server, clock);
  const b = makePeer(t, server, clock);
  a.input(MAIN.replace("one", "one (A)"));
  b.input(MAIN.replace("three", "three (B)"));
  await clock.advance(300);
  const expected = MAIN.replace("one", "one (A)").replace("three", "three (B)");
  assert.equal(server.text("main.tex"), expected);
  await clock.advance(100);
  assert.equal(text(a), expected);
  assert.equal(text(b), expected);
});

test("tool edits reach the page within 300 ms without swallowing pending edits", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  const peer = makePeer(t, server, clock);
  await clock.advance(0);
  peer.input(MAIN.replace("two", "two LOCAL"));
  server.tool("write_file", {
    path: "main.tex",
    content: MAIN.replace("Alpha", "ALPHA").replace("Omega", "OMEGA"),
  });
  await clock.advance(100);
  const expected = MAIN.replace("Alpha", "ALPHA")
    .replace("two", "two LOCAL")
    .replace("Omega", "OMEGA");
  assert.equal(text(peer), expected);
  await clock.advance(200);
  assert.equal(server.text("main.tex"), expected);
});

test("typing while a POST is in flight survives out-of-order polling replies", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  let deliver;
  const peer = makePeer(t, server, clock, {
    fetch: async (url, init) => {
      const response = route(server, url, init);
      if (init.method === "POST" && !deliver)
        return new Promise((resolve) => {
          deliver = () => resolve(response);
        });
      return response;
    },
  });
  peer.input("A " + MAIN);
  await clock.advance(300);
  peer.input("A " + MAIN.replace("two", "two ongoing"));
  server.set("main.tex", server.text("main.tex").replace("Omega", "Clara"));
  await clock.advance(100);
  deliver();
  await clock.advance(400);
  const expected =
    "A " + MAIN.replace("two", "two ongoing").replace("Omega", "Clara");
  assert.equal(server.text("main.tex"), expected);
  assert.equal(text(peer), expected);
});

test("a cut buffers typing, locks after 30 s, then sends it exactly once", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  const peer = makePeer(t, server, clock);
  await clock.advance(0);
  const version = server.version;
  server.cut();
  peer.input(MAIN.replace("one", "one offline"));
  await clock.advance(29999);
  assert.equal(peer.view.state.readOnly, false);
  assert.equal(server.text("main.tex"), MAIN);
  await clock.advance(1);
  assert.equal(peer.view.state.readOnly, true);
  peer.input("Must not replace the buffer");
  server.set("main.tex", MAIN.replace("three", "three remote"));
  server.restore();
  await clock.advance(300);
  const expected = MAIN.replace("one", "one offline").replace(
    "three",
    "three remote",
  );
  assert.equal(text(peer), expected);
  assert.equal(server.text("main.tex"), expected);
  assert.equal(peer.view.state.readOnly, false);
  assert.equal(server.version, version + 2);
  await clock.advance(500);
  assert.equal(server.version, version + 2);
});

test("a lost POST acknowledgement is retried with the same ID and applied once", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  let lost = false;
  const posts = [];
  const peer = makePeer(t, server, clock, {
    fetch: async (url, init) => {
      if (server.cutOff) throw new Error("Connection cut");
      if (init.method === "POST") posts.push(JSON.parse(init.body));
      const response = route(server, url, init);
      if (init.method === "POST" && !lost) {
        lost = true;
        server.cut();
        throw new Error("Reply lost");
      }
      return response;
    },
  });
  const version = server.version;
  peer.input("Only once " + MAIN);
  await clock.advance(300);
  assert.equal(server.version, version + 1);
  peer.input("Only once " + MAIN.replace("two", "two more"));
  await clock.advance(300);
  server.restore();
  await clock.advance(300);
  assert.equal(server.version, version + 2);
  assert.equal(
    server.text("main.tex"),
    "Only once " + MAIN.replace("two", "two more"),
  );
  assert.equal(text(peer), server.text("main.tex"));
  assert.ok(posts.length >= 3);
  assert.deepEqual(posts[0], posts[1]);
});

test("a reload discards unsent text, including text from a long outage", async (t) => {
  const server = liveServer();
  const clock = fakeClock();
  const old = makePeer(t, server, clock);
  await clock.advance(0);
  server.cut();
  old.input("Unsent " + MAIN);
  await clock.advance(31000);
  old.stop();
  server.restore();
  const reloaded = makePeer(t, server, clock);
  await clock.advance(500);
  assert.equal(text(reloaded), MAIN);
  assert.equal(server.text("main.tex"), MAIN);
});

test("read-only permissions propagate and empty or Unicode documents remain editable", async (t) => {
  const server = liveServer("");
  const clock = fakeClock();
  const peer = makePeer(t, server, clock);
  peer.input("Grüße 🐈\n");
  await clock.advance(300);
  assert.equal(server.text("main.tex"), "Grüße 🐈\n");
  peer.input("");
  await clock.advance(300);
  assert.equal(server.text("main.tex"), "");
  server.access = "readOnly";
  await clock.advance(100);
  assert.equal(peer.view.state.readOnly, true);
  peer.input("blocked");
  await clock.advance(300);
  assert.equal(server.text("main.tex"), "");
  const snapshot = server.liveSnapshot();
  assert.throws(() =>
    server.liveUpdate(snapshot.docId, snapshot.version, {
      id: "blocked",
      op: [{ p: 0, i: "no" }],
    }),
  );
  server.access = "owner";
  await clock.advance(100);
  assert.equal(peer.view.state.readOnly, false);
});

test("the actual page bootstrap wires a textarea and safely embeds document text", async (t) => {
  const content = "</script><script>throw 'injected'</script>\n";
  const server = liveServer(content);
  const clock = fakeClock();
  const listeners = {};
  const textarea = {
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: "none",
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    addEventListener(event, callback) {
      listeners[event] = callback;
    },
  };
  const elements = { editor: textarea, "doc-name": {}, status: {} };
  const window = {
    addEventListener(event, callback) {
      listeners[event] = callback;
    },
    dispatchEvent() {},
  };
  const context = vm.createContext({
    window,
    document: { getElementById: (id) => elements[id] },
    fetch: async (url, init) => route(server, url, init),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: { now: clock.now },
    crypto: { randomUUID: () => "dom-1" },
    AbortController,
    CustomEvent,
    URL,
  });
  vm.runInContext(pageScript(server), context);
  t.after(() => listeners.pagehide());
  const store = window.overleaf.unstable.store;
  assert.equal(store.get("editor.view").state.doc.toString(), content);
  assert.equal(textarea.value, content);
  textarea.value += "Typed";
  textarea.selectionEnd = textarea.value.length;
  listeners.input();
  assert.equal(
    store.get("editor.view").state.selection.main.head,
    textarea.value.length,
  );
  await clock.advance(300);
  assert.equal(server.text("main.tex"), content + "Typed");
  server.set("main.tex", "Remote " + server.text("main.tex"));
  await clock.advance(100);
  assert.equal(textarea.value, "Remote " + content + "Typed");
  assert.equal(
    store.get("editor.view").state.selection.main.head,
    textarea.value.length,
  );
});

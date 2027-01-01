"use strict";

// Honest notes on this part. It was written in one turn without any tool, so
// neither the module nor these tests have been run yet.
// Where the contract leaves room, these are the readings used:
// - A 5xx answer on /login (the "502 page") gives server-unreachable, not
//   server-not-overleaf: a proxy answers, but nothing behind it does.
// - The ol-csrfToken meta tag only counts on the given origin or its https upgrade.
//   A login page on any other origin always goes through the /status check, even if
//   it carries the meta tag.
// - "Only http upgraded to https on the same host" compares host names, so the port
//   may change (http://host:8080 -> https://host is accepted and returned as https).
// - Single sign-on behind an http -> https upgrade returns the http origin, because
//   that upgrade is not detected. Left out on purpose to stay inside the contract.
// - Single sign-on on the same origin (login page without the meta tag) gives
//   server-not-overleaf, because the contract says "otherwise".
// - The 10 s timeout covers every request (/login, /status, /mcp/health) including the
//   body. It uses setTimeout plus AbortController, not AbortSignal.timeout, so mock
//   timers can test it without waiting 10 s.
// - /mcp/health: only the JSON body counts, the status code is ignored.
// - Without a scheme, https is added for localhost and IPs too. A local server on
//   plain http has to be typed with http://.
// - "Keeps a port" means a non-default port: URL drops :80 for http and :443 for https.
// - Host names are checked more strictly than "has a dot": after punycode, labels may
//   only contain a-z, 0-9 and "-", so "tex..example.org" and "tex_1.example.org" are invalid.
// - null and undefined count as empty, other non-strings as invalid.
// - probeServer expects an origin that came from normalizeAddress. A malformed origin
//   throws a plain TypeError without a code.
// - The contract gives no meaning for sign-in-cancelled and signed-out, so those texts are guesses.
// - strings.json is checked for form only (keys, placeholders, dashes, quotes, "!",
//   emojis, du-form, state length). Tone and wording are not machine-checked.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeAddress,
  probeServer,
} = require("../main/live/serverAddress.js");
const strings = require("../main/live/strings.json");

const OL_LOGIN =
  '<!DOCTYPE html><html><head><meta name="ol-csrfToken" content="abc123">' +
  "</head><body>Log in</body></html>";
const HEALTH_OK = '{"ok":true}';

function reply(status, text, url) {
  return { status, url, text: async () => text };
}

// Unknown URLs fail like an unreachable host does.
function fakeFetch(routes) {
  const calls = [];
  async function fetchFn(url, options) {
    calls.push({ url, options });
    const route = routes[url];
    if (route === undefined) throw new TypeError("fetch failed");
    const res = typeof route === "function" ? await route(url, options) : route;
    return { ...res, url: res.url || url };
  }
  fetchFn.calls = calls;
  return fetchFn;
}

function expectCode(code) {
  return { name: "Error", code };
}

// normalizeAddress

test("adds https when there is no scheme and drops path, query and hash", () => {
  assert.deepEqual(normalizeAddress("tex.example.org/project/123?x=1"), {
    origin: "https://tex.example.org",
  });
  assert.deepEqual(normalizeAddress("https://tex.example.org/a/b?c=d#frag"), {
    origin: "https://tex.example.org",
  });
});

test("trims the input", () => {
  assert.deepEqual(normalizeAddress("  tex.example.org \n"), {
    origin: "https://tex.example.org",
  });
});

test("lower-cases the host and keeps the port", () => {
  assert.deepEqual(normalizeAddress("TEX.Example.org:8443"), {
    origin: "https://tex.example.org:8443",
  });
  assert.deepEqual(normalizeAddress("https://tex.example.org:443"), {
    origin: "https://tex.example.org",
  });
});

test("an unencrypted address is refused, except on this Mac", () => {
  for (const address of [
    "http://tex.example.org",
    "HTTP://Tex.Example.org:8080/x",
    "http://192.168.1.5",
    "http://localhost.example.org",
  ]) {
    assert.throws(
      () => normalizeAddress(address),
      expectCode("address-insecure"),
    );
  }
});

test("drops a trailing dot of the host", () => {
  assert.deepEqual(normalizeAddress("tex.example.org."), {
    origin: "https://tex.example.org",
  });
  assert.deepEqual(normalizeAddress("http://localhost./"), {
    origin: "http://localhost",
  });
});

test("localhost, 127.0.0.1 and [::1] may use http", () => {
  assert.deepEqual(normalizeAddress("localhost:8091"), {
    origin: "https://localhost:8091",
  });
  assert.deepEqual(normalizeAddress("http://localhost:8091"), {
    origin: "http://localhost:8091",
  });
  assert.deepEqual(normalizeAddress("http://127.0.0.1:3000"), {
    origin: "http://127.0.0.1:3000",
  });
  assert.deepEqual(normalizeAddress("[::1]:80"), {
    origin: "https://[::1]:80",
  });
  assert.deepEqual(normalizeAddress("http://[::1]:8080"), {
    origin: "http://[::1]:8080",
  });
});

test("IP addresses need no dot rule", () => {
  assert.deepEqual(normalizeAddress("192.168.1.5"), {
    origin: "https://192.168.1.5",
  });
});

test("empty input gives address-empty", () => {
  for (const input of ["", "   ", "\t\n", undefined, null]) {
    assert.throws(
      () => normalizeAddress(input),
      expectCode("address-empty"),
      String(input),
    );
  }
});

test("bad input gives address-invalid", () => {
  const inputs = [
    "https://user:pw@tex.example.org",
    "user@tex.example.org",
    "ftp://x.org",
    "mailto:someone@x.org",
    "javascript:alert(1)",
    "tex example.org",
    "texserver",
    "https://texserver/login",
    "tex..example.org",
    "tex_1.example.org",
    "https://",
    "https://tex.example.org:99999",
    42,
  ];
  for (const input of inputs) {
    assert.throws(
      () => normalizeAddress(input),
      expectCode("address-invalid"),
      String(input),
    );
  }
});

test("overleaf.com and every subdomain give address-overleaf-com", () => {
  const inputs = [
    "overleaf.com",
    "www.overleaf.com",
    "https://OVERLEAF.COM/login",
    "a.b.overleaf.com",
    "http://www.overleaf.com.",
  ];
  for (const input of inputs) {
    assert.throws(
      () => normalizeAddress(input),
      expectCode("address-overleaf-com"),
      input,
    );
  }
});

test("look-alikes of overleaf.com are allowed", () => {
  assert.deepEqual(normalizeAddress("notoverleaf.com"), {
    origin: "https://notoverleaf.com",
  });
  assert.deepEqual(normalizeAddress("overleaf.com.example.org"), {
    origin: "https://overleaf.com.example.org",
  });
});

test("error messages are short sentences without the typed address", () => {
  const inputs = [
    "https://user:pw@tex.example.org",
    "tex.example.org example",
    "www.overleaf.com/project/42",
    "   ",
  ];
  for (const input of inputs) {
    let caught;
    try {
      normalizeAddress(input);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, input);
    assert.match(caught.message, /^[A-Za-z].*\.$/);
    assert.ok(!caught.message.includes("tex.example.org"), input);
    assert.ok(!caught.message.includes("pw@"), input);
    assert.ok(!caught.message.includes("www.overleaf.com"), input);
  }
});

// probeServer

test("accepts Overleaf and reports sync ok", async () => {
  const fetchFn = fakeFetch({
    "https://tex.example.org/login": reply(200, OL_LOGIN),
    "https://tex.example.org/mcp/health": reply(200, HEALTH_OK),
  });
  assert.deepEqual(await probeServer("https://tex.example.org", fetchFn), {
    origin: "https://tex.example.org",
    sync: "ok",
  });
  assert.deepEqual(
    fetchFn.calls.map((call) => call.url),
    ["https://tex.example.org/login", "https://tex.example.org/mcp/health"],
  );
  for (const call of fetchFn.calls) {
    assert.equal(call.options.redirect, "follow");
    assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test("anything but JSON {ok: true} on /mcp/health means sync missing", async () => {
  const answers = [
    reply(404, "Not found"),
    reply(200, '{"ok":false}'),
    reply(200, '{"ok":"true"}'),
    reply(200, "null"),
    reply(200, "<html>login</html>"),
    undefined,
  ];
  for (const health of answers) {
    const routes = { "https://tex.example.org/login": reply(200, OL_LOGIN) };
    if (health) routes["https://tex.example.org/mcp/health"] = health;
    const result = await probeServer(
      "https://tex.example.org",
      fakeFetch(routes),
    );
    assert.deepEqual(result, {
      origin: "https://tex.example.org",
      sync: "missing",
    });
  }
});

test("an unreachable server gives server-unreachable without the address", async () => {
  await assert.rejects(
    probeServer("https://tex.example.org", fakeFetch({})),
    (err) => {
      assert.equal(err.code, "server-unreachable");
      assert.ok(!err.message.includes("tex.example.org"));
      return true;
    },
  );
});

test("a 502 page gives server-unreachable", async () => {
  const fetchFn = fakeFetch({
    "https://tex.example.org/login": reply(
      502,
      "<html><h1>502 Bad Gateway</h1></html>",
    ),
  });
  await assert.rejects(
    probeServer("https://tex.example.org", fetchFn),
    expectCode("server-unreachable"),
  );
});

test("HTML without the meta tag gives server-not-overleaf", async () => {
  for (const login of [
    reply(200, "<html><title>My blog</title></html>"),
    reply(404, "Not found"),
  ]) {
    const fetchFn = fakeFetch({ "https://tex.example.org/login": login });
    await assert.rejects(
      probeServer("https://tex.example.org", fetchFn),
      expectCode("server-not-overleaf"),
    );
  }
});

test("a redirect from http to https on the same host returns the https origin", async () => {
  const fetchFn = fakeFetch({
    "http://tex.example.org/login": reply(
      200,
      OL_LOGIN,
      "https://tex.example.org/login",
    ),
    "https://tex.example.org/mcp/health": reply(200, HEALTH_OK),
  });
  assert.deepEqual(await probeServer("http://tex.example.org", fetchFn), {
    origin: "https://tex.example.org",
    sync: "ok",
  });
  assert.deepEqual(
    fetchFn.calls.map((call) => call.url),
    ["http://tex.example.org/login", "https://tex.example.org/mcp/health"],
  );
});

test("the https upgrade may drop a port", async () => {
  const fetchFn = fakeFetch({
    "http://tex.example.org:8080/login": reply(
      200,
      OL_LOGIN,
      "https://tex.example.org/login",
    ),
    "https://tex.example.org/mcp/health": reply(200, HEALTH_OK),
  });
  assert.deepEqual(await probeServer("http://tex.example.org:8080", fetchFn), {
    origin: "https://tex.example.org",
    sync: "ok",
  });
});

test("a redirect to https on another host is not an upgrade", async () => {
  const fetchFn = fakeFetch({
    "http://tex.example.org/login": reply(
      200,
      OL_LOGIN,
      "https://other.example.org/login",
    ),
  });
  await assert.rejects(
    probeServer("http://tex.example.org", fetchFn),
    expectCode("server-not-overleaf"),
  );
});

test("single sign-on is accepted when /status on the given origin is alive", async () => {
  const fetchFn = fakeFetch({
    "https://tex.example.org/login": reply(
      200,
      "<html><form>University login</form></html>",
      "https://sso.example.edu/idp/login?return=x",
    ),
    "https://tex.example.org/status": reply(
      200,
      "web sharelatex is alive (web)\n",
    ),
    "https://tex.example.org/mcp/health": reply(200, HEALTH_OK),
  });
  assert.deepEqual(await probeServer("https://tex.example.org", fetchFn), {
    origin: "https://tex.example.org",
    sync: "ok",
  });
});

test("single sign-on without a live /status gives server-not-overleaf", async () => {
  const sso = reply(
    200,
    "<html>University login</html>",
    "https://sso.example.edu/login",
  );
  const statusAnswers = [
    reply(200, "OK"),
    reply(503, "alive"),
    reply(404, "Not found"),
    undefined,
  ];
  for (const status of statusAnswers) {
    const routes = { "https://tex.example.org/login": sso };
    if (status) routes["https://tex.example.org/status"] = status;
    await assert.rejects(
      probeServer("https://tex.example.org", fakeFetch(routes)),
      expectCode("server-not-overleaf"),
    );
  }
});

test("the meta tag on another origin does not count", async () => {
  const fetchFn = fakeFetch({
    "https://tex.example.org/login": reply(
      200,
      OL_LOGIN,
      "https://elsewhere.example.net/login",
    ),
  });
  await assert.rejects(
    probeServer("https://tex.example.org", fetchFn),
    expectCode("server-not-overleaf"),
  );
});

test("a hanging server is given up after 10 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetchFn = fakeFetch({
    "https://tex.example.org/login": (url, options) =>
      new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      }),
  });
  const pending = probeServer("https://tex.example.org", fetchFn);
  const { signal } = fetchFn.calls[0].options;
  t.mock.timers.tick(9999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await assert.rejects(pending, expectCode("server-unreachable"));
});

// strings.json

const KEYS = (
  "address-empty address-invalid address-insecure address-overleaf-com server-unreachable " +
  "server-not-overleaf sign-in-cancelled signed-out key-failed sync-missing " +
  "welcome-tagline server-label server-placeholder server-connect server-change sign-in sign-out " +
  "open-folder recent-folders refresh filter-projects no-projects changed-at loading-projects " +
  "opening-project connecting open-in-browser " +
  "state-live state-synced state-syncing state-offline state-attention state-auth state-error state-paused " +
  "hint-live hint-synced hint-syncing hint-offline hint-attention hint-auth hint-error hint-paused " +
  "work-offline go-online sync-now pause-sync resume-sync show-folder close-project " +
  "switching-offline switching-online"
).split(" ");

function placeholders(text) {
  return (text.match(/\{[a-z]+\}/g) || []).sort();
}

function styleProblems(lang, text) {
  const found = [];
  if (/[\u2013\u2014]/.test(text)) found.push("dash");
  if (text.includes("!")) found.push("exclamation");
  if (/\p{Extended_Pictographic}/u.test(text)) found.push("emoji");
  if (lang === "de" && /["\u201d\u2018\u2019]/.test(text)) found.push("quotes");
  if (lang === "en" && /[\u201c\u201d\u201e\u2018\u2019]/.test(text))
    found.push("quotes");
  if (lang === "de" && /\b(Sie|Ihnen|Ihr|Ihre|Ihren)\b/.test(text))
    found.push("formal");
  return found;
}

test("the style check finds known mistakes", () => {
  const bad = styleProblems(
    "de",
    'Fertig! Bitte "pruefen" \u2014 Sie \u{1F642}',
  );
  for (const problem of ["dash", "exclamation", "emoji", "quotes", "formal"]) {
    assert.ok(bad.includes(problem), problem);
  }
  assert.deepEqual(styleProblems("en", "Done \u201cnow\u201d"), ["quotes"]);
  assert.deepEqual(
    styleProblems("de", "Alles gut, du kannst weiterschreiben."),
    [],
  );
});

test("both languages have the same texts and placeholders", () => {
  for (const file of ["strings.json", "dialogs.json"]) {
    const { en, de } = require(`../main/live/${file}`);
    assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
    const names = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const key of Object.keys(en)) {
      assert.deepEqual(names(de[key]), names(en[key]), key);
    }
  }
});

test("placeholders match across languages", () => {
  for (const key of KEYS) {
    assert.deepEqual(
      placeholders(strings.en[key]),
      placeholders(strings.de[key]),
      key,
    );
  }
  for (const lang of ["en", "de"]) {
    assert.deepEqual(placeholders(strings[lang]["connecting"]), ["{host}"]);
    assert.deepEqual(placeholders(strings[lang]["changed-at"]), ["{date}"]);
  }
});

test("texts have no dashes, exclamation marks, emojis, wrong quotes or formal German", () => {
  for (const lang of ["en", "de"]) {
    for (const key of KEYS) {
      assert.deepEqual(
        styleProblems(lang, strings[lang][key]),
        [],
        lang + " " + key,
      );
    }
  }
  assert.match(Object.values(strings.de).join(" "), /[äöüß]/);
});

test("states are one or two words, hints are sentences that offer a click where it helps", () => {
  for (const lang of ["en", "de"]) {
    assert.equal(strings[lang]["state-live"], "Live");
    for (const key of KEYS.filter((k) => k.startsWith("state-"))) {
      assert.ok(strings[lang][key].split(/\s+/).length <= 2, lang + " " + key);
    }
    for (const key of KEYS.filter((k) => k.startsWith("hint-"))) {
      assert.match(strings[lang][key], /\.$/, lang + " " + key);
    }
  }
  for (const state of ["attention", "auth", "error", "paused"]) {
    assert.match(strings.en["hint-" + state], /Click/, state);
    assert.match(strings.de["hint-" + state], /Klick/, state);
  }
});

"use strict";

// Checks a server address the user typed before the live view loads it.

const TIMEOUT_MS = 10000;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const OVERLEAF_META = /<meta\s+name=["']ol-csrfToken["']/;

// Messages never repeat the typed address, because it may contain credentials.
const MESSAGES = {
  "address-empty": "Please enter a server address.",
  "address-invalid": "That is not a valid server address.",
  "address-insecure": "Only encrypted addresses (https) are supported.",
  "address-overleaf-com":
    "overleaf.com is not supported, only an own Overleaf server.",
  "server-unreachable": "The server could not be reached.",
  "server-not-overleaf": "No Overleaf server was found at that address.",
};

function fail(code) {
  const err = new Error(MESSAGES[code]);
  err.code = code;
  return err;
}

// URL silently drops an empty "user@", so credentials are checked on the raw text.
function authorityOf(address) {
  const rest = address.slice(address.indexOf("//") + 2);
  return rest.split(/[/?#\\]/)[0];
}

function isIp(host) {
  return IPV4.test(host) || host.startsWith("[");
}

function checkHost(host) {
  if (host === "localhost" || isIp(host)) return;
  if (!HOST_NAME.test(host)) throw fail("address-invalid");
  if (host === "overleaf.com" || host.endsWith(".overleaf.com")) {
    throw fail("address-overleaf-com");
  }
}

function normalizeAddress(input) {
  if (input != null && typeof input !== "string") throw fail("address-invalid");
  const text = (input || "").trim();
  if (text === "") throw fail("address-empty");
  if (/\s/.test(text)) throw fail("address-invalid");
  const address = SCHEME.test(text) ? text : "https://" + text;
  const scheme = address.slice(0, address.indexOf(":")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") throw fail("address-invalid");
  if (authorityOf(address).includes("@")) throw fail("address-invalid");
  let url;
  try {
    url = new URL(address);
  } catch {
    throw fail("address-invalid");
  }
  const host = url.hostname.replace(/\.$/, "");
  checkHost(host);
  const origin = url.protocol + "//" + host + (url.port ? ":" + url.port : "");
  // The password and every text would be readable on the way.
  if (url.protocol === "http:" && !LOCAL_HOSTS.has(host)) {
    throw fail("address-insecure");
  }
  return { origin };
}

async function request(fetchFn, url) {
  const controller = new AbortController();
  // A plain timer instead of AbortSignal.timeout, so tests can drive it with mock timers.
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      redirect: "follow",
      signal: controller.signal,
    });
    return { status: res.status, url: res.url, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

function originOf(url, fallback) {
  try {
    return new URL(url).origin;
  } catch {
    return fallback;
  }
}

function isHttpsUpgrade(given, landed) {
  const from = URL.parse(given);
  const to = URL.parse(landed);
  return (
    Boolean(from && to) &&
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    from.hostname === to.hostname
  );
}

async function isAlive(fetchFn, origin) {
  try {
    const res = await request(fetchFn, origin + "/status");
    return res.status === 200 && res.text.includes("alive");
  } catch {
    return false;
  }
}

async function syncState(fetchFn, origin) {
  try {
    const res = await request(fetchFn, origin + "/mcp/health");
    return JSON.parse(res.text)?.ok === true ? "ok" : "missing";
  } catch {
    return "missing";
  }
}

async function probeServer(origin, fetchFn = globalThis.fetch) {
  const given = new URL(origin).origin;
  let login;
  try {
    login = await request(fetchFn, given + "/login");
  } catch {
    throw fail("server-unreachable");
  }
  // A gateway error means a proxy answers, but the Overleaf behind it does not.
  if (login.status >= 500) throw fail("server-unreachable");
  const landed = originOf(login.url, given);
  if (landed === given || isHttpsUpgrade(given, landed)) {
    if (!OVERLEAF_META.test(login.text)) throw fail("server-not-overleaf");
    return { origin: landed, sync: await syncState(fetchFn, landed) };
  }
  // Single sign-on hides the Overleaf login page, so ask the given origin directly.
  if (!(await isAlive(fetchFn, given))) throw fail("server-not-overleaf");
  return { origin: given, sync: await syncState(fetchFn, given) };
}

module.exports = { normalizeAddress, probeServer };

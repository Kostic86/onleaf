"use strict";
/*
 * The user's account on one Overleaf server: sign-in state, the project
 * list, the sync key for overleaf-mcp and sign-out. Runs in the main
 * process; the session and the sign-in window come from the caller, so
 * nothing here imports electron.
 */

// Attribute values arrive HTML-escaped; a POST must carry the raw value.
function unescapeHtml(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

const FORM_TOKEN = /<input[^>]*\bname="form_token"[^>]*\bvalue="([^"]*)"/;
const CSRF_TOKEN = /<meta[^>]*\bname="ol-csrfToken"[^>]*\bcontent="([^"]*)"/;
const SYNC_KEY = /\bolmcp_[0-9a-f]{64}\b/;
const TIMEOUT_MS = 10 * 1000;

class ServerAccount {
  /**
   * @param {string} origin a normalized origin (see serverAddress.js)
   * @param {object} session the Electron session of this server
   * @param {function} openWindow ({parent}) -> BrowserWindow in that session
   */
  constructor({ origin, session, openWindow }) {
    this.origin = origin;
    this.session = session;
    this.openWindow = openWindow;
  }

  /**
   * The whole answer, { ok, text }, within TIMEOUT_MS. Messages stay generic:
   * keys, cookies and page contents never leak.
   */
  async _fetch(url, options) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await this.session.fetch(url, {
        ...options,
        signal: abort.signal,
      });
      return { ok: response.ok, text: await response.text() };
    } catch {
      throw Object.assign(new Error("the server did not answer"), {
        code: "server-unreachable",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send a form. Electron marks requests of the main process as coming from
   * nowhere, and overleaf-mcp refuses forms that do not come from its own
   * pages; with the origin they count as what they are.
   */
  async _post(path, fields) {
    return await this._fetch(this.origin + path, {
      method: "POST",
      headers: { Origin: this.origin },
      body: new URLSearchParams(fields),
    });
  }

  /**
   * The projects of /user/projects, or null when the answer was anything
   * but the projects page in place: a redirect, or no projects array.
   */
  async _projects() {
    const { text } = await this._fetch(this.origin + "/user/projects");
    // Without a sign-in this is the login page. Electron's fetch does not tell
    // about the redirect (response.url is empty), but that page is no JSON.
    try {
      const body = JSON.parse(text);
      if (!Array.isArray(body.projects)) return null;
      return body.projects;
    } catch {
      return null;
    }
  }

  async isSignedIn() {
    return (await this._projects()) !== null;
  }

  async signIn(parent) {
    const win = this.openWindow({ parent });
    return new Promise((resolve, reject) => {
      let settled = false;
      win.on("closed", () => {
        // The user gave up; a probe still in flight loses.
        if (!settled) {
          settled = true;
          reject(
            Object.assign(new Error("the sign-in window was closed"), {
              code: "sign-in-cancelled",
            }),
          );
        }
      });
      const probe = async () => {
        if (settled) return;
        let signedIn;
        try {
          signedIn = await this.isSignedIn();
        } catch (error) {
          if (!settled) {
            settled = true;
            reject(error);
            win.destroy();
          }
          return;
        }
        if (!settled && signedIn) {
          settled = true;
          resolve();
          win.destroy();
        }
      };
      // Every navigation may be the one that came back signed in, through
      // any origin (single sign-on).
      win.webContents.on("did-navigate", () => {
        void probe();
      });
      // When the first load fails the page cannot say why: ask the server.
      Promise.resolve()
        .then(() => win.loadURL(this.origin + "/login"))
        .catch(() => {})
        .then(probe);
    });
  }

  async listProjects() {
    const projects = await this._projects();
    if (projects === null) {
      throw Object.assign(new Error("not signed in"), { code: "signed-out" });
    }
    // Newest first; without a date a project keeps its place at the end.
    const date = (item) => String(item.lastUpdated ?? "");
    return projects
      .filter((item) => !item.archived && !item.trashed)
      .map((item) => ({
        id: item._id,
        name: item.name,
        lastUpdated: item.lastUpdated,
      }))
      .sort((a, b) => (date(a) < date(b) ? 1 : date(a) > date(b) ? -1 : 0));
  }

  async createSyncKey() {
    try {
      const page = await this._fetch(this.origin + "/mcp/keys");
      const token = FORM_TOKEN.exec(page.text);
      if (!token) throw new Error("no form token");
      const answer = await this._post("/mcp/keys", {
        form_token: unescapeHtml(token[1]),
        name: "Desktop app",
      });
      const key = answer.ok && SYNC_KEY.exec(answer.text);
      if (!key) throw new Error("no key on the answer page");
      return key[0];
    } catch (error) {
      if (error && error.code) throw error;
      throw Object.assign(new Error("the sync key could not be created"), {
        code: "key-failed",
      });
    }
  }

  /**
   * Take a key back on the server. The page shows its first six digits; each
   * key has a form of its own. Returns whether
   * that worked; signing out must always work.
   */
  async revokeSyncKey(key) {
    const hint = /^olmcp_([0-9a-f]{6})/.exec(key ?? "")?.[1];
    if (!hint) return false;
    try {
      const { text: html } = await this._fetch(this.origin + "/mcp/keys");
      const at = html.indexOf(hint);
      const form = at === -1 ? "" : html.slice(at).split("</form>")[0];
      const token = FORM_TOKEN.exec(form) ?? FORM_TOKEN.exec(html);
      const id = /\bname="id"[^>]*\bvalue="([^"]*)"/.exec(form);
      if (!token || !id) return false;
      const answer = await this._post("/mcp/keys/revoke", {
        form_token: unescapeHtml(token[1]),
        id: unescapeHtml(id[1]),
      });
      return answer.ok;
    } catch {
      return false; // it stays in the list on the server's key page
    }
  }

  async signOut() {
    try {
      const page = await this._fetch(this.origin + "/project");
      // A csrf token dies on the next page load, so this one is taken
      // fresh here and nowhere else.
      const csrf = CSRF_TOKEN.exec(page.text);
      if (csrf) {
        await this._post("/logout", { _csrf: unescapeHtml(csrf[1]) });
      }
    } catch {
      // The local session is cleared in any case, also when the server
      // cannot be reached.
    }
    await this.session.clearStorageData();
    // Pages of projects are in the cache as well.
    await this.session.clearCache?.();
    await this.session.clearAuthCache?.();
  }
}

module.exports = { ServerAccount };

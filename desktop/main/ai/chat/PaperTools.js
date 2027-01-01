"use strict";
/*
 * Gives the AI tool of a chat the tools of overleaf-mcp, for one paper.
 *
 * The program gets neither the key of the server nor the other projects: it
 * talks to a small MCP server in this app, which only this Mac reaches and
 * which wants a password made for this chat. That one passes on the tools
 * listed here, always for the paper of this chat. Whatever others would notice
 * is asked here, before it is done, however the program itself handles
 * permissions.
 */
const http = require("node:http");
const { randomBytes, timingSafeEqual } = require("node:crypto");

const TOKEN_NAME = "PAPER_TOOLS_TOKEN";
const MAX_BODY = 4 * 1024 * 1024;
const PING_MS = 15 * 1000;

// Files are read and changed in the folder, not through these.
const READING = new Set([
  "check_bibliography",
  "check_submission",
  "compare_with_zotero",
  "compile",
  "diff_file",
  "get_compile_log",
  "lint_latex",
  "list_comments",
  "list_history",
  "list_tracked_changes",
  "list_zotero_libraries",
  "read_docx",
  "read_file_version",
  "search_zotero",
  "start_review",
  "venue_profile",
  "view_pdf",
  "word_count",
]);
const WRITING = new Set([
  "accept_tracked_changes",
  "add_comment",
  "add_reference",
  "complete_references",
  "import_from_zotero",
  "label_version",
  "reject_tracked_changes",
  "reply_to_comment",
  "resolve_comment",
]);

const failure = (text) => ({
  isError: true,
  content: [{ type: "text", text }],
});

class PaperTools {
  /**
   * @param {object} options
   * @param {string} options.projectId
   * @param {() => object} options.client the OverleafClient of this folder
   * @param {() => Promise} options.sync folder and server, before and after
   * @param {(event: object) => void} options.emit asks, see engines.js
   */
  constructor({ projectId, client, sync, emit }) {
    Object.assign(this, { projectId, client, sync, emit });
    this.token = randomBytes(32).toString("hex");
    /** id -> (allowed) => void */
    this.asked = new Map();
    this.nextId = 1;
    /** What a change or comment is about, for the question: id -> text */
    this.about = new Map();
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this._serve(req, res).catch(() => res.destroy());
    });
    await new Promise((done, fail) => {
      this.server.once("error", fail);
      this.server.listen(0, "127.0.0.1", done);
    });
    this.host = `127.0.0.1:${this.server.address().port}`;
    this.url = `http://${this.host}/mcp`;
  }

  stop() {
    this.cancel();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  /** The turn is over: what is still asked is not done. */
  cancel() {
    for (const id of [...this.asked.keys()]) this.answer(id, false);
  }

  /** Returns whether this was a question of these tools. */
  answer(id, allowed) {
    const settle = this.asked.get(id);
    if (!settle) return false;
    this.asked.delete(id);
    settle(allowed);
    return true;
  }

  _mayEnter(req) {
    // The name: a web page could make a browser send here (DNS rebinding).
    if (req.headers.host !== this.host || req.headers.origin) return false;
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${this.token}`);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  async _serve(req, res) {
    const end = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (!this._mayEnter(req)) return end(401);
    if (req.url !== "/mcp") return end(404);
    if (req.method !== "POST") return end(405);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return end(413);
      chunks.push(chunk);
    }
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return end(400);
    }
    const { id, method, params } = message ?? {};
    if (id === undefined || id === null) return end(202); // a notification
    const answer = (result) => ({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      return end(
        200,
        answer({
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "paper", version: "1" },
        }),
      );
    }
    if (method === "ping") return end(200, answer({}));
    if (method === "tools/list") {
      const tools = await this._list().catch(() => []);
      return end(200, answer({ tools }));
    }
    if (method !== "tools/call") {
      const error = { code: -32601, message: "not supported" };
      return end(200, { jsonrpc: "2.0", id, error });
    }
    // An answer may wait for the user: the line is kept alive meanwhile.
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": working\n\n");
    const ping = setInterval(() => res.write(": working\n\n"), PING_MS);
    try {
      const result = await this._call(params ?? {}, res);
      res.end(`event: message\ndata: ${JSON.stringify(answer(result))}\n\n`);
    } finally {
      clearInterval(ping);
    }
  }

  /** The server's own descriptions, without the choice of a project. */
  async _list() {
    this.tools ??= (await this.client().tools())
      .filter(({ name }) => READING.has(name) || WRITING.has(name))
      .map((tool) => {
        const { project, ...properties } = tool.inputSchema?.properties ?? {};
        return {
          ...tool,
          takesProject: project !== undefined,
          inputSchema: {
            ...tool.inputSchema,
            type: "object",
            properties,
            required: (tool.inputSchema?.required ?? []).filter(
              (name) => name !== "project",
            ),
          },
        };
      });
    return this.tools.map(({ takesProject, ...tool }) => tool);
  }

  async _call({ name, arguments: given }, res) {
    try {
      await this._list();
      const tool = this.tools.find((one) => one.name === name);
      if (!tool) return failure(`There is no tool ${name}.`);
      const args = { ...given };
      delete args.project;
      if (WRITING.has(name) && !(await this._ask(name, args, res))) {
        return failure("The user said no. Nothing was done.");
      }
      // What was just changed in the folder has to be there first.
      await this.sync().catch(() => {});
      const content = await this.client().callTool(name, {
        ...args,
        ...(tool.takesProject ? { project: this.projectId } : {}),
      });
      this._remember(name, content);
      if (WRITING.has(name)) await this.sync().catch(() => {});
      return { content };
    } catch (error) {
      return failure(error.message);
    }
  }

  _ask(name, args, res) {
    return new Promise((done) => {
      const id = `paper-${this.nextId++}`;
      this.asked.set(id, done);
      // The program has given up waiting.
      res.on("close", () => this.answer(id, false));
      this.emit({
        type: "ask",
        id,
        kind: "tool",
        name,
        detail: this._describe(args),
        reason: "",
      });
    });
  }

  /** Ids say nothing to a reader: keep what they stand for. */
  _remember(name, content) {
    if (!["list_tracked_changes", "list_comments"].includes(name)) return;
    let list;
    try {
      list = JSON.parse(content[0].text);
    } catch {
      return; // there are none
    }
    for (const one of list.changes ?? list) {
      const sign = { inserted: "+ ", deleted: "− " }[one.kind] ?? "";
      const said = one.messages?.[0];
      this.about.set(
        one.id,
        `${one.file}:${one.line}  ${sign}“${one.text}”` +
          (said ? `\n${said.author}: ${said.content}` : ""),
      );
    }
  }

  _describe(args) {
    const lines = [];
    for (const [name, value] of Object.entries(args)) {
      for (const one of [value].flat()) {
        const known = this.about.get(one);
        const text = typeof one === "object" ? JSON.stringify(one) : one;
        lines.push(known ?? `${name.replaceAll("_", " ")}: ${text}`);
      }
    }
    return lines.join("\n");
  }
}

module.exports = { PaperTools, READING, WRITING, TOKEN_NAME };

"use strict";
/*
 * Two AI tools behind one interface. Each runs the program the user has
 * installed, with the account that the program knows, and talks to it in the
 * way it offers for other front ends. What comes out, through `emit`:
 *
 *   { type: "text", id, delta }              a piece of an answer
 *   { type: "step", id, kind, name, state }  "running" | "done" | "failed"
 *   { type: "change", id, path, pieces }     it changed a file (changes.js)
 *   { type: "ask", id, kind, detail, reason }  may it? -> answer(id, allowed)
 *   { type: "end", error }                   the turn is over
 *   { type: "gone", error }                  the program has ended
 */
const { spawn } = require("node:child_process");
const Path = require("node:path");
const { piecesOf, piecesOfDiff, pieceOfNew } = require("./changes");

const { TOKEN_NAME } = require("./PaperTools");

const MAX_ERROR = 600;
/** The tools of this paper, as Claude Code names them. */
const PAPER_TOOL = /^mcp__paper__(\w+)$/;

class Engine {
  constructor({ path, cwd, env, instructions, paperUrl, emit }) {
    Object.assign(this, { path, cwd, env, instructions, paperUrl, emit });
    this.errors = "";
    this.child = spawn(path, this.args(), {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let rest = "";
    this.child.stdout.setEncoding("utf8").on("data", (data) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // not for us
        }
        this.receive(message);
      }
    });
    this.child.stderr.setEncoding("utf8").on("data", (data) => {
      this.errors = (this.errors + data).slice(-MAX_ERROR);
    });
    this.child.stdin.on("error", () => {});
    const gone = (error) => {
      if (this.stopped) return;
      this.stopped = true;
      emit({ type: "gone", error: error?.message || this.errors.trim() });
    };
    this.child.on("error", gone);
    this.child.on("exit", () => gone());
  }

  write(message) {
    if (!this.stopped) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  stop() {
    this.stopped = true;
    this.child.kill();
  }

  /** As the user knows it: inside the project without the folder. */
  name(path) {
    const inside = Path.relative(this.cwd, String(path ?? ""));
    return inside.startsWith("..") || Path.isAbsolute(inside)
      ? String(path)
      : inside;
  }
}

const CLAUDE_STEPS = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  Bash: "command",
  WebFetch: "web",
  WebSearch: "web",
  Edit: "change",
  MultiEdit: "change",
  Write: "change",
};

class ClaudeEngine extends Engine {
  args() {
    return [
      "-p",
      ...["--input-format", "stream-json", "--output-format", "stream-json"],
      ...["--verbose", "--include-partial-messages"],
      // Changes in the folder are free, everything else is a question here,
      // whatever the user has set for work elsewhere.
      ...["--permission-mode", "acceptEdits"],
      ...["--permission-prompt-tool", "stdio"],
      // Nothing that came with the project decides about that.
      ...["--setting-sources", "user"],
      ...["--disallowedTools", "AskUserQuestion"],
      ...["--append-system-prompt", this.instructions],
      ...this._paperTools(),
    ];
  }

  /** PaperTools asks by itself, so nothing is asked twice. */
  _paperTools() {
    if (!this.paperUrl) return [];
    const headers = { Authorization: `Bearer \${${TOKEN_NAME}}` };
    const paper = { type: "http", url: this.paperUrl, headers };
    return [
      ...["--mcp-config", JSON.stringify({ mcpServers: { paper } })],
      ...["--allowedTools", "mcp__paper"],
    ];
  }

  send(text) {
    this.write({ type: "user", message: { role: "user", content: text } });
  }

  interrupt() {
    this.write({
      type: "control_request",
      request_id: `stop-${Date.now()}`,
      request: { subtype: "interrupt" },
    });
  }

  answer(id, allowed) {
    const input = this.asked?.get(id);
    if (!input) return;
    this.asked.delete(id);
    this.write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: id,
        response: allowed
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "The user said no." },
      },
    });
  }

  receive(message) {
    const { type } = message;
    if (type === "stream_event") {
      // Helpers that it starts keep their talk to themselves.
      if (message.parent_tool_use_id) return;
      const { event } = message;
      if (event.type === "message_start") this.message = event.message.id;
      if (event.delta?.type === "text_delta") {
        const id = `${this.message}:${event.index}`;
        this.emit({ type: "text", id, delta: event.delta.text });
      }
    } else if (type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "tool_use") this._step(block, "running");
      }
    } else if (type === "user") {
      const { content } = message.message;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        const used = this.used?.get(block.tool_use_id);
        if (!used) continue;
        this._step(used, block.is_error ? "failed" : "done");
        if (!block.is_error) this._change(used, message.tool_use_result);
      }
    } else if (type === "control_request") {
      const { request, request_id: id } = message;
      if (request.subtype !== "can_use_tool") return;
      (this.asked ??= new Map()).set(id, request.input);
      const { command, url, file_path: file } = request.input;
      this.emit({
        type: "ask",
        id,
        kind: CLAUDE_STEPS[request.tool_name] ?? "other",
        detail:
          command ??
          url ??
          (file && this.name(file)) ??
          `${request.tool_name} ${JSON.stringify(request.input)}`,
        reason: request.description ?? "",
      });
    } else if (type === "result") {
      const failed = message.is_error || message.subtype !== "success";
      const stopped = message.subtype === "error_during_execution";
      this.emit({
        type: "end",
        error:
          failed && !stopped
            ? String(
                message.result ?? message.errors?.join(" ") ?? message.subtype,
              )
            : null,
      });
    }
  }

  _step(block, state) {
    (this.used ??= new Map()).set(block.id, block);
    if (block.name === "ToolSearch") return; // it looks at what it can do
    const paperTool = PAPER_TOOL.exec(block.name)?.[1];
    if (paperTool) {
      this.emit({
        type: "step",
        id: block.id,
        kind: "tool",
        name: paperTool,
        state,
      });
      return;
    }
    const kind = CLAUDE_STEPS[block.name] ?? "other";
    if (kind === "change" && state !== "failed") return;
    const { file_path: file, pattern, command, url, query } = block.input;
    this.emit({
      type: "step",
      id: block.id,
      kind,
      name:
        (file && this.name(file)) ??
        pattern ??
        command ??
        url ??
        query ??
        block.name,
      state,
    });
  }

  _change(block, result) {
    if (CLAUDE_STEPS[block.name] !== "change" || !result?.filePath) return;
    const pieces =
      result.structuredPatch?.length > 0
        ? piecesOf(result.structuredPatch)
        : pieceOfNew(result.content ?? block.input.content ?? "");
    const path = this.name(result.filePath);
    this.emit({ type: "change", id: block.id, path, pieces });
  }
}

class CodexEngine extends Engine {
  args() {
    if (!this.paperUrl) return ["app-server"];
    const paper = {
      url: this.paperUrl,
      bearer_token_env_var: TOKEN_NAME,
      // PaperTools asks by itself, and the user may take their time.
      default_tools_approval_mode: "approve",
      tool_timeout_sec: 3600,
    };
    return [
      "app-server",
      ...Object.entries(paper).flatMap(([name, value]) => [
        "-c",
        `mcp_servers.paper.${name}=${JSON.stringify(value)}`,
      ]),
    ];
  }

  constructor(options) {
    super(options);
    this.calls = new Map();
    this.nextId = 1;
    this.ready = this._begin();
    this.ready.catch((error) => {
      if (!this.stopped) this.emit({ type: "end", error: error.message });
    });
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      this.calls.set(id, { done, fail });
      this.write({ id, method, params });
    });
  }

  async _begin() {
    await this.call("initialize", {
      clientInfo: { name: "localleaf", title: "Onleaf", version: "0.1.0" },
    });
    this.write({ method: "initialized" });
    const { thread } = await this.call("thread/start", {
      cwd: this.cwd,
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      developerInstructions: this.instructions,
    });
    this.thread = thread.id;
  }

  send(text) {
    this.ready
      .then(() =>
        this.call("turn/start", {
          threadId: this.thread,
          input: [{ type: "text", text }],
        }),
      )
      .then(({ turn }) => (this.turn = turn.id))
      .catch((error) => this.emit({ type: "end", error: error.message }));
  }

  interrupt() {
    if (!this.turn) return;
    this.call("turn/interrupt", {
      threadId: this.thread,
      turnId: this.turn,
    }).catch(() => {});
  }

  answer(id, allowed) {
    const asked = this.asked?.get(id);
    if (asked === undefined) return;
    this.asked.delete(id);
    this.write({
      id: asked,
      result: { decision: allowed ? "accept" : "decline" },
    });
  }

  receive({ id, method, params, result, error }) {
    if (method === undefined) {
      const call = this.calls.get(id);
      this.calls.delete(id);
      if (error) call?.fail(new Error(error.message));
      else call?.done(result);
    } else if (id !== undefined) this._ask(id, method, params);
    else if (method === "item/agentMessage/delta") {
      this.emit({ type: "text", id: params.itemId, delta: params.delta });
    } else if (method === "item/started") this._item(params.item, "running");
    else if (method === "item/completed") this._item(params.item, "done");
    else if (method === "turn/completed") {
      const { turn } = params;
      this.emit({ type: "end", error: turn.error?.message ?? null });
    }
  }

  _ask(id, method, params) {
    const kinds = {
      "item/commandExecution/requestApproval": "command",
      "item/fileChange/requestApproval": "change",
    };
    if (!kinds[method]) {
      // Something this app does not know how to ask: no.
      this.write({ id, error: { code: -32601, message: "not supported" } });
      return;
    }
    const key = `codex-${id}`;
    (this.asked ??= new Map()).set(key, id);
    this.emit({
      type: "ask",
      id: key,
      kind: kinds[method],
      detail: plainCommand(params.command ?? params.grantRoot ?? ""),
      reason: params.reason ?? "",
    });
  }

  _item(item, state) {
    if (item.type === "fileChange") {
      if (item.status !== "completed") return;
      for (const [i, { path, kind, diff }] of item.changes.entries()) {
        if (kind.type === "delete") continue;
        this.emit({
          type: "change",
          id: `${item.id}:${i}`,
          path: this.name(path),
          pieces: kind.type === "add" ? pieceOfNew(diff) : piecesOfDiff(diff),
        });
      }
    } else if (item.type === "commandExecution") {
      const [action] = item.commandActions ?? [];
      const kinds = { read: "read", search: "search", listFiles: "search" };
      const failed = ["failed", "declined"].includes(item.status);
      this.emit({
        type: "step",
        id: item.id,
        kind: kinds[action?.type] ?? "command",
        name: action?.name ?? plainCommand(item.command),
        state: failed ? "failed" : state,
      });
    } else if (item.type === "mcpToolCall") {
      this.emit({
        type: "step",
        id: item.id,
        kind: "tool",
        name: item.tool,
        state: item.status === "failed" ? "failed" : state,
      });
    } else if (item.type === "webSearch") {
      this.emit({
        type: "step",
        id: item.id,
        kind: "web",
        name: item.query,
        state,
      });
    }
  }
}

/** Without the shell that Codex puts around it. */
function plainCommand(command) {
  const match = /^\S*\/(?:z|ba)?sh -l?c (?:(['"])([^]*)\1|(\S+))$/.exec(
    command,
  );
  return match ? (match[2] ?? match[3]) : command;
}

module.exports = { ClaudeEngine, CodexEngine, plainCommand };

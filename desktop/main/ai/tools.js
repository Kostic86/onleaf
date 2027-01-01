"use strict";
const fs = require("node:fs");
const Path = require("node:path");

// Co-authors write the texts that the tool reads, and a text can contain
// orders to it. So here it asks before it runs a command, also if the user
// has switched that off for work of their own.
const TOOLS = [
  {
    id: "claude",
    name: "Claude Code",
    args: ["--permission-mode", "acceptEdits"],
  },
  {
    id: "codex",
    name: "Codex",
    args: [
      ...["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
      // Its shared server would refuse these options and ask each time.
      ...["-c", "features.daemon_auto_start=false"],
    ],
  },
  { id: "gemini", name: "Gemini CLI" },
  { id: "opencode", name: "OpenCode" },
];

/** The AI tools installed in these folders; the first find counts. */
function toolsIn(dirs) {
  return TOOLS.flatMap((tool) => {
    for (const dir of dirs) {
      const path = Path.join(dir, tool.id);
      try {
        fs.accessSync(path, fs.constants.X_OK);
        if (fs.statSync(path).isFile()) return [{ ...tool, path }];
      } catch {
        // not here
      }
    }
    return [];
  });
}

/** As in a terminal of its own: nothing of this app or what started it. */
function environmentFor(env, PATH) {
  const own = Object.entries(env).filter(
    ([name]) => !/^(ELECTRON_|LOCALLEAF_|CLAUDE|NODE_OPTIONS$)/.test(name),
  );
  return {
    LANG: "en_US.UTF-8",
    ...Object.fromEntries(own),
    PATH,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
}

module.exports = { toolsIn, environmentFor };

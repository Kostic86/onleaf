"use strict";
// What a hostile .tex file could start. Every attack also runs without the
// sandbox, where it has to work: otherwise "blocked" would mean nothing.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const Path = require("node:path");
const { AppState } = require("../main/AppState");
const { ProjectSession } = require("../main/project/ProjectSession");
const { resolveTexEnvironment } = require("../main/project/TexEnvironment");
const { locked, isSafeMainFile } = require("../main/project/sandbox");

const mac = { skip: process.platform !== "darwin" };

describe("TeX is locked up", mac, () => {
  let dir, project, outside, server, label;

  before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), "sandbox-")));
    project = Path.join(dir, `a (b) "x" \\ #\u0027 $(id) u\u0308 paper`);
    outside = Path.join(dir, "outside");
    label = `localleaf.test.${process.pid}`;
    for (const path of [project, outside, Path.join(project, ".git")]) {
      fs.mkdirSync(path);
    }
    fs.writeFileSync(Path.join(outside, "secret"), "secret");
    fs.writeFileSync(Path.join(project, ".git", "config"), "secret");
    fs.symlinkSync(outside, Path.join(project, "build"));
    server = http.createServer((_request, response) => response.end("hi"));
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
  });

  after(() => {
    server.close();
    try {
      execFileSync("launchctl", ["remove", label], { stdio: "ignore" });
    } catch {
      // never started
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (command, lock) =>
    new Promise((done) => {
      const env = {
        PATH: "/usr/bin:/bin",
        HOME: os.homedir(),
        MY_TOKEN: "secret",
        TEX_DEMO_PAT: "secret",
      };
      const args = ["-c", command];
      const what = lock
        ? locked("/bin/sh", args, env, {
            projectDir: project,
            cacheDir: Path.join(dir, "cache"),
          })
        : { file: "/bin/sh", args, env };
      const options = { env: what.env, cwd: project, timeout: 8000 };
      execFile(what.file, what.args, options, (error) => done(!error));
    });

  test("the project can be read and written", async () => {
    assert.ok(await run("echo x > ok.aux && cat ok.aux && mkdir sub", true));
  });

  for (const [what, command] of [
    ["the home folder", () => `ls "${os.homedir()}"`],
    ["files of others", () => `cat "${outside}/secret"`],
    ["writing elsewhere", () => `touch "${outside}/x"`],
    ["writing through a link", () => "touch build/y"],
    ["git hooks", () => "touch .git/hook"],
    ["hidden files, in capitals", () => "touch .GIT/hook2"],
    ["a latexmkrc", () => "touch latexmkrc"],
    ["reading hidden files", () => "cat .git/config"],
    ["making links", () => "ln -s /etc/hosts link && rm link"],
    ["passwords in the environment", () => 'test -n "$MY_TOKEN"'],
    [
      "the network",
      () => `curl -sf -m 4 http://127.0.0.1:${server.address().port}/`,
    ],
    ["other apps", () => "lsappinfo list | grep -q ASN"],
    ["other processes", () => `kill -0 ${process.pid}`],
    ["settings of this Mac", () => "ls /Library/Preferences"],
    ["the other temporary folder", () => "ls /private/var/tmp"],
    ["a secret named like a TeX variable", () => 'test -n "$TEX_DEMO_PAT"'],
    [
      "what launchd knows",
      () => `launchctl print gui/$(id -u) | grep -q domain`,
    ],
    [
      "jobs that outlive it",
      () =>
        `launchctl submit -l ${label} -- /usr/bin/touch "${outside}/job"; sleep 2; test -e "${outside}/job"`,
    ],
    [
      "a sandbox of its own",
      () => "sandbox-exec -p '(version 1)(allow default)' /usr/bin/true",
    ],
  ]) {
    test(`no access: ${what}`, async () => {
      assert.equal(await run(command(), true), false);
      assert.equal(await run(command(), false), true, "the attack is broken");
    });
  }
});

describe("names", () => {
  test("names that a shell or latexmk would run are refused", () => {
    for (const name of ["-pdflatex=x.tex", "`x`.tex", "$(x).tex", "a;b.tex"]) {
      assert.equal(isSafeMainFile(name), false, name);
    }
    for (const name of ["main.tex", "Mein Paper (v2) ü's.tex", "a-b_c.tex"]) {
      assert.equal(isSafeMainFile(name), true, name);
    }
  });

  test("LuaLaTeX finds a place for its fonts", mac, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), "lua-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = Path.join(dir, "paper");
    fs.mkdirSync(root);
    fs.writeFileSync(
      Path.join(root, "main.tex"),
      "% !TeX program = lualatex\n\\documentclass{article}\\usepackage{fontspec}\\begin{document}Größe \\directlua{tex.print(1+1)}\\end{document}\n",
    );
    const appState = new AppState(Path.join(dir, "state"));
    const session = new ProjectSession({
      rootPath: root,
      appState,
      trash: async () => {},
    });
    await session.open();
    try {
      const { status } = await session.compile({});
      assert.equal(status, "success");
    } finally {
      await session.close();
    }
  });

  test(
    "a command in an index name cannot leave the project",
    mac,
    async (t) => {
      const dir = fs.realpathSync(
        fs.mkdtempSync(Path.join(os.tmpdir(), "idx-")),
      );
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const root = Path.join(dir, "paper");
      fs.mkdirSync(root);
      // No slash can be in the name, so the command finds its way with cd.
      const name = "`cd ..;cd ..;touch PWNED`.idx";
      fs.writeFileSync(
        Path.join(root, "main.tex"),
        `\\documentclass{article}\\begin{document}x\\newwrite\\q\\immediate\\openout\\q={${name}}\\immediate\\write\\q{\\string\\indexentry{a}{1}}\\immediate\\closeout\\q\\typeout{Writing index file ${name}}\\end{document}\n`,
      );
      const appState = new AppState(Path.join(dir, "state"));
      const session = new ProjectSession({
        rootPath: root,
        appState,
        trash: async () => {},
      });
      await session.open();
      try {
        await session.compile({});
      } finally {
        await session.close();
      }
      assert.ok(fs.existsSync(Path.join(root, "build", "main.pdf")));
      assert.equal(fs.existsSync(Path.join(dir, "PWNED")), false);
    },
  );
});

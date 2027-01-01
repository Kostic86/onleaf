"use strict";
/*
 * A .tex file is a program, and latexmk hands names that it made up to a
 * shell. A shared project may come from anybody, so TeX runs locked up: no
 * network, no other apps, nothing of the user's home but the project and TeX
 * itself, and writing only in the project.
 */
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// What TeX distributions and fonts use below the home folder.
const TEX_IN_HOME = [
  "Library/texlive",
  "Library/texmf",
  "Library/TinyTeX",
  "Library/Fonts",
  ".TinyTeX",
  "texmf",
  ".config/latexmk",
  ".latexmkrc",
];

/** A shell or latexmk would read more into these than a name. */
function isSafeMainFile(name) {
  return !/^-|[`$;&|<>"\\\n\r]/.test(name);
}

const real = (path) => {
  try {
    return fs.realpathSync(path);
  } catch {
    return path;
  }
};

// Nothing of these but what is allowed after it.
const closed = (home) => [
  home,
  "/Users",
  "/Volumes",
  "/Library/Application Support",
  "/Library/Caches",
  "/Library/Keychains",
  "/Library/Logs",
  "/Library/Managed Preferences",
  "/Library/Preferences",
  "/opt/homebrew/etc",
  "/opt/homebrew/var",
  "/usr/local/etc",
  "/usr/local/var",
  "/private/tmp",
  "/private/var/db",
  "/private/var/folders",
  "/private/var/log",
  "/private/var/root",
  "/private/var/tmp",
];

/**
 * The rules; later ones win. Paths go in as parameters, never into the text:
 * a project may be called anything.
 * @param {object} options
 * @param {string} options.projectDir may be written, except hidden files
 * @param {string} options.cacheDir may be written: fonts, temporary files
 * @param {string[]} options.readable also readable
 * @return {string[]} arguments for sandbox-exec
 */
function rules({ projectDir, cacheDir, readable }) {
  const parameters = { PROJECT: real(projectDir), CACHE: real(cacheDir) };
  const below = (prefix, paths) =>
    paths
      .map((path, i) => {
        parameters[`${prefix}${i}`] = real(path);
        return `(subpath (param "${prefix}${i}"))`;
      })
      .join(" ");
  const text = `(version 1)
(allow default)
(deny network*)
(deny appleevent-send lsopen job-creation)
(deny iokit-open system-socket system-fsctl pseudo-tty nvram* hid-control)
(deny device-camera device-microphone authorization-right-obtain)
(deny ipc-posix* ipc-sysv* mach-register mach-priv* distributed-notification-post)
(deny user-preference*)
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny signal)
(allow signal (target same-sandbox))
(deny mach-lookup)
(allow mach-lookup
  (global-name-regex #"^com[.]apple[.](fonts|FontObjectsServer|FontServer)")
  (global-name "com.apple.system.opendirectoryd.libinfo"))
(deny file-read-data ${below("CLOSED", closed(os.homedir()))})
(allow file-read-data (subpath (param "PROJECT")) (subpath (param "CACHE"))
  ${below("READ", readable)})
(deny file-write*)
(allow file-write* (subpath (param "PROJECT")) (subpath (param "CACHE"))
  (literal "/dev/null") (subpath "/dev/fd"))
(deny file-write-create (vnode-type SYMLINK))
(deny file-write* file-read-data
  (regex (string-append "^" (regex-quote (param "PROJECT"))
    "/(.*/)?([.][^/]*|[lL][aA][tT][eE][xX][mM][kK][rR][cC])(/|$)")))
`;
  const defines = Object.entries(parameters).flatMap(([name, value]) => [
    "-D",
    `${name}=${value}`,
  ]);
  return [...defines, "-p", text];
}

// The rest may be passwords: developers keep them in the environment.
const ENVIRONMENT =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TZ|LANG|LC_.*|(TEX|BIB|BST|MF|MP|MT_).*|max_print_line|SOURCE_DATE_EPOCH)$/;

const SECRET = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|_(PAT|PW)$/i;

/**
 * Lock up a command.
 * @return {{file: string, args: string[], env: object}}
 */
function locked(file, args, env, options) {
  if (process.platform !== "darwin") return { file, args, env };
  const { cacheDir } = options;
  const temp = Path.join(cacheDir, "tmp");
  // LuaLaTeX gives up if its folder is not there.
  const fonts = Path.join(cacheDir, "texmf");
  for (const folder of [temp, fonts]) fs.mkdirSync(folder, { recursive: true });
  const home = os.homedir();
  const readable = TEX_IN_HOME.map((path) => Path.join(home, path));
  // A TeX that lives elsewhere in the home folder: <root>/bin/<cpu>/latexmk
  const texRoot = Path.resolve(real(file), "../../..");
  if (texRoot.startsWith(home + Path.sep)) readable.push(texRoot);
  readable.push(...(options.readable ?? []));
  return {
    file: SANDBOX_EXEC,
    args: [...rules({ ...options, readable }), file, ...args],
    env: {
      ...Object.fromEntries(
        Object.entries(env).filter(
          ([name]) => ENVIRONMENT.test(name) && !SECRET.test(name),
        ),
      ),
      TMPDIR: temp,
      // Else TeX wants to write generated fonts to ~/Library/texlive, where
      // other programs trust them.
      TEXMFCACHE: fonts,
      // LuaTeX only writes absolute paths below this one. For the others it
      // stays: the user's own font maps are there.
      ...(args.some((arg) => /^-(pdf)?lua/.test(arg))
        ? { TEXMFVAR: fonts }
        : {}),
      VARTEXFONTS: Path.join(cacheDir, "fonts"),
    },
  };
}

module.exports = { locked, isSafeMainFile };

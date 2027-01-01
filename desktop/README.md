# Onleaf: building, using and how it works

This is the detailed guide. The overview, and Onleaf's relationship to Overleaf, are in the [README](../README.md) at the top of the repository.

Onleaf is a native macOS application built from this repository. It is the Overleaf Community Edition editor (the same React/CodeMirror front end, PDF viewer, log viewer and SyncTeX) with everything that needs a server cut away. You open a folder on your Mac and work in it, as you would in TeXstudio:

- files are read from and saved to that folder, nothing is uploaded;
- documents are compiled with **your own TeX installation** (MacTeX / TeX Live, through `latexmk`) — the app does not contain TeX;
- no account, no network connection, no Docker, MongoDB or Redis.

Onleaf is an independent fork. It is not affiliated with or endorsed by Overleaf. "Overleaf" is a trademark of its owner; the name and logo are not used in the app.

## Build and install

```sh
./build.sh      # builds desktop/dist/Onleaf.app from source
./install.sh    # copies it to /Applications
```

Requirements:

- macOS 13 or later (Apple silicon or Intel) with `git` (`xcode-select --install`);
- an internet connection **while building**: npm packages and the Electron runtime are downloaded once. The finished app uses the network only to sync with Overleaf (below);
- about 4 GB of free disk space for the build.

`build.sh` uses Node.js ≥ 24.18 if you have it and otherwise downloads one into `desktop/.toolchain/`. Nothing is installed outside the repository. The first build takes 10–20 minutes, most of it downloading and bundling the editor.

Useful options (`./build.sh --help`, `./install.sh --help`):

| Command                                          | Effect                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `./build.sh --dictionaries en_US,en_GB,de_DE,fr` | choose the spell-check languages to bundle (default: English; `all` adds ~270 MB) |
| `./build.sh --arch x64` / `universal`            | build for another CPU architecture                                                |
| `./build.sh --skip-install`                      | rebuild without reinstalling packages                                             |
| `./build.sh --clean`                             | start from scratch                                                                |
| `./install.sh --user`                            | install into `~/Applications`                                                     |
| `./install.sh --open`                            | start the app after installing                                                    |
| `./install.sh --uninstall [--purge]`             | remove the app (and its settings)                                                 |

Behind a slow connection or a mirror, these environment variables are honoured: `NODEJS_ORG_MIRROR`, `YARN_NPM_REGISTRY_SERVER`, `npm_config_registry`, `ELECTRON_MIRROR`.

The app is signed ad hoc, which is what a locally built app needs to run on the Mac that built it. To give the app to other people it has to be signed with a Developer ID and notarised.

The installed app is roughly 280 MB; about 250 MB of that is the Electron (Chromium) runtime, the editor itself is about 25 MB.

## Using it

- **Open a folder**: _File ▸ Open Folder…_ (⌘O), the start page, drop a folder on the Dock icon, or `open -a Onleaf path/to/folder`. Each folder gets its own window. Recent folders are on the start page and in _File ▸ Open Recent_.
- **Edit**: changes are saved to disk automatically within about two seconds of typing; there is no Save command. Files changed by another program (git, a script that regenerates a figure, another editor) are picked up while they are open.
- **Compile**: _Recompile_ or ⌘S / ⌘↵ runs `latexmk` in the folder of the main document. Everything it produces (the PDF, `.aux`, `.log`, `.bbl`, `.synctex.gz`, indexes, …) goes into a `build/` folder next to the compiled file, as `latexmk -outdir=build` in a terminal would. `build/` folders are hidden from the file tree.
  - Compiler (pdfLaTeX, XeLaTeX, LuaLaTeX, LaTeX) and main document are set in _Settings ▸ Compiler_ and remembered per folder. For a new folder the compiler is guessed from a `% !TEX program = …` line or from packages such as `fontspec`, `xeCJK` and `ctex`.
  - If the file you are editing has its own `\documentclass`, that file is compiled (several main files in one folder work), into a `build/` folder next to it: `chapters/ch1.tex` gives `chapters/build/ch1.pdf`.
  - A `latexmkrc` / `.latexmkrc` is a program that runs with all your rights. Your own one in your home folder is used as always. One in the project is used only after you allowed exactly this text. `$out_dir` and `$aux_dir` are ignored: the app always uses `build/`.
  - A project that is synced with a server is never compiled by itself when it is opened, only when you ask for it.
  - Compiling another main file than the one whose PDF is shown (e.g. `chapter2.tex` after `chapter1.tex`, or the first compile after opening a folder) shows the PDF an earlier compile left in its `build/` folder at once; the compile then runs and its PDF replaces it.
  - _Clear cached files_ in the log pane empties the `build/` folder and keeps the PDFs.
  - TeX reads files from `build/` before the source folder. A package or class that looks for another document's output by a fixed path (e.g. `../main.aux` from a `subfiles` chapter) has to look in `build/` as well.
- **Keyboard**: ⌘W closes the current editor tab (the last tab stays open, as in Overleaf); ⇧⌘W closes the window. In the editor, ⌥A ⌥S ⌥D ⌥W move the cursor left, down, right and up, and ⌥Q ⌥L go to the start and end of the line, like Home and End (not in the Emacs keybinding mode). These keys no longer type å ß ∂ ∑ œ ¬ in the editor.
- **SyncTeX**: double-click in the PDF to jump to the source; the arrow buttons
  between editor and PDF go both ways.
- **TeX installation**: found in `/Library/TeX/texbin`, `/usr/local/texlive/*/bin/*`, TinyTeX, Homebrew, MacPorts and the `PATH` of your login shell. Choose another folder in _Onleaf ▸ TeX Distribution…_ or _Settings ▸ Editor ▸ TeX distribution_. Without TeX the editor still works and the log pane says what is missing.
- **PDF in its own window**: layout button (top right) ▸ _Open PDF in separate tab_.
- **Interface language**: _Onleaf ▸ Language_ (all of Overleaf's translations; the few desktop-only labels are English).
- **Deleting** a file in the tree moves it to the Trash.

Settings, recent folders and learned words live in `~/Library/Application Support/Onleaf/`. Nothing is written into a project folder except what you edit and what TeX produces.

## Working with an Overleaf server (this fork)

At the first start the app asks for the address of an Overleaf server and signs in on that server's own login page. Nothing else is fixed to a server, and nothing runs in between. For offline work the server needs [overleaf-mcp](https://github.com/Kostic86/overleaf-mcp); without it projects open online only. The app creates its access key there by itself, encrypts it with the macOS keychain and revokes it when signing out. overleaf.com is not supported.

**Online** a project opens in the server's own editor, shown inside the window (`main/live/LiveView.js`): typing, comments, suggestions and compiling are Overleaf's. That page reaches only its own server and has no access to the app. **Offline** the local editor takes over with the same file (`main/live/ModeSwitch.js`), and back again once the server answers and nobody is typing.

- What the page showed goes to the folder at once. The hidden page stays alive and sends its rest by itself; the folder syncs only after the server has exactly that text, or after the page was destroyed. Otherwise the same words would arrive twice.
- Documents are known by the server's ids (`PAGE_HOOK`, `PAGE_TREE`), because the page's store may already name the next document while the editor still shows the last one. This uses `window.overleaf.unstable.store` and `doc:after-opened`; checked with Overleaf 6.4.2. If an update breaks it, the live editor works on, but the app cannot take over its last words.

The folder `~/Overleaf/<name>/` is kept in sync in both modes (`main/sync/AutoSync.js`): after a pause of 3 s in typing (at the latest after 20 s), when the server has a new version (asked every 10 s, every 60 s in the background), and when the server can be reached again. After the first look only documents that the history names as edited are read again (`main/sync/ServerView.js`), and a change counts as sent only when it can be read on the server.

Automatic syncs never ask. Conflicts and deletions wait until the state in the toolbar is clicked; other files go on syncing. The choice between both versions covers only the places in question.

- `main/sync/merge.js` decides per file from three versions: last common one, Mac, server. Changes in different places are merged (`merge3` in `main/util/lineDiff.js`, no git needed); otherwise the app asks.
- Existing documents are changed with `edit_file` only. It fails when the text has moved on, and the sync then starts another round. `write_file` would undo what others typed meanwhile, so the server is looked at again right before it creates a file.
- `.overleaf-sync/` in the folder holds the server it belongs to (`state.json`), the common version (`base/`) and everything a sync replaced (`backup/`).
- TeX runs in a macOS sandbox (`main/project/sandbox.js`), because a `.tex` file can start commands: no network, no other apps, writing only in the project. It reads the project, the TeX installation and its fonts, but nothing else of the home folder. So shared `.bib` or `.sty` files have to be in the project or in `~/Library/texmf`. Programs and settings outside the home folder stay readable.
- What TeX may read, a document can copy into its PDF or into a file of the project, and with that to its co-authors. That includes your own `~/.latexmkrc`: keep no passwords in it. A hard link that you put into a project yourself is readable, too.
- **Symbol palette** (`components/symbol-palette.tsx`, `symbols.json`): Overleaf's Community Edition has the button, the pane and the styles, but not the palette. `test/symbols.test.js` lets TeX set every symbol.
- **Versions** of each folder are kept on this Mac (`main/project/History.js`, in the app's settings folder under `history/`) and shown in Overleaf's own history view: compare, name, bring back a file or everything. A version is taken 20 seconds after the last change, at the latest every 3 minutes. Older ones are thinned out to one per 10 minutes, hour and day; named ones stay. Files over 25 MB are not kept.
- A `latexmkrc` in a project is a program. It runs only after a yes to exactly its text, and in the same sandbox.
- Links that lead out of a project are not shown.
- Only `https` addresses are accepted, except for a server on the same Mac.
- `LOCALLEAF_PROJECTS_DIR` points the app to another folder for tests: `node test/fakeOverleaf.js` is a stand-in server, `test/app.e2e.js` a walkthrough of the built app, `test/stress.js` and `test/stressSwitch.js` random work with a bad connection.

## The tools

The button "AI & Tools" opens a panel beside the editor. Its first tab has the tools of `overleaf-mcp` as buttons: check and complete references, Zotero, submission check, LaTeX mistakes, word count, named versions, a PDF with the changes, Word export, open comments (`main/tools/`). The app calls them itself with the key it has; no AI is involved. Only what the server offers is shown. `present.js` turns the answers into lists; a place in them opens that line, in the live editor through Overleaf's file tree (`LiveView.goTo`).

## The AI tab

The second tab works with an AI tool that the user has installed: Claude Code, Codex, Gemini CLI or OpenCode (`main/ai/`). The program runs unchanged in the folder of the project, with the account it knows itself; the app passes on none of its own keys and hides its own environment variables. What the tool changes in the folder is synced like everything else and shows up in the live editor after about ten seconds.

Codex has a chat (`main/ai/chat/`, through `codex app-server`): answers, a card for each change with "Undo", and a question before every command that leaves its sandbox. While the live editor is open, its changes go to the server as suggestions (`track_changes` of `edit_file`) if the box below the text field is ticked. Every tool can also be used in a terminal (xterm.js with node-pty, whose ready-made programs are in the app for both kinds of Mac).

Claude Code runs in the terminal. There is a chat for it too, but Anthropic does not allow other products to offer a front end of their own for a Claude subscription without its approval (https://code.claude.com/docs/en/agent-sdk/overview), so it is off. For your own use it can be switched on with `"claudeChat": true` in the app's `settings.json`.

The tools are not in the sandbox of TeX. Texts of co-authors can contain orders to them, so Claude Code and Codex start with options that make them ask before they run a command, whatever the user's own settings say (`main/ai/tools.js`, `engines.js`), and the chat tells them to treat the files as material. Codex may read the whole Mac without asking, Claude Code may not. Gemini CLI and OpenCode follow their own rules.

## What was removed from Overleaf

Sign-up and login, the project dashboard, sharing and link sharing, collaborators and their cursors, chat, comments and track changes, project copy/templates/submission, Dropbox, GitHub and git-bridge integration, reference manager integrations, linked files from URLs or other projects, subscriptions and upgrade prompts, analytics and error reporting, the Python runner, AI features, admin pages.

Kept: the source and visual editors, autocomplete (commands, `\ref`, `\cite`, packages), spell check, file tree with upload/drag and drop, file outline, project-wide search, the PDF viewer, log viewer with hints, SyncTeX, word count, symbol palette, keybindings (Vim/Emacs), themes, the detached PDF window, all interface translations.

## How it works

```
build.sh, install.sh                 entry points
desktop/
  main/                              Electron main process = the local backend
    main.js, DesktopApp.js, Menu.js    windows, menus, localleaf:// protocol
    server/                            the HTTP API the editor calls + page HTML
    project/                           one opened folder:
      ProjectTree.js                     folder <-> Overleaf file tree, watcher
      Documents.js                       joinDoc / OT updates <-> files on disk
      Compiler.js, Synctex.js            latexmk and synctex from your TeX
      Snapshot.js, Metadata.js           data for search, word count, autocomplete
  preload/preload.js                 the only bridge between page and backend
  shims/socket.io.js                 stands in for the socket.io client
  scripts/                           staging and packaging
  test/                              tests of the backend (node --test)
services/web/modules/desktop/        the front-end side, an Overleaf "module"
  webpack.config.desktop.js            builds only the editor pages
  settings.desktop.js                  module slots used by the desktop app
  replacements.js                      upstream modules swapped at build time
  frontend/js/                         start page, desktop components, replacements
```

Overleaf's editor expects a web server, a websocket service, a document updater, a compile service and two databases. Here one process plays all of them for a single user:

- Pages and assets are served from the app bundle through a private `localleaf://` scheme. All `http(s)`/`ws(s)` requests are blocked, so the app cannot talk to the network even by accident.
- The editor's configuration is rendered into the page as `<meta>` tags, as Overleaf's web service does (`main/server/html.js`).
- The editor believes it has a socket.io connection. `shims/socket.io.js` forwards its events over Electron IPC to `ProjectSession`, which answers `joinProject`, `joinDoc` and `applyOtUpdate` and pushes file-tree events.
- Documents use the same operational-transformation text type as Overleaf's
  document-updater (`services/document-updater/app/js/sharejs/types/text.js`, reused unchanged). Every applied update is written to the file at once. A change made on disk by another program becomes an OT update for the editor.
- The file tree is a mirror of the folder, kept current with a recursive file watcher. Ids are derived from paths, so "last opened file" and layout survive restarts.
- Compiling runs `latexmk` with the same flags as Overleaf's CLSI service (`-synctex=1 -interaction=batchmode -f`, compiler flag) in the folder of the compiled file, with `-auxdir=build -outdir=build`. Each build's PDF and log are copied to a per-build cache so the viewer never reads a half-written file.

Only three kinds of change touch upstream code, all at build time and all listed in `services/web/modules/desktop/`: module slots (Overleaf's own extension mechanism), a short table of replaced modules (`replacements.js`; the build fails if a replaced file disappears upstream), and a few CSS rules. No upstream source file is edited (only `.gitignore` gains a few lines, and the top-level `README.md` is Onleaf's), which keeps merges from upstream simple.

### Following Overleaf

`desktop/upstream.json` records the Overleaf commit Onleaf is based on and every Overleaf file it replaces, reuses, has ported logic from or relies on. `desktop/scripts/check-upstream.js` verifies that Onleaf still fits the checked-out Overleaf (`build.sh` runs it) and can report what changed in a newer one; `desktop/scripts/update-from-overleaf.sh` merges a newer Overleaf. See [UPGRADING.md](UPGRADING.md).

### Working on it

```sh
# backend tests (plain Node; the compile test needs TeX on the PATH)
cd desktop && npm test

# run from source against a development build of the editor
LOCALLEAF_DEV=1 yarn workspace @overleaf/web exec webpack \
  --config modules/desktop/webpack.config.desktop.js
cd desktop && LOCALLEAF_DEBUG=1 npx electron . path/to/folder
```

`LOCALLEAF_DEBUG=1` logs requests and socket events the backend does not handle; `LOCALLEAF_USER_DATA=<dir>` uses a separate settings folder.

## Limitations

- Files must be UTF-8 to be edited. Files in other encodings (Latin-1, GBK) are listed and previewed but opened read-only as plain files.
- Text files larger than 2 MB are treated as read-only files.
- Characters outside the Basic Multilingual Plane (emoji) typed in the editor are replaced, as on overleaf.com; existing ones in a file are preserved.
- Very large folders (more than 20 000 entries) are only partly shown: open the project folder, not a parent of it.
- The build folder is always `build/` next to the compiled file; it cannot be renamed, and a folder of your own called `build` is hidden from the file tree too.
- Files left next to the sources by earlier versions of the app or by `latexmk` in a terminal (`main.aux`, `main.pdf`, …) are shown in the file tree; delete them once.
- Only macOS is packaged. The code has no macOS-only parts in the editor or backend, but other platforms are not built or tested by `build.sh`.

## License

Like Overleaf, this code is licensed under the GNU Affero General Public License v3 (see `LICENSE` in the repository root).

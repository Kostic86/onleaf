<h1 align="center">
  <img src="desktop/resources/icon.png" alt="" width="128"><br>
  Onleaf
</h1>

<p align="center">
  Overleaf on your Mac. Live with your co-authors, and it keeps going when the internet does not.
</p>

<p align="center">
  <a href="https://onleaf.rky.sh">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#what-your-server-needs">Your server</a> ·
  <a href="desktop/README.md">Detailed guide</a>
</p>

<p align="center">
  <img src="desktop/resources/screenshot.png" alt="Onleaf with the file tree, the LaTeX source, the compiled PDF and the AI panel" width="820">
</p>

Onleaf connects to **your own Overleaf server**, such as a Community Edition. It does not work with overleaf.com.

- **Online** you write in the real Overleaf editor of your server: live, with comments and tracked changes.
- **Offline** the app switches to an editor on your Mac, with the same text in the same place, and compiles with your own TeX.
- **Back online** it syncs by itself. Changes in different places are merged. If two people changed the same words, it asks you.
- **Tools** check references, count words, check a submission, import from Word and export to Word, without any AI.
- **AI, if you want it:** chat with Codex beside your paper, or run Claude Code, Gemini CLI or OpenCode in a terminal there. They run with your own account. Changes can arrive as suggestions.

Your papers are plain files in `~/Overleaf`. Nothing passes through a server of this project.

> Onleaf is an independent project. It is **not affiliated with, endorsed by or supported by Overleaf**. Please do not send questions or bug reports about Onleaf to Overleaf.

## Install

Onleaf needs macOS 13 or later.

1. Download the `.dmg` from the [releases](https://github.com/Kostic86/onleaf/releases) and drag Onleaf to Applications.
2. Open it. macOS blocks the first start, because the app is not signed with an Apple developer account. Choose _Done_, then open _System Settings ▸ Privacy & Security_ and click _Open Anyway_.
3. Enter the address of your Overleaf server and sign in on its own login page.
4. When macOS asks for the keychain, enter the password of your Mac and choose _Always Allow_. It asks once after every update.

To compile offline you need TeX, for example [MacTeX](https://tug.org/mactex/).

You can also build it yourself:

```sh
git clone https://github.com/Kostic86/onleaf.git
cd onleaf
./build.sh      # builds desktop/dist/Onleaf.app from source
./install.sh    # copies it to /Applications
```

## What your server needs

Working offline and the tools need [overleaf-mcp](https://github.com/Kostic86/overleaf-mcp) on the server. Without it, projects open online only. Tested with Overleaf Community Edition 6.4.2.

## Good to know about AI

Co-authors and strangers write the texts that an AI tool reads, and a text can contain instructions to it. That is why the chat asks before it runs a command or changes something in Overleaf. _Allow everything in this chat_ switches these questions off: use it only for papers you trust. The AI tool is a program on your Mac with your rights; it does not run in a sandbox of this app.

LaTeX does: offline compiling has no network and sees only the project and TeX.

## Where it comes from

Onleaf is built on other people's work:

- [Overleaf Community Edition](https://github.com/overleaf/overleaf) by the Overleaf team and its contributors: the editor itself.
- [LocalLeaf](https://github.com/HaiXuan-Lin/LocalLeaf) by H.X. Lin, which turned that editor into an offline Mac app. Onleaf is a fork of it.

Onleaf adds the live editor, the sync, the tools and the AI panel. Most of this was written with AI coding tools and then tested. A second pair of eyes is welcome.

## License

Onleaf is free software under the same license as Overleaf and LocalLeaf, the [GNU Affero General Public License, version 3](LICENSE). It comes with no warranty. If you distribute a build of Onleaf, the license requires you to make the corresponding source code available under the same terms.

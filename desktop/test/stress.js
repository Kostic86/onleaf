"use strict";
// Random typing on both sides with a server that drops, delays and loses
// answers: no word may vanish or appear twice. Not part of `npm test`:
//   node test/stress.js [first seed] [milliseconds] [last seed]     V=1 prints every step
const D = require("node:path").join(__dirname, "..") + "/";
const fs = require("fs"),
  os = require("os"),
  P = require("path");
const { FakeOverleaf, PROJECT_ID, KEY } = require(D + "test/fakeOverleaf"),
  { OverleafClient } = require(D + "main/sync/OverleafClient"),
  { ProjectSync } = require(D + "main/sync/ProjectSync"),
  { ServerView } = require(D + "main/sync/ServerView");
(async () => {
  let runs = 0,
    conf = 0,
    bad = 0;
  const T = Date.now();
  for (
    let seed = +(process.argv[2] || 1);
    Date.now() - T < +(process.argv[3] || 40000) &&
    seed < +(process.argv[4] || 1e6);
    seed++
  ) {
    let x = seed * 7919;
    const R = (n) => (x = (x * 48271) % 2147483647) % n;
    const lines = Array.from({ length: 14 }, (_, i) =>
      i % 2 ? "" : "Absatz " + i,
    );
    const s = await new FakeOverleaf({
      "m.tex": lines.join("\n") + "\n",
    }).start();
    const dir = fs.mkdtempSync(os.tmpdir() + "/z-"),
      f = dir + "/m.tex";
    ProjectSync.link(dir, { id: PROJECT_ID, name: "x" });
    const c = new OverleafClient({
        serverUrl: s.url,
        key: KEY,
        wait: async () => {},
      }),
      view = new ServerView(c, PROJECT_ID);
    let asked = 0;
    const mk = () =>
      new ProjectSync({
        rootPath: dir,
        client: c,
        view,
        resolveConflict: async () => (asked++, "skip"),
        confirmDelete: async () => "later",
      });
    await mk().sync();
    const words = [];
    let n = 0;
    const berta = () => {
        const w = "K" + n++;
        words.push(w);
        const l = fs.readFileSync(f, "utf8").split("\n"),
          i = R(3) * 2;
        l[i] += " " + w;
        fs.writeFileSync(f, l.join("\n"));
      },
      clara = () => {
        const w = "C" + n++;
        words.push(w);
        const l = s.text("m.tex").split("\n"),
          i = 8 + R(3) * 2;
        l[i] += " " + w;
        s.set("m.tex", l.join("\n"));
      };
    const orig0 = s.tool.bind(s);
    const short = (t) =>
      t
        .split("\n")
        .filter(Boolean)
        .map((l) => l.replace("Absatz ", ""))
        .join("|");
    const orig = process.env.V
      ? (n, a) => {
          const o = orig0(n, a);
          if (/edit|read_file|zip/.test(n) || n === "list_history")
            console.log(
              "  ",
              n,
              n === "read_file"
                ? short(o.split("\n\n").slice(1).join("\n\n"))
                : n === "edit_file"
                  ? JSON.stringify(a.edits.map((e) => [e.old_text, e.new_text]))
                  : n === "list_history"
                    ? o.slice(0, 40).split(",")[1]
                    : "",
              "| Server",
              short(s.text("m.tex")),
              "| Mac",
              short(fs.readFileSync(f, "utf8")),
            );
          return o;
        }
      : orig0;
    let chaos = true;
    s.tool = (name, a) => {
      if (chaos) {
        const r = R(30);
        if (r === 0) berta();
        if (r === 1) clara();
        if (name === "edit_file" && r === 2) throw Error("502");
        if (r === 3) throw Error("DROP");
        if (name === "edit_file" && r === 4) return "Applied";
        if (name === "edit_file" && r < 9) {
          s.lag = R(3);
          s.oldReads = R(3);
        }
        const o = orig(name, a);
        if (r === 10) throw Error("DROP");
        return o;
      }
      return orig(name, a);
    };
    for (let k = 0; k < 6; k++) {
      if (R(2)) berta();
      if (R(2)) clara();
      await mk()
        .sync()
        .catch(() => {});
    }
    chaos = false;
    s.lag = s.oldReads = 0;
    for (let k = 0; k < 3; k++) await mk().sync();
    const a = s.text("m.tex"),
      b = fs.readFileSync(f, "utf8");
    runs++;
    if (asked) conf++;
    const lost = words.filter(
        (w) => !(asked ? a + b : a).match(new RegExp(w + "\\b")),
      ),
      dbl = words.filter(
        (w) => (a.match(new RegExp(w + "\\b", "g")) || []).length > 1,
      );
    if (lost.length || dbl.length || (!asked && a !== b)) {
      bad++;
      if (bad < 4)
        console.log("seed", seed, { lost, dbl, asked, gleich: a === b });
    }
    s.stop();
    fs.rmSync(dir, { recursive: true });
  }
  console.log({ runs, mitKonflikt: conf, fehlerhaft: bad });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

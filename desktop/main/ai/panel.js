"use strict";
/* The page of the AI panel: choose a tool, then its terminal. */
/* global Terminal, FitAddon, ai, element, $ */
const dark = matchMedia("(prefers-color-scheme: dark)");
const theme = () =>
  dark.matches
    ? { background: "#1b222c", foreground: "#ffffff", cursor: "#ffffff" }
    : {
        background: "#ffffff",
        foreground: "#1b222c",
        cursor: "#1b222c",
        selectionBackground: "#b9d6fb",
      };

const terminal = new Terminal({
  fontFamily: "Menlo, monospace",
  fontSize: 12,
  theme: theme(),
  // A program for a dark terminal stays readable on a light one.
  minimumContrastRatio: 4.5,
  macOptionIsMeta: false,
});
const fit = new FitAddon.FitAddon();
terminal.loadAddon(fit);
terminal.open($("terminal"));
dark.addEventListener("change", () => (terminal.options.theme = theme()));

terminal.onData((data) => ai.input(data));
terminal.onResize(({ cols, rows }) => ai.size(cols, rows));
ai.onData((data) => terminal.write(data));
new ResizeObserver(() => {
  if ($("terminal").offsetWidth > 0) fit.fit();
}).observe($("terminal"));

let state;
let tab = "tools";
let current = null; // the tool that is open

/** The terminal stays as it is while the other tab is shown. */
function showTab(name) {
  tab = name;
  for (const one of ["tools", "ai"]) {
    $(one).hidden = one !== name;
    $(`tab-${one}`).setAttribute("aria-selected", String(one === name));
  }
  const running = !$("terminal").hidden || !$("chat").hidden;
  $("other").hidden = name !== "ai" || !running;
  $("view").hidden = $("other").hidden || !current?.chat;
  $("view").textContent = state.texts[$("chat").hidden ? "chat" : "terminal"];
  if (name === "ai" && !$("terminal").hidden) {
    fit.fit();
    terminal.focus();
  }
}

function choose(...notes) {
  $("terminal").hidden = $("chat").hidden = true;
  $("other").hidden = $("view").hidden = true;
  current = null;
  const { texts, tools } = state;
  const main = $("chooser");
  main.hidden = false;
  main.replaceChildren(...notes.map((note) => element("p", note)));
  if (tools.length === 0) {
    main.append(
      element("p", texts.none),
      element("p", texts["none-detail"], "soft"),
    );
    const again = element("button", texts["again-ai"]);
    again.onclick = () => void begin();
    main.append(again);
    return;
  }
  main.append(element("p", texts.choose));
  for (const tool of tools) {
    const button = element("button", tool.name);
    button.onclick = () => void start(tool);
    main.append(button);
  }
  main.append(
    element("p", texts.about, "soft"),
    element("p", texts.warning, "soft"),
  );
}

/** As a chat where there is one, else in the terminal. */
async function start(tool, inTerminal = false) {
  current = tool;
  $("chooser").hidden = true;
  const asChat = tool.chat && !inTerminal;
  $("chat").hidden = !asChat;
  $("terminal").hidden = asChat;
  if (asChat) await window.openChat(tool);
  else {
    terminal.reset();
    fit.fit();
    ai.size(terminal.cols, terminal.rows);
    const error = await ai.start(tool.id);
    if (error) return choose(`${state.texts.failed} ${error}`);
  }
  showTab(tab); // the tool may have been started before the tab was left
}

/** From the tab with the tools: let the AI deal with what was found. */
window.askAi = async (text) => {
  showTab("ai");
  if (!current?.chat || $("chat").hidden) {
    const able = state.tools.filter((tool) => tool.chat);
    const tool = able.find(({ id }) => id === state.last) ?? able[0];
    await start(tool);
  }
  window.prefill(text);
};

async function begin() {
  state = window.panelState = await ai.state();
  $("other").textContent = state.texts.other;
  $("hide").setAttribute("aria-label", state.texts.hide);
  $("hide").title = state.texts.hide;
  choose();
}

ai.onEnded(() => choose(state.texts.ended));
$("other").onclick = () => {
  ai.stop();
  void begin();
};
$("view").onclick = () => void start(current, !$("chat").hidden);
$("hide").onclick = () => ai.hide();
window.addEventListener("focus", () => {
  if (tab === "ai" && !$("terminal").hidden) terminal.focus();
});
$("edge").onpointerdown = (event) => {
  $("edge").setPointerCapture(event.pointerId);
  let last = event.screenX;
  $("edge").onpointermove = ({ screenX }) => {
    if (screenX !== last) ai.widen(last - screenX);
    last = screenX;
  };
  $("edge").onpointerup = () => ($("edge").onpointermove = null);
};
for (const one of ["tools", "ai"]) {
  $(`tab-${one}`).onclick = () => showTab(one);
}
void begin().then(() => {
  $("tab-tools").textContent = state.texts.tools;
  $("tab-ai").textContent = state.texts.ai;
  showTab("tools");
  void window.showTools();
});

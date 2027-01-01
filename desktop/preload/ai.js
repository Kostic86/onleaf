"use strict";
/* Runs before the page of the AI panel: all that page can do. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ai", {
  state: () => ipcRenderer.invoke("ai:state"),
  start: (id) => ipcRenderer.invoke("ai:start", id),
  input: (data) => ipcRenderer.send("ai:input", data),
  size: (cols, rows) => ipcRenderer.send("ai:size", cols, rows),
  stop: () => ipcRenderer.send("ai:stop"),
  startChat: (id) => ipcRenderer.invoke("chat:start", id),
  selection: () => ipcRenderer.invoke("chat:selection"),
  send: (text, selection) => ipcRenderer.send("chat:send", text, selection),
  answer: (id, allowed) => ipcRenderer.send("chat:answer", id, allowed),
  allowAll: (on) => ipcRenderer.send("chat:allow-all", on),
  interrupt: () => ipcRenderer.send("chat:interrupt"),
  undo: (id) => ipcRenderer.invoke("chat:undo", id),
  show: (path, text) => ipcRenderer.invoke("chat:show", path, text),
  suggest: (on) => ipcRenderer.send("chat:suggest", on),
  onChat: (handler) =>
    ipcRenderer.on("chat:event", (_event, event) => handler(event)),
  tools: () => ipcRenderer.invoke("tools:list"),
  choices: (what) => ipcRenderer.invoke("tools:choices", what),
  runTool: (name, value) => ipcRenderer.invoke("tools:run", name, value),
  importWord: () => ipcRenderer.invoke("tools:import"),
  addWork: (work) => ipcRenderer.invoke("tools:add", work),
  save: (file) => ipcRenderer.invoke("tools:save", file),
  jump: (path, line) => ipcRenderer.invoke("tools:jump", path, line),
  hide: () => ipcRenderer.send("ai:hide"),
  widen: (by) => ipcRenderer.send("ai:widen", by),
  onData: (handler) =>
    ipcRenderer.on("ai:data", (_event, data) => handler(data)),
  onEnded: (handler) => ipcRenderer.on("ai:ended", () => handler()),
});

// 设置窗口的 preload：只暴露下面这几个 IPC 调用，renderer 不碰 node / 文件系统。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("relayDesktop", {
  getState: () => ipcRenderer.invoke("state:get"),
  saveConfig: (cfg) => ipcRenderer.invoke("config:save", cfg),
  start: () => ipcRenderer.invoke("relay:start"),
  stop: () => ipcRenderer.invoke("relay:stop"),
  restart: () => ipcRenderer.invoke("relay:restart"),
  reauth: () => ipcRenderer.invoke("relay:reauth"),
  copyUrl: () => ipcRenderer.invoke("relay:copyUrl"),
  copyPairCode: () => ipcRenderer.invoke("relay:copyPairCode"),
  openLog: () => ipcRenderer.invoke("relay:openLog"),
  setAutostart: (enabled) => ipcRenderer.invoke("autostart:set", enabled),
  setLocale: (pref) => ipcRenderer.invoke("locale:set", pref),
  setTheme: (pref) => ipcRenderer.invoke("theme:set", pref),
  onStateChanged: (cb) => ipcRenderer.on("state:changed", () => cb()),
});

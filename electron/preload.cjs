const { contextBridge, ipcRenderer } = require("electron");
// Errors lose their custom fields (code, detail) when thrown across the context bridge, so results
// cross as plain { ok, data | error, code, detail } objects and src/lib/api.ts turns them back into errors.
contextBridge.exposeInMainWorld("azimuthIpc", {
  invoke: (name, arg) => ipcRenderer.invoke(name, arg),
  openExternal: (url) => ipcRenderer.invoke("openExternal", url),
  platform: process.platform,
  demo: process.argv.includes("--azimuth-demo"),
  setZoom: (z) => ipcRenderer.invoke("zoom.set", z),
  onZoom: (cb) => {
    const listener = (_e, z) => typeof z === "number" && cb(z);
    ipcRenderer.on("zoom", listener);
    return () => ipcRenderer.removeListener("zoom", listener);
  },
  onCostStatus: (cb) => {
    const listener = (_e, s) => s && typeof s === "object" && cb(s);
    ipcRenderer.on("cost-status", listener);
    return () => ipcRenderer.removeListener("cost-status", listener);
  },
  onNav: (cb) => {
    const listener = (_e, cmd) => (cmd === "back" || cmd === "forward") && cb(cmd);
    ipcRenderer.on("nav", listener);
    return () => ipcRenderer.removeListener("nav", listener);
  },
});

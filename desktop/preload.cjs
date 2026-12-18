/**
 * THE ONLY DOOR BETWEEN THE PAGE AND THE MACHINE.
 *
 * With `sandbox: true` a preload is CommonJS and may use only Electron's own
 * APIs, which is why this file is `.cjs` while everything else here is a module.
 *
 * What is exposed is a CLOSED LIST of six functions, and that is the whole
 * security boundary of this app. The renderer gets no `require`, no `ipcRenderer`
 * and no channel names: it cannot invoke a channel this file does not name, so
 * adding a capability means editing this file, which is exactly where someone
 * should have to think about it.
 *
 * `onEvent` hands the callback the message only — never the Electron event,
 * whose `sender` would let page code reach back into the window it came from.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lampcode", {
  /** Opens the folder picker. Returns `{ ok, projectDir }` or `{ ok: false, … }`. */
  chooseProject: () => ipcRenderer.invoke("lampcode:choose-project"),

  /** Starts the engine in a folder. `{ projectDir, driver }`. */
  start: (request) => ipcRenderer.invoke("lampcode:start", request),

  /** Sends one command. It is re-checked in the main process before it travels. */
  send: (command) => ipcRenderer.invoke("lampcode:send", command),

  /** Asks the engine to finish what it is doing and stop. */
  stop: () => ipcRenderer.invoke("lampcode:stop"),

  /**
   * Opens the preview in the user's real browser. Takes NO argument: the main
   * process opens the URL the engine reported, which the page cannot choose.
   */
  openPreview: () => ipcRenderer.invoke("lampcode:open-preview"),

  /** Where we are and what is running. */
  describe: () => ipcRenderer.invoke("lampcode:describe"),

  /**
   * Frames, problems, engine stderr and the engine exiting.
   * @param {(message: object) => void} handler
   */
  onEvent: (handler) => {
    ipcRenderer.on("lampcode:event", (_event, message) => handler(message));
  },
});

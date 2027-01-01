import { app } from "electron";
import { basename } from "node:path";

// Electron 37 infers isPackaged from the Windows exe name. Only the default
// Electron loader sets defaultApp when it loads a local project from argv.
const namedDevRuntime = process.platform === "win32"
  && process.defaultApp === true
  && basename(process.execPath).toLowerCase() === "petomoko.exe";

export const isPackagedApp = app.isPackaged && !namedDevRuntime;

const path = require("node:path");
const { app } = require("electron");

const userData = process.env.PENGUIN_AGENT_UI_USER_DATA;
const outputRoot = path.resolve(process.cwd(), "out");
const relative = userData ? path.relative(outputRoot, path.resolve(userData)) : "..";
if (!userData || !path.isAbsolute(userData) || relative.startsWith("..") || path.isAbsolute(relative) || !/^agent-settings-ui-[0-9]+-[a-f0-9]+\\user-data$/i.test(relative)) {
  throw new Error("Isolated Agent UI data directory is required");
}
app.setPath("userData", userData);
app.commandLine.appendSwitch("disable-gpu");
delete process.env.ELECTRON_RENDERER_URL;
require("../../out/main/main.js");

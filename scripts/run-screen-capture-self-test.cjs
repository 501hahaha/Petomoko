const path = require("node:path");
const Module = require("node:module");

const originalLoad = Module._load;
const electronStub = { screen: {}, desktopCapturer: {} };
Module._load = function (request, parent, isMain) {
  if (request === "electron") return electronStub;
  return originalLoad.call(this, request, parent, isMain);
};

const testPath = path.resolve(process.cwd(), "out/screen-capture-self-test/src/main/media/tests/ScreenCaptureTest.js");
try {
  const { runScreenCaptureSelfTest } = require(testPath);
  Promise.resolve(runScreenCaptureSelfTest()).then(() => {
    console.log("Screen capture and display topology production fixture tests passed");
  }).catch(() => {
    console.error("Screen capture and display topology fixture tests failed");
    process.exitCode = 1;
  }).finally(() => { Module._load = originalLoad; });
} catch {
  Module._load = originalLoad;
  console.error("Screen capture and display topology fixture tests failed to start");
  process.exitCode = 1;
}

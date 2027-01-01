const { runQQInboundSelfTest } = require("../out/qq-inbound-self-test/src/main/channels/tests/QQChannelAdapterTest.js");

try {
  runQQInboundSelfTest();
  console.log("QQ inbound self-test passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}

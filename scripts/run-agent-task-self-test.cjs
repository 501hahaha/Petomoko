const { runAgentTaskLifecycleSelfTest } = require("../out/agent-task-self-test/src/main/pet/tests/AgentTaskLifecycleTest.js");

runAgentTaskLifecycleSelfTest()
  .then(() => {
    console.log("Agent task lifecycle self-test passed");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const hookScript = fileURLToPath(new URL("./claude-agent-hook.mjs", import.meta.url));
const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\penguin-hook-fixture-${randomUUID()}` : join(tmpdir(), `penguin-hook-fixture-${randomUUID()}.sock`);
const server = createServer(); const events = []; let connections = 0;
server.on("connection", (socket) => { connections++; let buf="", auth=false; socket.on("data", (chunk) => { buf += chunk.toString(); for (;;) { const i=buf.indexOf("\n"); if(i<0) break; const row=buf.slice(0,i); buf=buf.slice(i+1); const data=JSON.parse(row); if(!auth){ assert.deepEqual(data,{type:"auth",token:"fixture-secret"}); auth=true; socket.write('{"ok":true,"authenticated":true}\n'); } else { events.push(data); socket.write('{"ok":true}\n'); } } }); });
server.listen(endpoint); await once(server,"listening");
async function invoke(name, managed = false) {
  const child = spawn(process.execPath, [hookScript], {
    env: {
      ...process.env,
      PENGUIN_AGENT_BRIDGE_ENDPOINT: endpoint,
      PENGUIN_AGENT_BRIDGE_TOKEN: "fixture-secret",
      PENGUIN_AGENT_SURFACE: "cli",
      PENGUIN_MANAGED_AGENT_TURN: managed ? "1" : "0",
    },
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({
    hook_event_name: name,
    session_id: "fixture-session",
    agent_id: "fixture-agent",
    cwd: "PRIVATE_PATH",
    agent_transcript_path: "PRIVATE_TRANSCRIPT",
    message: "PRIVATE_BODY",
  }));
  const [code] = await once(child, "exit");
  assert.equal(code, 0, `${name}: ${stderr}`);
}

try {
  await invoke("Stop");
  const root = events.at(-1);
  assert.equal(root.isSubagent, false);
  assert.equal(root.lifecycle, "completed");
  await invoke("SubagentStart");
  const start = events.at(-1);
  await invoke("SubagentStop");
  const stop = events.at(-1);
  assert.equal(start.isSubagent, true);
  assert.equal(start.lifecycle, "running");
  assert.equal(stop.isSubagent, true);
  assert.equal(stop.lifecycle, "completed");
  assert.equal(start.taskId, stop.taskId);
  assert.notEqual(start.eventId, stop.eventId);
  const priorConnections = connections;
  await invoke("TaskCompleted");
  await invoke("Stop", true);
  assert.equal(connections, priorConnections, "desktop-pet-managed turns do not reenter the external event bridge");
  const text = JSON.stringify(events);
  for (const privateValue of ["PRIVATE_PATH", "PRIVATE_TRANSCRIPT", "PRIVATE_BODY", "fixture-secret"]) {
    assert.equal(text.includes(privateValue), false);
  }
  console.log("claude hook fixture passed");
} finally {
  server.close();
}

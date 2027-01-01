import assert from "node:assert/strict";
import type { ModelProviderChatRequest, ModelProviderClient } from "../../runtime/types";
import { ZeroTokenRequestQueue } from "../ZeroTokenRequestQueue";
import { ZeroTokenApiServer } from "../api/ZeroTokenApiServer";
import { runZeroTokenApiTest } from "./ZeroTokenApiTest";

class LocalFixtureProvider implements ModelProviderClient {
  readonly id = "zerotoken" as const;
  readonly name = "Local contract fixture";
  active = 0;
  maxActive = 0;
  abortCalls = 0;
  private releaseHeld: (() => void) | null = null;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;

  async chatCompletion(request: ModelProviderChatRequest): Promise<string> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (request.messages.some((message) => message.content === "hold")) {
        await new Promise<void>((resolve) => {
          this.releaseHeld = resolve;
          this.heldTimer = setTimeout(resolve, 10_000);
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      request.onProgress?.("thinking", "OK");
      return "OK";
    } finally {
      if (this.heldTimer) clearTimeout(this.heldTimer);
      this.heldTimer = null;
      this.releaseHeld = null;
      this.active -= 1;
    }
  }

  async healthCheck(): Promise<{ login: boolean; available: boolean; latency: number }> {
    return { login: true, available: true, latency: 1 };
  }

  async abortGeneration(): Promise<boolean> {
    this.abortCalls += 1;
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    this.releaseHeld?.();
    return true;
  }
}

async function runQueueContract(): Promise<void> {
  const queue = new ZeroTokenRequestQueue();
  let active = 0;
  let maxActive = 0;
  const run = (value: number): Promise<number> => queue.enqueue(async (signal) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 20);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("fixture aborted"));
        }, { once: true });
      });
      return value;
    } finally {
      active -= 1;
    }
  }).promise;
  assert.deepEqual(await Promise.all([run(1), run(2)]), [1, 2]);
  assert.equal(maxActive, 1, "ZeroToken page operations must serialize");
}

export async function runZeroTokenAgentContractTest(): Promise<void> {
  await runQueueContract();
  const provider = new LocalFixtureProvider();
  const server = new ZeroTokenApiServer({
    host: "127.0.0.1",
    port: 0,
    provider,
  });
  try {
    const address = await server.start();
    assert.equal(address.host, "127.0.0.1");
    assert.ok(address.port > 0 && address.port !== 3456, "the fixture gateway must use an ephemeral local port");
    const result = await runZeroTokenApiTest({ baseURL: address.baseURL, timeoutMs: 10_000, log: () => undefined });
    assert.equal(result.success, true, `the real loopback API contract must pass against a deterministic provider (${result.error ?? "no API error detail"})`);
    assert.deepEqual(
      { health: result.health, models: result.models, chat: result.chat, stream: result.stream, auth: result.auth, cancel: result.cancel, concurrency: result.concurrency },
      { health: true, models: true, chat: true, stream: true, auth: true, cancel: true, concurrency: true },
    );
    assert.equal(provider.maxActive, 1, "gateway requests must remain serialized through its request queue");
  } finally {
    await server.stop();
  }
}

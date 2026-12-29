import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export async function assertMcpMode(client: Client, mode: "shared" | "direct") {
  const result = await client.callTool({ name: "status", arguments: {} });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  const { shared, reason } = result.structuredContent as {
    shared: false | { pid: number };
    reason?: string;
  };
  if (mode === "shared")
    assert.ok(shared && Number.isSafeInteger(shared.pid) && shared.pid > 0, reason);
  else {
    assert.equal(shared, false);
    assert.equal(reason, "--no-shared");
  }
}

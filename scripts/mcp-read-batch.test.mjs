import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";
import { handleMcpRequest } from "../packages/worker/src/mcp.ts";

const call = (id, name) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { tag: id } } });

test("only consecutive reads overlap, at most four at a time; response order is stable", async () => {
  const started = [];
  const gates = new Map();
  const hub = {
    async getAuthSecrets() {
      return { gatewayToken: "local-test-token", gatewayHeaderName: "Authorization" };
    },
    async executeRemoteTool(_name, { tag }) {
      started.push(tag);
      await new Promise((resolve) => gates.set(tag, resolve));
      if (tag === 2) throw new Error("read failed");
      return { tag };
    }
  };
  const batch = [1, 2, 3, 4, 5].map((id) => call(id, "read_file"));
  batch.push(call(6, "write_file"), call(7, "list_dir"));
  const pending = handleMcpRequest(new Request("https://example.test/mcp/device", {
    method: "POST",
    headers: { Authorization: "Bearer local-test-token", "Content-Type": "application/json", "Mcp-Session-Id": "session" },
    body: JSON.stringify(batch)
  }), hub, {}, {}, "device");
  const waitForStarts = async (count) => {
    for (let attempts = 0; attempts < 100 && started.length < count; attempts++) await tick();
    assert.equal(started.length, count);
  };
  await waitForStarts(4);
  gates.get(4)(); gates.get(3)(); gates.get(2)();
  await tick();
  assert.deepEqual(started, [1, 2, 3, 4]);
  gates.get(1)();
  await waitForStarts(5);
  gates.get(5)();
  await waitForStarts(6);
  gates.get(6)();
  await waitForStarts(7);
  gates.get(7)();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Mcp-Session-Id"), "session");
  const data = await response.json();
  assert.deepEqual(data.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(data[1].result.isError, true);
});

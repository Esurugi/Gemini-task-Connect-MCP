import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createSecurityPolicy } from "./security.js";
import { handleToolRequest } from "./tools.js";

const request = (tool: string, args: Record<string, unknown>) => ({
  type: "tool_request" as const, requestId: tool, tool, args, workspaces: [], commandTimeoutMs: 5000
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-grep-")));
  const tree = path.join(root, "tree");
  const leasesDir = path.join(root, "leases");
  fs.mkdirSync(tree);
  fs.mkdirSync(leasesDir);
  const big = path.join(tree, "a.txt");
  const small = path.join(tree, "b.txt");
  fs.writeFileSync(big, "hIt first\r\n" + "sample data\n".repeat(20_000) + "HIT last\n");
  fs.writeFileSync(small, "hit small\n");
  return { root, tree, leasesDir, big, small,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

it("overlaps two large grep reads with a small read and preserves the search results", async (t) => {
  const f = fixture();
  const read = fs.read;
  let pending = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mocked = t.mock.method(fs, "read", ((
    fd: number, buffer: Buffer, offset: number, length: number, position: number,
    callback: (err: NodeJS.ErrnoException | null, bytesRead: number, buffer: Buffer) => void
  ) => {
    peak = Math.max(peak, ++pending);
    void gate.then(() => { read(fd, buffer, offset, length, position, (err, count, data) => {
      pending--;
      callback(err, count, data);
    }); });
  }) as typeof fs.read);
  try {
    const policy = createSecurityPolicy({ readOnlyRoots: [f.tree], leasesDir: f.leasesDir });
    const first = handleToolRequest(request("grep_search", {
      path: f.tree, query: "^hit", is_regex: true, case_sensitive: false, max_results: 2
    }), policy);
    const second = handleToolRequest(request("grep_search", {
      path: f.big, query: "last", max_results: 1
    }), policy);
    try {
      for (let turn = 0; turn < 8 && peak < 2; turn++) await setImmediate();
      const small = await handleToolRequest(request("read_file", { path: f.small }), policy);
      assert.equal(small.ok, true, small.error);
      assert.equal(peak, 2, "both searches should have reached async I/O");
    } finally {
      release();
      await Promise.all([first, second]);
    }
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.ok, true, a.error);
    assert.equal(b.ok, true, b.error);
    assert.deepEqual((a.result as { matches: Array<{ file: string; line: number; text: string }> }).matches, [
      { file: f.big, line: 1, text: "hIt first\r" },
      { file: f.big, line: 20_002, text: "HIT last" }
    ]);
    assert.equal((b.result as { count: number }).count, 1);
  } finally {
    mocked.mock.restore();
    f.cleanup();
  }
});

it("discards an in-flight large file after it is denied and can still find the next file", async () => {
  const f = fixture();
  try {
    const leasePath = path.join(f.leasesDir, "grep-test.json");
    const lease = { jobId: "grep-test", worktreePath: f.tree, expiresAt: Date.now() + 60_000 };
    fs.writeFileSync(leasePath, JSON.stringify(lease));
    const policy = createSecurityPolicy({ leasesDir: f.leasesDir });
    const search = handleToolRequest(request("grep_search", {
      path: f.tree, query: "hit", case_sensitive: false, max_results: 1
    }), policy);
    fs.writeFileSync(leasePath, JSON.stringify({ ...lease, deniedReadPaths: [f.big] }));
    const result = await search;
    assert.equal(result.ok, true, result.error);
    assert.deepEqual((result.result as { matches: Array<{ file: string }> }).matches,
      [{ file: f.small, line: 1, text: "hit small" }]);
  } finally {
    f.cleanup();
  }
});

it("does not recurse into a directory link, but accepts the link as an explicitly allowed search entry", async () => {
  const f = fixture();
  try {
    const destination = path.join(f.root, "shared");
    const link = path.join(f.tree, "shared");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "item.txt"), "shared marker\n");
    fs.symlinkSync(destination, link, process.platform === "win32" ? "junction" : "dir");
    const policy = createSecurityPolicy({ readOnlyRoots: [f.tree, destination], leasesDir: f.leasesDir });
    const run = (p: string) => handleToolRequest(request("grep_search", { path: p, query: "shared marker" }), policy);
    const nested = await run(f.tree);
    const direct = await run(link);
    assert.equal(nested.ok, true, nested.error);
    assert.equal(direct.ok, true, direct.error);
    assert.equal((nested.result as { count: number }).count, 0);
    assert.equal((direct.result as { count: number }).count, 1);
  } finally {
    f.cleanup();
  }
});

it("keeps UTF-8, invalid-byte, line and binary semantics with the literal miss shortcut", async () => {
  const f = fixture();
  try {
    const policy = createSecurityPolicy({ readOnlyRoots: [f.tree], leasesDir: f.leasesDir });
    const run = (p: string, query: string) =>
      handleToolRequest(request("grep_search", { path: p, query }), policy);
    fs.writeFileSync(f.big, Buffer.concat([
      Buffer.from("日本語 slow\r\n" + "filler\n".repeat(8_000)),
      Buffer.from([0xff]), Buffer.from("ASCII-marker\n日本語だけ\n")
    ]));
    fs.writeFileSync(f.small, Buffer.from("ASCII-marker\0binary"));
    const checks = [
      [f.big, "missing", []],
      [f.big, "ASCII-marker", [{ file: f.big, line: 8002, text: "�ASCII-marker" }]],
      [f.big, "日本語", [
        { file: f.big, line: 1, text: "日本語 slow\r" },
        { file: f.big, line: 8003, text: "日本語だけ" }
      ]],
      [f.big, "slow\r\nfiller", []],
      [f.small, "ASCII-marker", []],
    ] as const;
    for (const [file, query, expected] of checks) {
      const r = await run(file, query);
      assert.equal(r.ok, true, r.error);
      assert.deepEqual((r.result as { matches: unknown[] }).matches, expected);
    }
  } finally {
    f.cleanup();
  }
});

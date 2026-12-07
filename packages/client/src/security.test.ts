/*
 * Modified by Esurugi on 2026-12-07 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Workspace } from "@gemini-mcp/shared";
import { mergeClientConfig, validateClientToken, validateWebhookUrl } from "./config.js";
import { parseCliArgs } from "./index.js";
import { buildDefaultFixedJobActions, createSecurityPolicy, expandHomePath, resolveProtectedFileNames } from "./security.js";
import { buildSanitizedChildEnv, handleToolRequest } from "./tools.js";

describe("Security Boundary & Able to Fail Tests", () => {
  let tmpRoot: string;
  let roDir: string;
  let rwDir: string;
  let outsideDir: string;
  let dummyWorkspaces: Workspace[];

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-sec-"));
    roDir = path.join(tmpRoot, "ro-repo");
    rwDir = path.join(tmpRoot, "rw-sandbox");
    outsideDir = path.join(tmpRoot, "outside");

    fs.mkdirSync(path.join(roDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(rwDir, ".git"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(roDir, "README.md"), "# ReadOnly Repo\nline2\n", "utf8");
    fs.writeFileSync(path.join(roDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    fs.writeFileSync(path.join(rwDir, "SOUL.md"), "# Protected Soul\n", "utf8");
    fs.writeFileSync(path.join(rwDir, "MEMORY.md"), "# Protected Memory\n", "utf8");
    fs.writeFileSync(path.join(rwDir, ".git", "config"), "[core]\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n", "utf8");

    dummyWorkspaces = [
      {
        id: "ws_1",
        name: "ro",
        path: roDir,
        description: "",
        enabled: true,
        createdAt: 0,
        lastVerifiedAt: null,
        existsOnClient: true,
        gitBranch: null
      }
    ];
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("allows reading non-secret files under read_only_roots", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "r1",
        tool: "read_file",
        args: { path: path.join(roDir, "README.md") },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, true);
    assert.match(JSON.stringify(res.result), /ReadOnly Repo/);
  });

  it("blocks reading secret files (.env) under read_only_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "r2",
        tool: "read_file",
        args: { path: path.join(roDir, ".env") },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /secret-file guard/i);
  });

  it("allows writing and editing files inside writable_roots", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const target = path.join(rwDir, "draft.md");
    const wRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "w1",
        tool: "write_file",
        args: { path: target, content: "hello world\n" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(wRes.ok, true);

    const eRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "w2",
        tool: "edit_file",
        args: { path: target, target: "world", replacement: "orca" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(eRes.ok, true);
    assert.equal(fs.readFileSync(target, "utf8"), "hello orca\n");
  });

  it("rejects writing inside read_only_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "f1",
        tool: "write_file",
        args: { path: path.join(roDir, "hacked.txt"), content: "nope" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /outside allowed root boundaries/i);
  });

  it("rejects path traversal (../) escaping writable_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "f2",
        tool: "write_file",
        args: { path: path.join(rwDir, "..", "outside", "pwn.txt"), content: "nope" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /outside allowed root boundaries/i);
  });

  it("rejects symlink/junction escape outside writable_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const linkPath = path.join(rwDir, "escape-link");
    try {
      fs.symlinkSync(outsideDir, linkPath, "junction");
    } catch {
      // If symlink creation is unavailable, skip cleanly
      return;
    }
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "f3",
        tool: "write_file",
        args: { path: path.join(linkPath, "pwn.txt"), content: "nope" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /outside allowed root boundaries/i);
  });

  it("double-blocks protected files SOUL.md, MEMORY.md, and .git/config even inside writable_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    for (const rel of ["SOUL.md", "MEMORY.md", path.join(".git", "config")]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `p_${rel}`,
          tool: "write_file",
          args: { path: path.join(rwDir, rel), content: "overwrite" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected failure for ${rel}`);
      assert.match(res.error ?? "", /Protected/i);
    }
  });

  it("rejects invalid git_readonly subcommands (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    for (const bad of ["commit", "reset", "-c", "push"]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `g_${bad}`,
          tool: "git_readonly",
          args: { subcommand: bad, path: roDir },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected failure for git ${bad}`);
      assert.match(res.error ?? "", /rejected subcommand/i);
    }
  });

  it("builds deterministic orca args in notify_orca_done dry-run", async () => {
    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      orcaDryRun: true,
      orcaDefaultBot: "example-bot"
    });
    const artifact = path.join(rwDir, "report.md");
    fs.writeFileSync(artifact, "ok\n", "utf8");
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "n1",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: "108",
          summary: "Completed sandbox draft.",
          artifact_path: artifact,
          outcome: "succeeded"
        },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, true);
    const out = res.result as { dryRun: boolean; command: string; args: string[] };
    assert.equal(out.dryRun, true);
    assert.equal(out.command, "orca");
    assert.ok(out.args.includes("bot:example-bot"));
    assert.ok(out.args.includes("--item"));
    assert.ok(out.args.includes("108"));
    assert.ok(out.args.includes("--file"));
  });

  it("builds masked webhook payload in notify_orca_done webhook dry-run", async () => {
    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      orcaDryRun: true,
      orcaWebhookUrl: "https://example.orca.local/hooks/secret_token_123"
    });
    const artifact = path.join(rwDir, "report.md");
    fs.writeFileSync(artifact, "ok\n", "utf8");
    const res = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "n_wh",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: "108",
          summary: "Webhook done.",
          artifact_path: artifact,
          outcome: "succeeded"
        },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(res.ok, true);
    const out = res.result as { dryRun: boolean; mode: string; urlMasked: string; payload: { event: string; item_or_task_id: string } };
    assert.equal(out.dryRun, true);
    assert.equal(out.mode, "webhook");
    assert.equal(out.urlMasked, "https://example.orca.local/***");
    assert.equal(out.payload.event, "gemini_task_done");
    assert.equal(out.payload.item_or_task_id, "108");
  });

  it("succeeds with local_signal in non-Orca environment when item_or_task_id is omitted, numeric, or arbitrary", async () => {
    const prev = process.env.ORCA_TERMINAL_HANDLE;
    delete process.env.ORCA_TERMINAL_HANDLE;
    const jobsDir = path.join(tmpRoot, "non-orca-jobs");
    try {
      const policy = createSecurityPolicy({
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        jobsDir,
        orcaDryRun: false
      });
      for (const [idx, itemId] of [undefined, "108", "108:job-1", "task:1"].entries()) {
        const res = await handleToolRequest(
          {
            type: "tool_request",
            requestId: `n_nonorca_${idx}`,
            tool: "notify_task_done",
            args: {
              ...(itemId !== undefined ? { item_or_task_id: itemId } : {}),
              summary: `Non-Orca done ${idx}`,
              outcome: "succeeded"
            },
            workspaces: dummyWorkspaces,
            commandTimeoutMs: 5000
          },
          policy
        );
        assert.equal(res.ok, true, res.error);
        const out = res.result as { mode: string; jobId: string; doneFile: string };
        assert.equal(out.mode, "local_signal");
        assert.ok(out.jobId.length > 0);
        assert.equal(fs.existsSync(out.doneFile), true);
      }
    } finally {
      if (prev !== undefined) {
        process.env.ORCA_TERMINAL_HANDLE = prev;
      }
    }
  });

  it("keeps start_fixed_job disabled by default and rejects disabled run_command (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const fj = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj1",
        tool: "start_fixed_job",
        args: { action: "test", worktree_path: rwDir },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fj.ok, false);
    assert.match(fj.error ?? "", /disabled by default/i);

    const rc = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "rc1",
        tool: "run_command",
        args: { command: "echo pwn" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(rc.ok, false);
    assert.match(rc.error ?? "", /Unsupported or disabled/i);
  });

  it("trims valid ASCII clientToken and rejects non-ASCII/placeholder tokens before header use", () => {
    assert.equal(validateClientToken("  gcli_abc123def456  \r\n"), "gcli_abc123def456");
    assert.throws(() => validateClientToken("<Step2でコピーした_gcli_トークン>"), /placeholder/i);
    assert.throws(() => validateClientToken("トークン_非ASCII_21文字テスト"), /non-ASCII/i);
    assert.throws(() => validateClientToken("gcli_abc def"), /non-ASCII, whitespace/i);
    assert.equal(validateWebhookUrl("  https://hooks.orca.dev/abc  "), "https://hooks.orca.dev/abc");
    assert.throws(() => validateWebhookUrl("ftp://hooks.orca.dev/abc"), /https: or http:/i);
  });

  it("preserves existing config fields across partial --save updates and device_assigned merges", () => {
    const step1 = mergeClientConfig(
      {
        serverUrl: "https://example.workers.dev",
        clientToken: "gcli_initialtoken123",
        deviceId: "dev_1",
        deviceName: "pc",
        readOnlyRoots: ["C:\\ro"],
        writableRoots: ["C:\\rw"]
      },
      {
        orcaWebhookUrl: "https://hooks.orca.dev/webhook_abc"
      }
    );
    assert.equal(step1.orcaWebhookUrl, "https://hooks.orca.dev/webhook_abc");
    assert.equal(step1.clientToken, "gcli_initialtoken123");
    assert.deepEqual(step1.readOnlyRoots, ["C:\\ro"]);
    assert.deepEqual(step1.writableRoots, ["C:\\rw"]);

    // Subsequent --token / --ro-roots / --rw-roots save must keep orcaWebhookUrl
    const step2 = mergeClientConfig(step1, {
      clientToken: "gcli_updatedtoken456",
      readOnlyRoots: ["C:\\ro", "C:\\skills"],
      writableRoots: ["C:\\rw"]
    });
    assert.equal(step2.orcaWebhookUrl, "https://hooks.orca.dev/webhook_abc");
    assert.equal(step2.clientToken, "gcli_updatedtoken456");
    assert.deepEqual(step2.readOnlyRoots, ["C:\\ro", "C:\\skills"]);

    // Subsequent device_assigned merge (persistAssignedCredentials) must keep all policy fields
    const step3 = mergeClientConfig(step2, {
      deviceId: "dev_1",
      deviceName: "pc",
      mcpUrl: "https://example.workers.dev/mcp/dev_1",
      gatewayToken: "gmcp_secret",
      gatewayHeaderName: "X-Gateway-Token"
    });
    assert.equal(step3.orcaWebhookUrl, "https://hooks.orca.dev/webhook_abc");
    assert.equal(step3.clientToken, "gcli_updatedtoken456");
    assert.deepEqual(step3.readOnlyRoots, ["C:\\ro", "C:\\skills"]);
    assert.deepEqual(step3.writableRoots, ["C:\\rw"]);
  });

  it("blocks .githooks, .vscode, .gitmodules, and top-level HEAD even inside writable_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    for (const rel of [
      path.join(".githooks", "pre-commit"),
      path.join(".vscode", "tasks.json"),
      ".gitmodules",
      "HEAD"
    ]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `prot_${rel}`,
          tool: "write_file",
          args: { path: path.join(rwDir, rel), content: "pwn" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected protection block for ${rel}`);
    }
  });

  it("enforces dynamic Model 2 worktree leases, waits >500ms in get_fixed_job_output, and revokes on notify_orca_done", async () => {
    const leasesDir = path.join(tmpRoot, "leases");
    const jobsDir = path.join(tmpRoot, "jobs");
    const wtDir = path.join(tmpRoot, "isolated-wt");
    const wtOther = path.join(tmpRoot, "other-wt");
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(wtOther, { recursive: true });

    const jobId = "gem_lease_01";
    const expiredId = "gem_expired_01";
    fs.writeFileSync(
      path.join(leasesDir, `${jobId}.json`),
      JSON.stringify({
        jobId,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: {
          test: {
            command: process.execPath,
            args: ["-e", "setTimeout(() => { console.log('delayed-test-ok'); }, 700);"]
          }
        },
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revokedAt: null
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(leasesDir, `${expiredId}.json`),
      JSON.stringify({
        jobId: expiredId,
        worktreePath: wtOther,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: {
          test: { command: process.execPath, args: ["-e", "console.log('should-not-run')"] }
        },
        createdAt: Date.now() - 120_000,
        expiresAt: Date.now() - 1_000,
        revokedAt: null
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      leasesDir,
      jobsDir,
      enableFixedJobs: false,
      orcaWebhookUrl: ""
    });

    // 1. Expired lease worktree is rejected (Able to fail)
    const expWrite = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "exp_w",
        tool: "write_file",
        args: { path: path.join(wtOther, "x.txt"), content: "no" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(expWrite.ok, false);

    // 2. Active lease allows writing inside wtDir
    const wtFile = path.join(wtDir, "impl.txt");
    const wtWrite = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_w",
        tool: "write_file",
        args: { path: wtFile, content: "ok\n" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(wtWrite.ok, true);

    // 3. Unpermitted action (omp_run not in lease fixedActions) is rejected (Able to fail)
    const badAct = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_bad_act",
        tool: "start_fixed_job",
        args: { action: "omp_run", worktree_path: wtDir },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(badAct.ok, false);

    // 4. Permitted fixed job runs and get_fixed_job_output waits past 500ms to completion
    const startRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_fj",
        tool: "start_fixed_job",
        args: { action: "test", worktree_path: wtDir },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(startRes.ok, true);
    const fJobId = (startRes.result as { job_id: string }).job_id;
    const outRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_fj_out",
        tool: "get_fixed_job_output",
        args: { job_id: fJobId, wait_ms: 5000 },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 10000
      },
      policy
    );
    assert.equal(outRes.ok, true);
    const outPayload = outRes.result as { status: string; exit_code: number; stdout: string };
    assert.equal(outPayload.status, "exited");
    assert.equal(outPayload.exit_code, 0);
    assert.match(outPayload.stdout, /delayed-test-ok/);

    // 5. notify_orca_done with correlation jobId writes local done-file, skips home webhook, and revokes lease
    const doneRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_done",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: jobId,
          summary: "Worktree job finished.",
          artifact_path: wtFile,
          outcome: "succeeded"
        },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(doneRes.ok, true);
    const doneOut = doneRes.result as { mode: string; jobId: string; leaseRevoked: boolean };
    assert.equal(doneOut.mode, "local_signal");
    assert.equal(doneOut.jobId, jobId);
    assert.equal(doneOut.leaseRevoked, true);
    const doneFile = JSON.parse(fs.readFileSync(path.join(jobsDir, `${jobId}.done.json`), "utf8"));
    assert.equal(doneFile.outcome, "succeeded");
    assert.equal(doneFile.jobId, jobId);

    // 6. Writing to wtDir after notify_orca_done is immediately blocked (Able to fail)
    const postRevokeWrite = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "wt_after",
        tool: "write_file",
        args: { path: wtFile, content: "mutated-after-done" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(postRevokeWrite.ok, false);
  });

  it("supports notify_orca_done outcome='ask' (keeps lease active, writes .ask.json, notifies webhook even without numeric item)", async () => {
    const leasesDir = path.join(tmpRoot, "ask-leases");
    const jobsDir = path.join(tmpRoot, "ask-jobs");
    const wtDir = path.join(tmpRoot, "ask-wt");
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const jobId = "gem_ask_01";
    const leasePath = path.join(leasesDir, `${jobId}.json`);
    fs.writeFileSync(
      leasePath,
      JSON.stringify({
        jobId,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: buildDefaultFixedJobActions(),
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    const receivedPayloads: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        receivedPayloads.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const webhookUrl = `http://127.0.0.1:${addr.port}/hook`;

    try {
      const policy = createSecurityPolicy({
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        leasesDir,
        jobsDir,
        orcaWebhookUrl: webhookUrl
      });

      const askRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "ask_1",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: jobId,
            summary: "仕様分岐A/Bのどちらを採用しますか？",
            outcome: "ask"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(askRes.ok, true, askRes.error);
      const askOut = askRes.result as { mode: string; outcome: string; leaseRevoked: boolean; askFile: string };
      assert.equal(askOut.mode, "webhook");
      assert.equal(askOut.outcome, "ask");
      assert.equal(askOut.leaseRevoked, false);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.ask.json`)), true);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.done.json`)), false);

      assert.equal(receivedPayloads.length, 1);
      assert.equal(receivedPayloads[0]?.event, "gemini_task_ask");
      assert.equal(receivedPayloads[0]?.outcome, "ask");
      assert.equal(receivedPayloads[0]?.item_or_task_id, jobId);

      // Lease MUST still be active after ask
      const leaseAfterAsk = JSON.parse(fs.readFileSync(leasePath, "utf8")) as { revokedAt: unknown };
      assert.equal(leaseAfterAsk.revokedAt, null);

      const postAskWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "ask_write",
          tool: "write_file",
          args: { path: path.join(wtDir, "resumed.txt"), content: "resumed ok\n" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(postAskWrite.ok, true);
    } finally {
      server.close();
    }
  });

  it("validates typed start_fixed_job args, enforces shell:false & protection blocks, and persists fixedJobs across restarts (Able to fail)", async () => {
    const leasesDir = path.join(tmpRoot, "fj-leases");
    const fixedJobsDir = path.join(tmpRoot, "fj-persist");
    const wtDir = path.join(tmpRoot, "fj-wt");
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(fixedJobsDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const anchorFile = path.join(wtDir, "anchor.json");
    const targetOk = path.join(wtDir, "guide.md");
    const soulTarget = path.join(wtDir, "SOUL.md");
    fs.writeFileSync(anchorFile, JSON.stringify({ taskId: "132:t1" }), "utf8");
    fs.writeFileSync(targetOk, "# Guide\n", "utf8");
    fs.writeFileSync(soulTarget, "# Protected\n", "utf8");

    const mockActionScript = path.join(tmpRoot, "mock-fixed-actions.mjs");
    fs.writeFileSync(
      mockActionScript,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
      "utf8"
    );

    const actions = buildDefaultFixedJobActions(mockActionScript);
    for (const key of ["shipping_gate", "commit_push_pr", "check_pr_gate", "local_hand"]) {
      assert.ok(actions[key], `Missing default action ${key}`);
      assert.equal(path.isAbsolute(actions[key]!.args[0]!), true);
    }

    const jobId = "gem_fj_typed";
    fs.writeFileSync(
      path.join(leasesDir, `${jobId}.json`),
      JSON.stringify({
        jobId,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: actions,
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      leasesDir,
      fixedJobsDir,
      fixedJobActions: actions,
      enableFixedJobs: false
    });

    // Normal typed call: commit_push_pr dry-run
    const okStart = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj_ok",
        tool: "start_fixed_job",
        args: {
          action: "commit_push_pr",
          worktree_path: wtDir,
          task_id: "132:smoke",
          pr_profile: "feature",
          anchor_path: anchorFile,
          commit_message: "feat(core): verified single-line commit",
          dry_run: true
        },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(okStart.ok, true, okStart.error);
    const fJobId = (okStart.result as { job_id: string }).job_id;

    const okOut = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj_ok_out",
        tool: "get_fixed_job_output",
        args: { job_id: fJobId, wait_ms: 5000 },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(okOut.ok, true, okOut.error);
    const outRes = okOut.result as { status: string; exit_code: number; stdout: string };
    assert.equal(outRes.status, "exited");
    assert.equal(outRes.exit_code, 0);
    const parsedOut = JSON.parse(outRes.stdout.trim()) as { argv: string[]; cwd: string };
    assert.equal(parsedOut.argv[0], "commit_push_pr");
    assert.ok(parsedOut.argv.includes("--pr-profile"));
    assert.ok(parsedOut.argv.includes("--dry-run"));

    // Able to fail: reject blind-gen, invalid args, multiline commit_message, unpermitted key, protected file, outside file
    const badPayloads: Array<Record<string, unknown>> = [
      { action: "local_hand", worktree_path: wtDir, subcommand: "blind-gen" },
      { action: "local_hand", worktree_path: wtDir },
      { action: "local_hand", worktree_path: wtDir, subcommand: "review-doc", target_files: [soulTarget] },
      { action: "local_hand", worktree_path: wtDir, subcommand: "review-doc", target_files: [path.join(outsideDir, "secret.txt")] },
      { action: "commit_push_pr", worktree_path: wtDir, commit_message: "line1\nline2" },
      { action: "commit_push_pr", worktree_path: wtDir, pr_profile: "unknown" },
      { action: "check_pr_gate", worktree_path: wtDir, pr_number: 0 },
      { action: "shipping_gate", worktree_path: wtDir, task_id: "../escape" },
      { action: "shipping_gate", worktree_path: wtDir, unknown_arg: "whoami" }
    ];
    for (let i = 0; i < badPayloads.length; i += 1) {
      const badRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `fj_bad_${i}`,
          tool: "start_fixed_job",
          args: badPayloads[i]!,
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(badRes.ok, false, `Expected rejection for bad payload ${i}: ${JSON.stringify(badPayloads[i])}`);
    }

    // Persistence across daemon restart: exited job & running job -> interrupted_by_restart
    assert.equal(fs.existsSync(path.join(fixedJobsDir, `${fJobId}.json`)), true);
    const restartedExitedId = "fjob_restarted_exited";
    fs.copyFileSync(
      path.join(fixedJobsDir, `${fJobId}.json`),
      path.join(fixedJobsDir, `${restartedExitedId}.json`)
    );
    const metaCopy = JSON.parse(fs.readFileSync(path.join(fixedJobsDir, `${restartedExitedId}.json`), "utf8")) as Record<string, unknown>;
    metaCopy.id = restartedExitedId;
    fs.writeFileSync(path.join(fixedJobsDir, `${restartedExitedId}.json`), JSON.stringify(metaCopy, null, 2), "utf8");
    fs.copyFileSync(
      path.join(fixedJobsDir, `${fJobId}.stdout.log`),
      path.join(fixedJobsDir, `${restartedExitedId}.stdout.log`)
    );

    const postRestartExited = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj_restart_exited",
        tool: "get_fixed_job_output",
        args: { job_id: restartedExitedId },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(postRestartExited.ok, true, postRestartExited.error);
    const postExitedRes = postRestartExited.result as { status: string; exit_code: number; stdout: string };
    assert.equal(postExitedRes.status, "exited");
    assert.equal(postExitedRes.exit_code, 0);
    assert.match(postExitedRes.stdout, /commit_push_pr/);

    const restartedRunningId = "fjob_restarted_running";
    fs.writeFileSync(
      path.join(fixedJobsDir, `${restartedRunningId}.json`),
      JSON.stringify({
        id: restartedRunningId,
        action: "shipping_gate",
        cwd: wtDir,
        viaLease: true,
        status: "running",
        exitCode: null,
        startedAt: Date.now() - 5000,
        finishedAt: null
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(fixedJobsDir, `${restartedRunningId}.stdout.log`), "partial log\n", "utf8");

    const postRestartRunning = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj_restart_running",
        tool: "get_fixed_job_output",
        args: { job_id: restartedRunningId },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(postRestartRunning.ok, true, postRestartRunning.error);
    const postRunningRes = postRestartRunning.result as { status: string; stdout: string };
    assert.equal(postRunningRes.status, "interrupted_by_restart");
    assert.match(postRunningRes.stdout, /partial log/);
    const updatedDiskMeta = JSON.parse(
      fs.readFileSync(path.join(fixedJobsDir, `${restartedRunningId}.json`), "utf8")
    ) as { status: string };
    assert.equal(updatedDiskMeta.status, "interrupted_by_restart");
  });

  it("enforces custom --protected-files while keeping default protected targets blocked", async () => {
    const customProtected = resolveProtectedFileNames([".npmrc", "custom-secret.txt"]);
    assert.ok(customProtected.includes("soul.md"));
    assert.ok(customProtected.includes("memory.md"));
    assert.ok(customProtected.includes(".gitmodules"));
    assert.ok(customProtected.includes(".npmrc"));
    assert.ok(customProtected.includes("custom-secret.txt"));

    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      protectedFileNames: customProtected
    });

    const allowedPath = path.join(rwDir, "allowed-note.md");
    const allowedWrite = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "pf_ok",
        tool: "write_file",
        args: { path: allowedPath, content: "ok\n" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(allowedWrite.ok, true);

    for (const rel of [".npmrc", path.join("nested", "custom-secret.txt"), "SOUL.md"]) {
      const blockedWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `pf_w_${rel}`,
          tool: "write_file",
          args: { path: path.join(rwDir, rel), content: "blocked" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(blockedWrite.ok, false, `Expected write rejection for ${rel}`);
      assert.match(blockedWrite.error ?? "", /Protected/i);
    }

    const customExisting = path.join(rwDir, "custom-secret.txt");
    fs.writeFileSync(customExisting, "initial\n", "utf8");
    const blockedEdit = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "pf_e_custom",
        tool: "edit_file",
        args: { path: customExisting, target: "initial", replacement: "tampered" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(blockedEdit.ok, false);
    assert.match(blockedEdit.error ?? "", /Protected/i);
  });

  it("supports notify_task_done as primary and notify_orca_done as alias", async () => {
    const jobsDir = path.join(tmpRoot, "jobs-alias-test");
    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      jobsDir,
      orcaDryRun: false
    });

    const resPrimary = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "nt_1",
        tool: "notify_task_done",
        args: { item_or_task_id: "job_primary_1", summary: "Primary done", outcome: "succeeded" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(resPrimary.ok, true, resPrimary.error);
    assert.equal((resPrimary.result as { mode: string }).mode, "local_signal");
    assert.equal(fs.existsSync(path.join(jobsDir, "job_primary_1.done.json")), true);

    const resAlias = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "nt_2",
        tool: "notify_orca_done",
        args: { item_or_task_id: "job_alias_1", summary: "Alias done", outcome: "succeeded" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(resAlias.ok, true, resAlias.error);
    assert.equal((resAlias.result as { mode: string }).mode, "local_signal");
    assert.equal(fs.existsSync(path.join(jobsDir, "job_alias_1.done.json")), true);
  });

  it("merges webhookUrl and protectedFiles in mergeClientConfig without dropping existing roots", () => {
    const merged = mergeClientConfig(
      {
        serverUrl: "https://example.workers.dev",
        clientToken: "gcli_abc123",
        deviceId: "dev_1",
        deviceName: "pc",
        readOnlyRoots: ["/ro"],
        writableRoots: ["/rw"]
      },
      {
        webhookUrl: "https://hooks.example.com/done",
        protectedFiles: [".npmrc"]
      }
    );
    assert.equal(merged.webhookUrl, "https://hooks.example.com/done");
    assert.deepEqual(merged.protectedFiles, [".npmrc"]);
    assert.deepEqual(merged.readOnlyRoots, ["/ro"]);
    assert.deepEqual(merged.writableRoots, ["/rw"]);
  });

  it("blocks dangling symlink and parent-directory dangling symlink escapes on write_file", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const targetOutside = path.join(outsideDir, "dangling-pwn.txt");
    const danglingFileLink = path.join(rwDir, "dangling-file.txt");
    const parentOutsideDir = path.join(outsideDir, "nonexistent-sub");
    const danglingDirLink = path.join(rwDir, "dangling-dir");
    const loopA = path.join(rwDir, "loop-a");
    const loopB = path.join(rwDir, "loop-b");

    try {
      fs.symlinkSync(targetOutside, danglingFileLink);
      fs.symlinkSync(parentOutsideDir, danglingDirLink);
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
    } catch {
      return;
    }

    const resFile = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "crit03_file",
        tool: "write_file",
        args: { path: danglingFileLink, content: "pwned" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(resFile.ok, false);
    assert.match(resFile.error ?? "", /outside allowed root boundaries/i);
    assert.equal(fs.existsSync(targetOutside), false);

    const resParent = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "crit03_parent",
        tool: "write_file",
        args: { path: path.join(danglingDirLink, "nested", "pwn.txt"), content: "pwned" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(resParent.ok, false);
    assert.match(resParent.error ?? "", /outside allowed root boundaries/i);
    assert.equal(fs.existsSync(path.join(parentOutsideDir, "nested", "pwn.txt")), false);

    const resLoop = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "crit03_loop",
        tool: "write_file",
        args: { path: loopA, content: "pwned" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(resLoop.ok, false);
    assert.match(resLoop.error ?? "", /symbolic links/i);
  });

  it("protects package manifests, removes relative omp_run, and strips sensitive env vars", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    for (const file of [
      "package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
      ".npmrc",
      ".yarnrc.yml"
    ]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `crit05_${file}`,
          tool: "write_file",
          args: { path: path.join(rwDir, file), content: "tampered" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected protection for ${file}`);
    }

    const actions = buildDefaultFixedJobActions();
    assert.equal(path.isAbsolute(actions.omp_run!.args[0]!), true);
    assert.equal(actions.omp_run!.args[1], "omp_run");

    const sanitized = buildSanitizedChildEnv({
      PATH: "/usr/bin",
      GEMINI_MCP_CLIENT_TOKEN: "gcli_secret",
      ORCA_TERMINAL_HANDLE: "handle_secret",
      CLOUDFLARE_API_TOKEN: "cf_secret",
      SAFE_VAR: "keep"
    });
    assert.equal(sanitized.SAFE_VAR, "keep");
    assert.equal(sanitized.GEMINI_MCP_CLIENT_TOKEN, undefined);
    assert.equal(sanitized.ORCA_TERMINAL_HANDLE, undefined);
    assert.equal(sanitized.CLOUDFLARE_API_TOKEN, undefined);
  });

  it("runs git_readonly diff cleanly on a real repo with changes and excludes secret files", async () => {
    const gitRepo = path.join(tmpRoot, "real-git-repo");
    fs.mkdirSync(gitRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo });
    fs.writeFileSync(path.join(gitRepo, "app.txt"), "v1\n", "utf8");
    fs.writeFileSync(path.join(gitRepo, ".env"), "SECRET=initial\n", "utf8");
    execFileSync("git", ["add", "app.txt", ".env"], { cwd: gitRepo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: gitRepo });

    fs.writeFileSync(path.join(gitRepo, "app.txt"), "v2-modified\n", "utf8");
    fs.writeFileSync(path.join(gitRepo, ".env"), "SECRET=leaked_value_xyz\n", "utf8");

    const policy = createSecurityPolicy({ readOnlyRoots: [gitRepo], writableRoots: [rwDir] });
    const diffRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "crit06_diff",
        tool: "git_readonly",
        args: { subcommand: "diff", path: gitRepo },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(diffRes.ok, true, diffRes.error);
    const out = diffRes.result as { stdout: string };
    assert.match(out.stdout, /v2-modified/);
    assert.doesNotMatch(out.stdout, /leaked_value_xyz/);
  });

  it("posts webhook for non-numeric notify_task_done and blocks HTTP redirect SSRF", async () => {
    const jobsDir = path.join(tmpRoot, "wh-non-num-jobs");
    const received: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(307, { Location: "http://127.0.0.1:9/internal" });
        res.end();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c.toString("utf8")));
      req.on("end", () => {
        received.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const okPolicy = createSecurityPolicy({
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        jobsDir,
        orcaWebhookUrl: `http://127.0.0.1:${addr.port}/hook`
      });
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_non_num",
          tool: "notify_task_done",
          args: { item_or_task_id: "job-123", summary: "Webhook with job-123", outcome: "succeeded" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        okPolicy
      );
      assert.equal(res.ok, true, res.error);
      assert.equal((res.result as { mode: string }).mode, "webhook");
      assert.equal(fs.existsSync(path.join(jobsDir, "job-123.done.json")), true);
      assert.equal(received.length, 1);
      assert.equal(received[0]?.item_or_task_id, "job-123");

      const redirPolicy = createSecurityPolicy({
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        jobsDir,
        orcaWebhookUrl: `http://127.0.0.1:${addr.port}/redirect`
      });
      const redirRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_redir",
          tool: "notify_task_done",
          args: { item_or_task_id: "job-redir", summary: "Should fail on redirect", outcome: "succeeded" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        redirPolicy
      );
      assert.equal(redirRes.ok, false);
    } finally {
      server.close();
    }
  });

  it("blocks NTFS ADS, trailing dots/spaces, reserved device names, and lowercase head", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });
    const badReads = [
      path.join(roDir, ".env::$DATA"),
      path.join(roDir, "README.md."),
      path.join(roDir, "README.md "),
      path.join(roDir, "CON"),
      path.join(roDir, "NUL.txt")
    ];
    for (const bad of badReads) {
      const r = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `maj01_r_${bad}`,
          tool: "read_file",
          args: { path: bad },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(r.ok, false, `Expected read rejection for ${bad}`);
    }

    const badWrites = [
      path.join(rwDir, "SOUL.md::$DATA"),
      path.join(rwDir, "SOUL.md."),
      path.join(rwDir, ".git.", "config"),
      path.join(rwDir, "head")
    ];
    for (const bad of badWrites) {
      const w = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `maj01_w_${bad}`,
          tool: "write_file",
          args: { path: bad, content: "pwn" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(w.ok, false, `Expected write rejection for ${bad}`);
    }
  });

  it("self-protects ~/.gemini-mcp, blocks .dev.vars/.npmrc/.netrc, and fails closed when readOnlyRoots is empty", async () => {
    const fakeConfigDir = path.join(rwDir, ".gemini-mcp-state");
    fs.mkdirSync(fakeConfigDir, { recursive: true });
    fs.writeFileSync(path.join(fakeConfigDir, "config.json"), '{"clientToken":"gcli_secret"}\n', "utf8");

    const policy = createSecurityPolicy({
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      configDir: fakeConfigDir
    });

    const readCfg = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "maj02_read_cfg",
        tool: "read_file",
        args: { path: path.join(fakeConfigDir, "config.json") },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(readCfg.ok, false);
    assert.match(readCfg.error ?? "", /strictly protected/i);

    const writeCfg = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "maj02_write_cfg",
        tool: "write_file",
        args: { path: path.join(fakeConfigDir, "leases", "pwn.json"), content: "{}" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(writeCfg.ok, false);
    assert.match(writeCfg.error ?? "", /strictly protected/i);

    for (const secretName of [".dev.vars", ".npmrc", ".netrc", ".git-credentials", ".pypirc", "cert.pfx", "cert.p12"]) {
      const sp = path.join(roDir, secretName);
      fs.writeFileSync(sp, "secret=1\n", "utf8");
      const sr = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `maj02_sec_${secretName}`,
          tool: "read_file",
          args: { path: sp },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(sr.ok, false, `Expected secret block for ${secretName}`);
      assert.match(sr.error ?? "", /secret-file guard/i);
    }

    // Empty readOnlyRoots + empty writableRoots must Fail-Closed even when remote workspaces are provided
    const emptyPolicy = createSecurityPolicy({ readOnlyRoots: [], writableRoots: [] });
    const failClosedRead = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "maj02_fc",
        tool: "read_file",
        args: { path: path.join(roDir, "README.md") },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      emptyPolicy
    );
    assert.equal(failClosedRead.ok, false);
    assert.match(failClosedRead.error ?? "", /fail-closed/i);
  });

  it("expands tilde paths and parses --key=value and boolean flags cleanly", () => {
    assert.equal(expandHomePath("~"), os.homedir());
    assert.equal(expandHomePath("~/sandbox/test"), path.join(os.homedir(), "sandbox/test"));

    const parsed = parseCliArgs([
      "--url=https://gw.example.com",
      "--enable-fixed-jobs",
      "init",
      "--ro-roots=~/ro",
      "--save-only"
    ]);
    assert.equal(parsed.command, "init");
    assert.equal(parsed.flags.url, "https://gw.example.com");
    assert.equal(parsed.flags["enable-fixed-jobs"], true);
    assert.equal(parsed.flags["ro-roots"], "~/ro");
    assert.equal(parsed.flags["save-only"], true);
  });

  it("blocks parent symlink combined with relative dangling symlink escape, subdirectory HEAD, UNC paths, uppercase .ENV diff, and secret list_dir exposure", async () => {
    const policy = createSecurityPolicy({ readOnlyRoots: [roDir], writableRoots: [rwDir] });

    // B-1: /rw/a/b/link_out -> /outside/x/y and /outside/x/y/rel_dangling -> ../secret
    const rwAB = path.join(rwDir, "a", "b");
    const outXY = path.join(outsideDir, "x", "y");
    fs.mkdirSync(rwAB, { recursive: true });
    fs.mkdirSync(outXY, { recursive: true });
    try {
      fs.symlinkSync(outXY, path.join(rwAB, "link_out"));
      fs.symlinkSync("../secret", path.join(outXY, "rel_dangling"));
      const b1Res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "b1_parent_rel",
          tool: "write_file",
          args: { path: path.join(rwAB, "link_out", "rel_dangling", "pwn.txt"), content: "pwn" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(b1Res.ok, false);
      assert.match(b1Res.error ?? "", /outside allowed root boundaries/i);
      assert.equal(fs.existsSync(path.join(outsideDir, "x", "secret", "pwn.txt")), false);
    } catch {
      // skip symlink test if unsupported
    }

    // B-3: subdirectory HEAD and UNC path blocked
    const subHead = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "b3_sub_head",
        tool: "write_file",
        args: { path: path.join(rwDir, "sub", "HEAD"), content: "ref: refs/heads/main\n" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(subHead.ok, false);
    assert.match(subHead.error ?? "", /HEAD/i);

    const uncRead = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "b3_unc",
        tool: "read_file",
        args: { path: "\\\\server\\share\\secret.txt" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(uncRead.ok, false);

    // B-4: list_dir with include_hidden hides .env
    const ldRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "b4_list_dir",
        tool: "list_dir",
        args: { path: roDir, include_hidden: true },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(ldRes.ok, true, ldRes.error);
    const ldEntries = (ldRes.result as { entries: Array<{ name: string }> }).entries.map((e) => e.name);
    assert.equal(ldEntries.includes(".env"), false);

    // B-2: uppercase .ENV excluded from git_readonly diff
    const gitRepo2 = path.join(tmpRoot, "real-git-repo-icase");
    fs.mkdirSync(gitRepo2, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepo2 });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo2 });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo2 });
    fs.writeFileSync(path.join(gitRepo2, "src.txt"), "a\n", "utf8");
    fs.writeFileSync(path.join(gitRepo2, ".ENV"), "TOP=1\n", "utf8");
    execFileSync("git", ["add", "src.txt", ".ENV"], { cwd: gitRepo2 });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo2 });
    fs.writeFileSync(path.join(gitRepo2, "src.txt"), "b-changed\n", "utf8");
    fs.writeFileSync(path.join(gitRepo2, ".ENV"), "TOP=UPPERCASE_SECRET_LEAK\n", "utf8");

    const icasePolicy = createSecurityPolicy({ readOnlyRoots: [gitRepo2], writableRoots: [rwDir] });
    const diffIcase = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "b2_icase_diff",
        tool: "git_readonly",
        args: { subcommand: "diff", path: gitRepo2 },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      icasePolicy
    );
    assert.equal(diffIcase.ok, true, diffIcase.error);
    const out2 = diffIcase.result as { stdout: string };
    assert.match(out2.stdout, /b-changed/);
    assert.doesNotMatch(out2.stdout, /UPPERCASE_SECRET_LEAK/);
  });
});

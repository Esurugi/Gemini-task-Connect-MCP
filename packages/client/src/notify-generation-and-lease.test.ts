import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createSecurityPolicy,
  isInsideTmpDir,
  isTestRuntime,
  loadActiveLeases,
  resolveEffectiveHomeDir,
  touchLeaseActivity
} from "./security.js";
import { handleToolRequest } from "./tools.js";

describe("Phase 3 Known-Failure-2 Root-Cause Fix: Strict :g<generation>, Stage 1 Signal & Lease Preservation", () => {
  let tmpRoot: string;
  let fakeHome: string;
  let orcaRoot: string;
  let jobsDir: string;
  let leasesDir: string;
  let roDir: string;
  let rwDir: string;
  let wtDir: string;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-gen-lease-"));
    fakeHome = path.join(tmpRoot, "home");
    orcaRoot = path.join(fakeHome, ".orca");
    jobsDir = path.join(orcaRoot, ".tmp", "gemini-jobs");
    leasesDir = path.join(fakeHome, ".gemini-mcp", "leases");
    roDir = path.join(fakeHome, "ro-docs");
    rwDir = path.join(orcaRoot, ".tmp", "scratch");
    wtDir = path.join(orcaRoot, ".tmp", "worktrees", "job_alpha");

    for (const d of [jobsDir, leasesDir, roDir, rwDir, wtDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("auto-isolates resolveEffectiveHomeDir under test runtime even when ORCA_HOME_DIR is unset or CWD is os.tmpdir()", () => {
    assert.equal(isTestRuntime(), true);
    assert.equal(isInsideTmpDir("relative/subpath"), false);
    if (process.platform !== "win32") {
      assert.equal(isInsideTmpDir("C:\\RealHostUserShouldNotBeUsed"), false);
    }
    const prevCwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      const isolatedHome = resolveEffectiveHomeDir({
        NODE_TEST_CONTEXT: "child-v8",
        USERPROFILE: "C:\\RealHostUserShouldNotBeUsed",
        HOME: "/home/realhostuser"
      });
      assert.equal(isolatedHome.includes("RealHostUserShouldNotBeUsed"), false);
      assert.equal(isolatedHome.includes("realhostuser"), false);
      assert.ok(isolatedHome.startsWith(path.resolve(os.tmpdir())));
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("rejects managed job notifications missing :g<generation> without backfilling from .meta.json (Able to fail)", async () => {
    const jobId = "job_no_backfill";
    fs.writeFileSync(
      path.join(jobsDir, `${jobId}.meta.json`),
      JSON.stringify({
        jobId,
        item: "7",
        generation: 2,
        lifecycleStage: "submitted"
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: orcaRoot,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      leasesDir,
      jobsDir,
      orcaWebhookUrl: ""
    });

    for (const invalidRef of [
      `7:${jobId}`,
      `item-7:${jobId}`,
      jobId,
      `7:${jobId}:g0`,
      `7:${jobId}:g-1`,
      `7:${jobId}:gabc`,
      `7:${jobId}:g`
    ]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `missing_gen_${invalidRef}`,
          tool: "notify_orca_done",
          args: {
            item_or_task_id: invalidRef,
            summary: "Attempting notification without valid :g<N>",
            outcome: "succeeded"
          },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected rejection for '${invalidRef}'`);
      assert.match(res.error ?? "", /generation|Invalid item_or_task_id/i);
    }

    // Conflicting :g1 vs explicit generation: 2 MUST also be rejected
    const conflictRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "conflict_gen",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `7:${jobId}:g1`,
          generation: 2,
          summary: "Mismatched generation arguments",
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(conflictRes.ok, false);
    assert.match(conflictRes.error ?? "", /Conflicting generation/i);

    // Confirm zero signal files were created by rejected calls
    assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen2.done.json`)), false);
    assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen1.done.json`)), false);
  });

  it("rejects succeeded notifications when artifact_path or .meta.json expectedArtifact is missing, 0-byte, or empty directory (Able to fail)", async () => {
    const jobId = "job_artifact_guard";
    const emptyFile = path.join(rwDir, "zero.md");
    const emptyDir = path.join(rwDir, "empty-out-dir");
    const validFile = path.join(rwDir, "deliverable.md");
    const expectedFromMeta = path.join(rwDir, "meta-expected.md");

    fs.writeFileSync(emptyFile, "", "utf8");
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(validFile, "# Real Deliverable\nNon-empty content.\n", "utf8");

    fs.writeFileSync(
      path.join(jobsDir, `${jobId}.meta.json`),
      JSON.stringify({
        jobId,
        generation: 1,
        expectedArtifact: expectedFromMeta
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: orcaRoot,
      readOnlyRoots: [roDir, rwDir],
      writableRoots: [rwDir],
      leasesDir,
      jobsDir,
      orcaWebhookUrl: ""
    });

    // 1. 0-byte explicit artifact_path -> rejected
    const zeroRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_zero",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobId}:g1`,
          summary: "Claiming done with 0-byte file",
          artifact_path: emptyFile,
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(zeroRes.ok, false);
    assert.match(zeroRes.error ?? "", /0 bytes|empty/i);

    // 2. Empty directory artifact_path -> rejected
    const emptyDirRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_empty_dir",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobId}:g1`,
          summary: "Claiming done with empty directory",
          artifact_path: emptyDir,
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(emptyDirRes.ok, false);
    assert.match(emptyDirRes.error ?? "", /empty/i);

    // 3. Valid explicit artifact_path, but .meta.json expectedArtifact is still missing -> rejected
    const missingMetaExpRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_missing_meta_exp",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobId}:g1`,
          summary: "Claiming done before creating expectedArtifact",
          artifact_path: validFile,
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(missingMetaExpRes.ok, false);
    assert.match(missingMetaExpRes.error ?? "", /Artifact not found/i);

    // 4. outcome: "ask" is allowed even before expectedArtifact exists
    const askBeforeArtRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "ask_before_art",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobId}:g1`,
          summary: "Need clarification before writing final deliverable",
          outcome: "ask"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(askBeforeArtRes.ok, true, askBeforeArtRes.error);

    // 5. Write non-empty expectedArtifact -> succeeded now passes even without repeating artifact_path
    fs.writeFileSync(expectedFromMeta, "# Final Expected Output\nVerified.\n", "utf8");
    const okRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_ok",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobId}:g2`,
          summary: "Completed non-empty expected artifact",
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(okRes.ok, true, okRes.error);
    const sig = JSON.parse(
      fs.readFileSync(path.join(jobsDir, `${jobId}.gen2.done.json`), "utf8")
    ) as Record<string, unknown>;
    assert.equal(sig.generation, 2);
    assert.equal(sig.artifact_path, fs.realpathSync(expectedFromMeta));

    // 6. Temporary .tmp/**/notes/* artifact_path MUST be rejected on succeeded even without expectedArtifact, while .tmp/scratch/<id>/stage/* is allowed
    const jobNotesId = "job_notes_guard";
    const tmpNotesArtifact = path.join(rwDir, jobNotesId, "notes", "memo.md");
    const tmpStageArtifact = path.join(rwDir, jobNotesId, "stage", "final.md");
    fs.mkdirSync(path.dirname(tmpNotesArtifact), { recursive: true });
    fs.mkdirSync(path.dirname(tmpStageArtifact), { recursive: true });
    fs.writeFileSync(tmpNotesArtifact, "temporary memo\n", "utf8");
    fs.writeFileSync(tmpStageArtifact, "# Staged Final Deliverable\n", "utf8");
    fs.writeFileSync(
      path.join(jobsDir, `${jobNotesId}.meta.json`),
      JSON.stringify({ jobId: jobNotesId, generation: 1 }),
      "utf8"
    );

    const notesRejectRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_tmp_notes_reject",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobNotesId}:g1`,
          summary: "Attempting completion pointing at .tmp/scratch/<id>/notes/",
          artifact_path: tmpNotesArtifact,
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(notesRejectRes.ok, false);
    assert.match(notesRejectRes.error ?? "", /temporary notes path|notes/i);

    const stageAllowRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "art_tmp_stage_allow",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: `${jobNotesId}:g1`,
          summary: "Completed staged artifact in .tmp/scratch/<id>/stage/",
          artifact_path: tmpStageArtifact,
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(stageAllowRes.ok, true, stageAllowRes.error);
  });

  it("persists Stage 1 local signal BEFORE webhook POST, survives webhook outage, and keeps preserveWhileActive lease + deniedReadPaths active", async () => {
    const jobId = "job_stage1_and_blind";
    const forkSnapshotsDir = path.join(orcaRoot, ".tmp", "fork-snapshots");
    const frozenSamplePath = path.join(roDir, "frozen-sample.md");
    const publicGuidePath = path.join(roDir, "public-guide.md");
    fs.mkdirSync(forkSnapshotsDir, { recursive: true });
    fs.writeFileSync(path.join(forkSnapshotsDir, "item-7.md"), "Confidential dialogue context\n", "utf8");
    fs.writeFileSync(frozenSamplePath, "Frozen answer sample secret\n", "utf8");
    fs.writeFileSync(publicGuidePath, "Public schema specification\n", "utf8");

    const nowMs = Date.now();
    const pastInitialExpiryLease = {
      jobId,
      generation: 2,
      worktreePath: wtDir,
      allowWrite: true,
      enableFixedJobs: false,
      preserveWhileActive: true,
      deniedReadPaths: [forkSnapshotsDir, frozenSamplePath],
      createdAt: nowMs - 3 * 60 * 60 * 1000,
      lastActivityAt: nowMs - 2 * 60 * 60 * 1000,
      ttlMs: 45 * 60 * 1000,
      // Initial 45m TTL already elapsed during ask wait, but preserveWhileActive=true keeps it alive!
      expiresAt: nowMs - 75 * 60 * 1000,
      revokedAt: null
    };
    const leasePath = path.join(leasesDir, `${jobId}.json`);
    fs.writeFileSync(leasePath, JSON.stringify(pastInitialExpiryLease, null, 2), "utf8");

    const active = loadActiveLeases(leasesDir, nowMs, fakeHome);
    assert.equal(active.some((l) => l.jobId === jobId), true);

    let failHook = true;
    let signalExistedDuringFetch = false;
    const webhookPayloads: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        // Verify Stage 1 file ALREADY exists on disk when the HTTP server receives the POST!
        signalExistedDuringFetch = fs.existsSync(path.join(jobsDir, `${jobId}.gen2.done.json`));
        if (failHook) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        webhookPayloads.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const policy = createSecurityPolicy({
        homeDir: fakeHome,
        orcaHomeDir: orcaRoot,
        readOnlyRoots: [roDir, path.join(orcaRoot, ".tmp")],
        writableRoots: [],
        leasesDir,
        jobsDir,
        orcaWebhookUrl: `http://127.0.0.1:${addr.port}/orca-hook`
      });

      // 1. Blind / deniedReadPaths blocks direct read_file on fork-snapshots and frozen sample
      for (const blockedTarget of [
        path.join(forkSnapshotsDir, "item-7.md"),
        frozenSamplePath
      ]) {
        const blockedRead = await handleToolRequest(
          {
            type: "tool_request",
            requestId: `blind_block_${blockedTarget}`,
            tool: "read_file",
            args: { path: blockedTarget },
            workspaces: [],
            commandTimeoutMs: 5000
          },
          policy
        );
        assert.equal(blockedRead.ok, false);
        assert.match(blockedRead.error ?? "", /deniedReadPaths/i);
      }

      // 2. Parent directory list_dir, find_files, and grep_search do NOT leak deniedReadPaths
      const listRo = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "blind_list",
          tool: "list_dir",
          args: { path: roDir },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(listRo.ok, true, listRo.error);
      const listedNames = ((listRo.result as { entries: Array<{ name: string }> }).entries).map((e) => e.name);
      assert.equal(listedNames.includes("frozen-sample.md"), false);
      assert.equal(listedNames.includes("public-guide.md"), true);

      const findTmp = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "blind_find",
          tool: "find_files",
          args: { path: path.join(orcaRoot, ".tmp"), pattern: "*.md" },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(findTmp.ok, true, findTmp.error);
      const foundFiles = (findTmp.result as { files: string[] }).files;
      assert.equal(foundFiles.some((f) => f.includes("item-7.md")), false);

      const grepRo = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "blind_grep",
          tool: "grep_search",
          args: { path: roDir, query: "Frozen answer sample" },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(grepRo.ok, true, grepRo.error);
      assert.equal((grepRo.result as { count: number }).count, 0);

      // 3. Preserved lease past initial 45m TTL still permits writing inside wtDir and renews sliding activity
      const outArt = path.join(wtDir, "result.txt");
      const writeWt = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "lease_preserved_write",
          tool: "write_file",
          args: { path: outArt, content: "verified output from gen 2\n" },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(writeWt.ok, true, writeWt.error);
      const updatedLeaseAfterTouch = JSON.parse(fs.readFileSync(leasePath, "utf8")) as {
        expiresAt: number;
        lastActivityAt: number;
        revokedAt: number | null;
      };
      assert.ok(updatedLeaseAfterTouch.expiresAt > nowMs);
      assert.ok(updatedLeaseAfterTouch.lastActivityAt >= nowMs);
      assert.equal(updatedLeaseAfterTouch.revokedAt, null);

      // 4. Webhook 502 failure still leaves Stage 1 local signal file with webhookDelivered: false
      const wh502 = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "stage1_502",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `7:${jobId}:g2`,
            summary: "Gen 2 finished while webhook temporarily down",
            artifact_path: outArt,
            outcome: "succeeded"
          },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(wh502.ok, false);
      assert.equal(signalExistedDuringFetch, true);
      const sigFile = path.join(jobsDir, `${jobId}.gen2.done.json`);
      assert.equal(fs.existsSync(sigFile), true);
      const sig502 = JSON.parse(fs.readFileSync(sigFile, "utf8")) as Record<string, unknown>;
      assert.equal(sig502.webhookDelivered, false);
      assert.equal(sig502.generation, 2);
      assert.equal(sig502.item_or_task_id, `7:${jobId}:g2`);

      // 5. Webhook 200 succeeds, marks webhookDelivered: true, and NEVER revokes lease
      failHook = false;
      const wh200 = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "stage1_200",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `7:${jobId}:g2`,
            summary: "Gen 2 webhook retry succeeded",
            artifact_path: outArt,
            outcome: "succeeded"
          },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(wh200.ok, true, wh200.error);
      const sig200 = JSON.parse(fs.readFileSync(sigFile, "utf8")) as Record<string, unknown>;
      assert.equal(sig200.webhookDelivered, true);
      assert.equal(webhookPayloads.length, 1);
      assert.equal(webhookPayloads[0]?.generation, 2);
      assert.equal(webhookPayloads[0]?.item_or_task_id, `7:${jobId}:g2`);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);

      // Explicit touchLeaseActivity helper test
      assert.equal(touchLeaseActivity(leasesDir, wtDir, Date.now() + 1000, fakeHome), true);
    } finally {
      server.close();
    }
  });
});

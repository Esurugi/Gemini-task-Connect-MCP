import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Workspace } from "@gemini-mcp/shared";
import {
  getDefaultAllowedRootsPath,
  loadAllowedRootsFile,
  mergeClientConfig,
  validateClientToken,
  validateWebhookUrl
} from "./config.js";
import {
  buildDefaultFixedJobActions,
  createSecurityPolicy,
  expandHomePath,
  getDefaultFixedActionsScriptPath,
  getDefaultJobsDir,
  revokeLease,
  validateGitReadonlyArgs
} from "./security.js";
import { handleToolRequest, resolvePlatformSpawnSpec } from "./tools.js";

describe("gemini-agent-mcp Client Security Boundary & Phase 3 Refactor Tests", () => {
  let tmpRoot: string;
  let roDir: string;
  let rwDir: string;
  let outsideDir: string;
  let fakeHome: string;
  let dummyWorkspaces: Workspace[];

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-sec-"));
    roDir = path.join(tmpRoot, "ro-repo");
    rwDir = path.join(tmpRoot, "rw-sandbox");
    outsideDir = path.join(tmpRoot, "outside");
    fakeHome = path.join(tmpRoot, "fake-home");

    fs.mkdirSync(path.join(roDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(rwDir, ".git"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".orca", "bots", "bot-alpha"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".orca", "bots", "bot-relay"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".orca", ".tmp", "scratch"), { recursive: true });

    fs.writeFileSync(path.join(roDir, "README.md"), "# ReadOnly Repo\nline2\n", "utf8");
    fs.writeFileSync(path.join(roDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    fs.writeFileSync(path.join(rwDir, ".git", "config"), "[core]\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n", "utf8");

    fs.writeFileSync(path.join(fakeHome, ".orca", "bots", "bot-alpha", "SOUL.md"), "# Dummy Bot Alpha Soul\n", "utf8");
    fs.writeFileSync(path.join(fakeHome, ".orca", "bots", "bot-alpha", "MEMORY.md"), "# Dummy Bot Alpha Memory\n", "utf8");
    fs.writeFileSync(
      path.join(fakeHome, ".orca", "bots", "bot-alpha", "bot-role.json"),
      JSON.stringify({ role: "coordinator" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(fakeHome, ".orca", "bots", "bot-relay", "SOUL.md"),
      "# Dummy Relay Soul\n",
      "utf8"
    );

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
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  });

  it("allows reading non-secret files under read_only_roots", async () => {
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir]
    });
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
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir]
    });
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
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir]
    });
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

  it("rejects writing inside read_only_roots and path traversal / symlink escape (Able to fail)", async () => {
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir]
    });
    const roWrite = await handleToolRequest(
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
    assert.equal(roWrite.ok, false);
    assert.match(roWrite.error ?? "", /outside allowed root boundaries/i);

    const travWrite = await handleToolRequest(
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
    assert.equal(travWrite.ok, false);
    assert.match(travWrite.error ?? "", /outside allowed root boundaries/i);

    const linkPath = path.join(rwDir, "escape-link");
    let linkCreated = false;
    try {
      fs.symlinkSync(outsideDir, linkPath, "junction");
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      const symRes = await handleToolRequest(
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
      assert.equal(symRes.ok, false);
      assert.match(symRes.error ?? "", /outside allowed root boundaries/i);
    }
  });

  it("defaults jobsDir to the generic ~/.gemini-mcp/gemini-jobs (shared <orcaRoot>/.tmp location only via explicit orcaHomeDir/env opt-in), keeps fixedActionsScriptPath under ~/.gemini-mcp/scripts, honors env overrides, and requires explicit orcaDefaultBot for CLI fallback (Able to fail)", async () => {
    const prevJobs = process.env.GEMINI_MCP_JOBS_DIR;
    const prevCompatJobs = process.env.ORCA_GEMINI_JOBS_DIR;
    const prevOrcaRoot = process.env.ORCA_ROOT;
    const prevOrcaHome = process.env.ORCA_HOME;
    const prevTmpDir = process.env.ORCA_TMP_DIR;
    const prevOmpDir = process.env.ORCA_OMP_TASKS_DIR;
    const prevScript1 = process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT;
    const prevScript2 = process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT;
    const prevScript3 = process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT;
    delete process.env.GEMINI_MCP_JOBS_DIR;
    delete process.env.ORCA_GEMINI_JOBS_DIR;
    delete process.env.ORCA_ROOT;
    delete process.env.ORCA_HOME;
    delete process.env.ORCA_TMP_DIR;
    delete process.env.ORCA_OMP_TASKS_DIR;
    delete process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT;
    delete process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT;
    delete process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT;
    try {
      const defaultDir = getDefaultJobsDir(fakeHome);
      assert.equal(defaultDir, path.join(fakeHome, ".gemini-mcp", "gemini-jobs"));
      assert.equal(defaultDir.includes(".omp-tasks"), false);
      assert.equal(defaultDir.includes(".orca"), false);
      // Explicit orcaHomeDir opt-in still resolves the shared location.
      assert.equal(
        getDefaultJobsDir(fakeHome, path.join(fakeHome, ".orca")),
        path.join(fakeHome, ".orca", ".tmp", "gemini-jobs")
      );

      process.env.ORCA_GEMINI_JOBS_DIR = "~/.gemini-mcp/compat-jobs";
      assert.equal(getDefaultJobsDir(fakeHome), path.join(fakeHome, ".gemini-mcp", "compat-jobs"));

      process.env.GEMINI_MCP_JOBS_DIR = "~/.gemini-mcp/custom-jobs";
      assert.equal(getDefaultJobsDir(fakeHome), path.join(fakeHome, ".gemini-mcp", "custom-jobs"));

      const defaultScript = getDefaultFixedActionsScriptPath(fakeHome);
      assert.equal(defaultScript, path.join(fakeHome, ".gemini-mcp", "scripts", "fixed-actions.mjs"));
      assert.equal(defaultScript.includes(".orca"), false);

      process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT = "~/.gemini-mcp/scripts/compat-fixed.mjs";
      assert.equal(
        getDefaultFixedActionsScriptPath(fakeHome),
        path.join(fakeHome, ".gemini-mcp", "scripts", "compat-fixed.mjs")
      );
      process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT = "~/.gemini-mcp/scripts/orca-fixed.mjs";
      assert.equal(
        getDefaultFixedActionsScriptPath(fakeHome),
        path.join(fakeHome, ".gemini-mcp", "scripts", "orca-fixed.mjs")
      );
      process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT = "~/.gemini-mcp/scripts/primary-fixed.mjs";
      assert.equal(
        getDefaultFixedActionsScriptPath(fakeHome),
        path.join(fakeHome, ".gemini-mcp", "scripts", "primary-fixed.mjs")
      );
    } finally {
      const restore = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore("GEMINI_MCP_JOBS_DIR", prevJobs);
      restore("ORCA_GEMINI_JOBS_DIR", prevCompatJobs);
      restore("ORCA_ROOT", prevOrcaRoot);
      restore("ORCA_HOME", prevOrcaHome);
      restore("ORCA_TMP_DIR", prevTmpDir);
      restore("ORCA_OMP_TASKS_DIR", prevOmpDir);
      restore("GEMINI_MCP_FIXED_ACTIONS_SCRIPT", prevScript1);
      restore("GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT", prevScript2);
      restore("ORCA_GEMINI_FIXED_ACTIONS_SCRIPT", prevScript3);
    }

    const emptyBotPolicy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      orcaWebhookUrl: "",
      orcaDryRun: true
    });
    assert.equal(emptyBotPolicy.orcaDefaultBot, "");
    const missingBotRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "cli_missing_bot",
        tool: "notify_orca_done",
        args: { item_or_task_id: "1", summary: "cli fallback without bot", outcome: "succeeded" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      emptyBotPolicy
    );
    assert.equal(missingBotRes.ok, false);
    assert.match(missingBotRes.error ?? "", /orcaDefaultBot is empty/i);

    const configuredBotPolicy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir],
      orcaDefaultBot: "bot-alpha",
      orcaWebhookUrl: "",
      orcaDryRun: true
    });
    const okBotRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "cli_ok_bot",
        tool: "notify_orca_done",
        args: { item_or_task_id: "1", summary: "cli fallback with explicit bot", outcome: "succeeded" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      configuredBotPolicy
    );
    assert.equal(okBotRes.ok, true, okBotRes.error);
    assert.deepEqual(
      (okBotRes.result as { args: string[] }).args.slice(0, 4),
      ["orchestration", "send", "--to", "bot:bot-alpha"]
    );
  });

  it("expands leading ~ / ~/ / ~\\ across all MCP tools and blocks ~ escapes outside allowed roots (Able to fail)", async () => {
    assert.equal(expandHomePath("~", fakeHome), fakeHome);
    assert.equal(expandHomePath("~/projects/app", fakeHome), path.join(fakeHome, "projects", "app"));
    assert.equal(expandHomePath("~\\.orca\\.tmp\\scratch", fakeHome), path.join(fakeHome, ".orca", ".tmp", "scratch"));

    const homeRoRepo = path.join(fakeHome, "repo-ro");
    const homeRwScratch = path.join(fakeHome, ".orca", ".tmp", "scratch");
    const leasesDir = path.join(fakeHome, ".gemini-mcp", "leases");
    const fixedJobsDir = path.join(fakeHome, ".gemini-mcp", "fixed-jobs");
    fs.mkdirSync(homeRoRepo, { recursive: true });
    fs.mkdirSync(homeRwScratch, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(fixedJobsDir, { recursive: true });

    execFileSync("git", ["init", "-q"], { cwd: homeRoRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: homeRoRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: homeRoRepo });
    fs.writeFileSync(path.join(homeRoRepo, "hello.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "hello.ts"], { cwd: homeRoRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: homeRoRepo });

    const mockFixedScript = path.join(tmpRoot, "tilde-fixed-script.mjs");
    fs.writeFileSync(
      mockFixedScript,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
      "utf8"
    );
    const actions = buildDefaultFixedJobActions(mockFixedScript);

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: path.join(fakeHome, ".orca"),
      readOnlyRoots: ["~/repo-ro"],
      writableRoots: ["~/.orca/.tmp/scratch"],
      leasesDir: "~/.gemini-mcp/leases",
      fixedJobsDir: "~/.gemini-mcp/fixed-jobs",
      fixedJobActions: actions,
      enableFixedJobs: true,
      orcaDryRun: true,
      orcaWebhookUrl: "https://example.orca.local/hooks/tok"
    });

    const wRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_w",
        tool: "write_file",
        args: { path: "~/.orca/.tmp/scratch/note.md", content: "alpha\nbeta\n" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(wRes.ok, true, wRes.error);

    const eRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_e",
        tool: "edit_file",
        args: { path: "~\\.orca\\.tmp\\scratch\\note.md", target: "beta", replacement: "gamma" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(eRes.ok, true, eRes.error);

    const rRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_r",
        tool: "read_file",
        args: { path: "~/.orca/.tmp/scratch/note.md" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(rRes.ok, true, rRes.error);
    assert.match(JSON.stringify(rRes.result), /gamma/);

    const lRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_l",
        tool: "list_dir",
        args: { path: "~/repo-ro" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(lRes.ok, true, lRes.error);

    const fRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_f",
        tool: "find_files",
        args: { path: "~/repo-ro", pattern: "*.ts" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fRes.ok, true, fRes.error);
    assert.equal((fRes.result as { count: number }).count, 1);

    const gRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_g",
        tool: "grep_search",
        args: { path: "~/repo-ro", query: "export const x" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(gRes.ok, true, gRes.error);
    assert.equal((gRes.result as { count: number }).count, 1);

    const gitRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_git",
        tool: "git_readonly",
        args: { subcommand: "status", path: "~/repo-ro" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(gitRes.ok, true, gitRes.error);

    const nRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_notify",
        tool: "notify_orca_done",
        args: {
          item_or_task_id: "1:tilde_job:g1",
          summary: "tilde artifact ok",
          artifact_path: "~/.orca/.tmp/scratch/note.md",
          outcome: "succeeded"
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(nRes.ok, true, nRes.error);

    fs.writeFileSync(path.join(homeRwScratch, "snap.md"), "# Snapshot\n", "utf8");
    const fjRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_fj",
        tool: "start_fixed_job",
        args: {
          action: "commit_push_pr",
          worktree_path: "~/.orca/.tmp/scratch",
          fork_snapshot: "~/.orca/.tmp/scratch/snap.md",
          dry_run: true
        },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fjRes.ok, true, fjRes.error);
    const fJobId = (fjRes.result as { job_id: string }).job_id;

    const fjOut = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_fj_out",
        tool: "get_fixed_job_output",
        args: { job_id: fJobId, wait_ms: 3000 },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fjOut.ok, true, fjOut.error);
    assert.equal((fjOut.result as { exit_code: number }).exit_code, 0);

    fs.mkdirSync(path.join(fakeHome, "private-dir"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, "private-dir", "notes.txt"), "secret\n", "utf8");
    const badTilde = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "tilde_bad",
        tool: "read_file",
        args: { path: "~/private-dir/notes.txt" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(badTilde.ok, false);
    assert.match(badTilde.error ?? "", /outside allowed root boundaries/i);
  });

  it("keeps allowedRootsPath opt-in (null by default) and dynamically loads an explicitly configured allowed-roots JSON per request without restart, honors env overrides, falls back when absent, and fails closed on corrupt JSON (Able to fail)", async () => {
    const allowedRootsFile = path.join(fakeHome, ".gemini-mcp", "allowed-roots.json");
    fs.rmSync(allowedRootsFile, { force: true });

    const fallbackRo = path.join(fakeHome, "fallback-ro");
    const fallbackRw = path.join(fakeHome, "fallback-rw");
    const dynRo1 = path.join(fakeHome, "dyn-ro-1");
    const dynRo2 = path.join(fakeHome, "dyn-ro-2");
    const dynRw1 = path.join(fakeHome, "dyn-rw-1");
    for (const d of [fallbackRo, fallbackRw, dynRo1, dynRo2, dynRw1]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "info.txt"), `from ${path.basename(d)}\n`, "utf8");
    }

    const prevPrimaryAllowed = process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH;
    const prevCompatAllowed = process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH;
    delete process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH;
    delete process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH;
    try {
      assert.equal(getDefaultAllowedRootsPath(fakeHome), null);
      assert.equal(createSecurityPolicy({ homeDir: fakeHome }).allowedRootsPath, null);

      process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH = "~/.gemini-mcp/compat-allowed-roots.json";
      assert.equal(
        getDefaultAllowedRootsPath(fakeHome),
        path.join(fakeHome, ".gemini-mcp", "compat-allowed-roots.json")
      );
      process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH = "~/.gemini-mcp/allowed-roots.json";
      assert.equal(getDefaultAllowedRootsPath(fakeHome), allowedRootsFile);
    } finally {
      if (prevPrimaryAllowed === undefined) {
        delete process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH;
      } else {
        process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH = prevPrimaryAllowed;
      }
      if (prevCompatAllowed === undefined) {
        delete process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH;
      } else {
        process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH = prevCompatAllowed;
      }
    }
    assert.equal(loadAllowedRootsFile(allowedRootsFile, fakeHome), null);

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: path.join(fakeHome, ".orca"),
      allowedRootsPath: allowedRootsFile,
      readOnlyRoots: [fallbackRo],
      writableRoots: [fallbackRw]
    });

    const fbRead = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dyn_fb",
        tool: "read_file",
        args: { path: path.join(fallbackRo, "info.txt") },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fbRead.ok, true, fbRead.error);

    fs.mkdirSync(path.dirname(allowedRootsFile), { recursive: true });
    fs.writeFileSync(
      allowedRootsFile,
      "\uFEFF" +
        JSON.stringify(
          {
            readOnlyRoots: ["~/dyn-ro-1"],
            writableRoots: ["~/dyn-rw-1"]
          },
          null,
          2
        ),
      "utf8"
    );

    const dynRead1 = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dyn_r1",
        tool: "read_file",
        args: { path: "~/dyn-ro-1/info.txt" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(dynRead1.ok, true, dynRead1.error);

    const staleFallbackBlocked = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dyn_stale",
        tool: "read_file",
        args: { path: path.join(fallbackRo, "info.txt") },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(staleFallbackBlocked.ok, false);

    fs.writeFileSync(
      allowedRootsFile,
      JSON.stringify(
        {
          readOnlyRoots: ["~/dyn-ro-1", "~/dyn-ro-2"],
          writableRoots: ["~/dyn-rw-1"]
        },
        null,
        2
      ),
      "utf8"
    );
    const dynRead2 = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dyn_r2",
        tool: "read_file",
        args: { path: "~/dyn-ro-2/info.txt" },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(dynRead2.ok, true, dynRead2.error);

    const prevEnvRo = process.env.GEMINI_MCP_READ_ONLY_ROOTS;
    process.env.GEMINI_MCP_READ_ONLY_ROOTS = "~/fallback-ro";
    try {
      const envOverrideRead = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "dyn_env_ro",
          tool: "read_file",
          args: { path: "~/fallback-ro/info.txt" },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(envOverrideRead.ok, true, envOverrideRead.error);
    } finally {
      if (prevEnvRo === undefined) {
        delete process.env.GEMINI_MCP_READ_ONLY_ROOTS;
      } else {
        process.env.GEMINI_MCP_READ_ONLY_ROOTS = prevEnvRo;
      }
    }

    fs.writeFileSync(allowedRootsFile, "{ broken json", "utf8");
    const corruptRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dyn_corrupt",
        tool: "read_file",
        args: { path: path.join(fallbackRo, "info.txt") },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(corruptRes.ok, false);
    assert.match(corruptRes.error ?? "", /Invalid JSON in allowed roots file/i);

    fs.rmSync(allowedRootsFile, { force: true });
  });

  it("allows SOUL.md/MEMORY.md in normal repos & staging dirs, but blocks real .orca/bots/<id>/{SOUL.md,MEMORY.md,bot-role.json} and *_decisions.md writes while allowing reads (Able to fail)", async () => {
    const orcaDir = path.join(fakeHome, ".orca");
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: orcaDir,
      readOnlyRoots: [roDir, orcaDir],
      writableRoots: [rwDir, orcaDir]
    });

    for (const allowedTarget of [
      path.join(rwDir, "docs", "MEMORY.md"),
      path.join(rwDir, "SOUL.md"),
      path.join(rwDir, "staging-work", "bots", "bot-alpha", "SOUL.md"),
      path.join(orcaDir, ".tmp", "staging", "bots", "bot-alpha", "SOUL.md")
    ]) {
      const okWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `allow_${allowedTarget}`,
          tool: "write_file",
          args: { path: allowedTarget, content: "# Allowed staging or project doc\n" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(okWrite.ok, true, `Expected write allowed for ${allowedTarget}, got: ${okWrite.error}`);
    }

    for (const blockedBotFile of [
      path.join(orcaDir, "bots", "bot-alpha", "SOUL.md"),
      path.join(orcaDir, "bots", "bot-alpha", "soul.md"),
      path.join(orcaDir, "bots", "bot-alpha", "MEMORY.md"),
      path.join(orcaDir, "bots", "bot-alpha", "bot-role.json"),
      path.join(orcaDir, "bots", "bot-relay", "SOUL.md"),
      path.join(orcaDir, "bots", "bot-relay", "bot-role.json")
    ]) {
      const wBlocked = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `bot_block_${blockedBotFile}`,
          tool: "write_file",
          args: { path: blockedBotFile, content: "pwn" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(wBlocked.ok, false, `Expected bot protection block for ${blockedBotFile}`);
      assert.match(wBlocked.error ?? "", /Protected Orca bot definition/i);
    }

    const editBotBlocked = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "bot_edit_block",
        tool: "edit_file",
        args: {
          path: path.join(orcaDir, "bots", "bot-alpha", "SOUL.md"),
          target: "Dummy Bot Alpha Soul",
          replacement: "Hijacked"
        },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(editBotBlocked.ok, false);
    assert.match(editBotBlocked.error ?? "", /Protected Orca bot definition/i);

    const botSymlinkDir = path.join(rwDir, "link-to-bot-alpha");
    let botLinkCreated = false;
    try {
      fs.symlinkSync(path.join(orcaDir, "bots", "bot-alpha"), botSymlinkDir, "junction");
      botLinkCreated = true;
    } catch {
      botLinkCreated = false;
    }
    if (botLinkCreated) {
      const symBotWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "bot_sym_block",
          tool: "write_file",
          args: { path: path.join(botSymlinkDir, "SOUL.md"), content: "bypass" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(symBotWrite.ok, false);
      assert.match(symBotWrite.error ?? "", /Protected Orca bot definition/i);
    }

    const orcaDecisions = path.join(orcaDir, "docs", ".orca_decisions.md");
    const projDecisions = path.join(rwDir, "docs", "sample_decisions.md");
    fs.mkdirSync(path.dirname(orcaDecisions), { recursive: true });
    fs.mkdirSync(path.dirname(projDecisions), { recursive: true });
    fs.writeFileSync(orcaDecisions, "# Orca Decisions\n- D-001: keep white ops\n", "utf8");
    fs.writeFileSync(projDecisions, "# Sample Decisions\n- D-002: sample architecture\n", "utf8");

    for (const decPath of [orcaDecisions, projDecisions, path.join(rwDir, "UPPER_DECISIONS.MD")]) {
      const wDec = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `dec_w_${decPath}`,
          tool: "write_file",
          args: { path: decPath, content: "direct tamper" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(wDec.ok, false, `Expected decision log write block for ${decPath}`);
      assert.match(wDec.error ?? "", /Protected decision log/i);
    }

    const eDec = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dec_e",
        tool: "edit_file",
        args: { path: projDecisions, target: "sample architecture", replacement: "tampered" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(eDec.ok, false);
    assert.match(eDec.error ?? "", /Protected decision log/i);

    const rBot = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "bot_r",
        tool: "read_file",
        args: { path: path.join(orcaDir, "bots", "bot-alpha", "SOUL.md") },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(rBot.ok, true, rBot.error);

    const rDec = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dec_r",
        tool: "read_file",
        args: { path: orcaDecisions },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(rDec.ok, true, rDec.error);
    assert.match(JSON.stringify(rDec.result), /keep white ops/);

    const gDec = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "dec_g",
        tool: "grep_search",
        args: { path: path.dirname(projDecisions), query: "sample architecture" },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(gDec.ok, true, gDec.error);
    assert.equal((gDec.result as { count: number }).count, 1);
  });

  it("uses --no-ext-diff in git_readonly so diff/status/log succeed even when diff.external is broken, and rejects bad subcommands (Able to fail)", async () => {
    assert.deepEqual(validateGitReadonlyArgs("diff", false, undefined), ["diff", "--no-ext-diff"]);
    assert.deepEqual(validateGitReadonlyArgs("diff", true, undefined), ["diff", "--no-ext-diff", "--staged"]);
    assert.deepEqual(validateGitReadonlyArgs("log", false, 5), ["log", "--no-ext-diff", "-n", "5", "--oneline"]);

    const gitRepo = path.join(tmpRoot, "git-ext-diff-repo");
    fs.mkdirSync(gitRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
    execFileSync("git", ["config", "diff.external", "/nonexistent/broken-external-diff"], { cwd: gitRepo });

    const trackedFile = path.join(gitRepo, "app.ts");
    fs.writeFileSync(trackedFile, "const v = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: gitRepo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: gitRepo });
    fs.writeFileSync(trackedFile, "const v = 2;\n", "utf8");

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [gitRepo],
      writableRoots: [rwDir]
    });

    const diffRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "git_diff_ok",
        tool: "git_readonly",
        args: { subcommand: "diff", path: gitRepo },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(diffRes.ok, true, diffRes.error);
    assert.match((diffRes.result as { stdout: string }).stdout, /\+const v = 2;/);

    const fileDiffRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "git_file_diff_ok",
        tool: "git_readonly",
        args: { subcommand: "diff", path: trackedFile },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(fileDiffRes.ok, true, fileDiffRes.error);
    assert.match((fileDiffRes.result as { stdout: string }).stdout, /\+const v = 2;/);

    const logRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "git_log_ok",
        tool: "git_readonly",
        args: { subcommand: "log", path: gitRepo, limit: 5 },
        workspaces: [],
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(logRes.ok, true, logRes.error);
    assert.match((logRes.result as { stdout: string }).stdout, /initial/);

    for (const bad of ["commit", "reset", "-c", "push"]) {
      const res = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `g_${bad}`,
          tool: "git_readonly",
          args: { subcommand: bad, path: gitRepo },
          workspaces: [],
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(res.ok, false, `Expected failure for git ${bad}`);
      assert.match(res.error ?? "", /rejected subcommand/i);
    }
  });

  it("strictly validates 3-value outcome & :g<generation>, persists Stage 1 signal BEFORE webhook POST, and NEVER self-revokes active lease (Able to fail)", async () => {
    const leasesDir = path.join(tmpRoot, "strict-leases");
    const jobsDir = path.join(tmpRoot, "strict-jobs");
    const wtDir = path.join(tmpRoot, "strict-wt");
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const jobId = "gem_strict_01";
    const leasePath = path.join(leasesDir, `${jobId}.json`);
    fs.writeFileSync(
      leasePath,
      JSON.stringify({
        jobId,
        generation: 1,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        preserveWhileActive: true,
        fixedActions: buildDefaultFixedJobActions(),
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    let shouldFailWebhook = true;
    const received: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        if (shouldFailWebhook) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "temporary outage" }));
          return;
        }
        received.push(JSON.parse(body) as Record<string, unknown>);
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
        homeDir: fakeHome,
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        leasesDir,
        jobsDir,
        orcaWebhookUrl: webhookUrl
      });

      for (const badOutcome of [
        "cancelled",
        "partial",
        "done",
        "success",
        "",
        "   ",
        null,
        123,
        undefined
      ]) {
        const badRes = await handleToolRequest(
          {
            type: "tool_request",
            requestId: `bad_outcome_${String(badOutcome)}`,
            tool: "notify_orca_done",
            args: {
              item_or_task_id: `1:${jobId}:g1`,
              summary: "Attempt with invalid outcome",
              outcome: badOutcome
            },
            workspaces: dummyWorkspaces,
            commandTimeoutMs: 5000
          },
          policy
        );
        assert.equal(badRes.ok, false, `Expected failure for outcome=${String(badOutcome)}`);
        assert.match(badRes.error ?? "", /Invalid outcome/i);
      }

      const omittedOutcomeRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "bad_outcome_omitted_key",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `1:${jobId}:g1`,
            summary: "Attempt with omitted outcome key"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(omittedOutcomeRes.ok, false, "Expected failure when outcome key is omitted");
      assert.match(omittedOutcomeRes.error ?? "", /Invalid outcome/i);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen1.done.json`)), false);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);

      // Stage 1 signal is persisted BEFORE Webhook POST; on HTTP 503 it survives with webhookDelivered: false and lease intact
      const failWhRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_503",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `item-1:${jobId}:g1`,
            summary: "Completed work; trying webhook while server is 503",
            outcome: "succeeded"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(failWhRes.ok, false);
      assert.match(failWhRes.error ?? "", /HTTP 503/);
      const sigPath = path.join(jobsDir, `${jobId}.gen1.done.json`);
      assert.equal(fs.existsSync(sigPath), true);
      const pendingSig = JSON.parse(fs.readFileSync(sigPath, "utf8")) as Record<string, unknown>;
      assert.equal(pendingSig.generation, 1);
      assert.equal(pendingSig.webhookDelivered, false);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);

      const recoveryWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_recovery_write",
          tool: "write_file",
          args: { path: path.join(wtDir, "still-writable.txt"), content: "preserved!\n" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(recoveryWrite.ok, true, recoveryWrite.error);

      // Retry after webhook recovers (HTTP 200) -> updates webhookDelivered: true AND still preserves lease until settle!
      shouldFailWebhook = false;
      const okWhRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_200",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `item-1:${jobId}:g1`,
            summary: "Retry succeeded after webhook recovery",
            outcome: "succeeded"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(okWhRes.ok, true, okWhRes.error);
      const okOut = okWhRes.result as { mode: string; outcome: string; leaseRevoked: boolean };
      assert.equal(okOut.mode, "webhook");
      assert.equal(okOut.outcome, "succeeded");
      assert.equal(okOut.leaseRevoked, false);
      const deliveredSig = JSON.parse(fs.readFileSync(sigPath, "utf8")) as Record<string, unknown>;
      assert.equal(deliveredSig.webhookDelivered, true);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);
      assert.equal(received.length, 1);
      assert.equal(received[0]?.outcome, "succeeded");
      assert.equal(received[0]?.item_or_task_id, `1:${jobId}:g1`);
      assert.equal(received[0]?.job_id, jobId);
      assert.equal(received[0]?.generation, 1);

      // Lease is only revoked when explicit settlement runs
      assert.equal(revokeLease(leasesDir, jobId, Date.now(), fakeHome), true);
      const postSettleWrite = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "wh_post_settle_write",
          tool: "write_file",
          args: { path: path.join(wtDir, "after-settle.txt"), content: "blocked" },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(postSettleWrite.ok, false);
    } finally {
      server.close();
    }
  });

  it("blocks .githooks, .vscode, .gitmodules, and top-level HEAD even inside writable_roots (Able to fail)", async () => {
    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [rwDir]
    });
    for (const rel of [
      path.join(".githooks", "pre-commit"),
      path.join(".vscode", "tasks.json"),
      ".gitmodules",
      path.join(".git", "config"),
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

  it("supports notify_orca_done outcome='ask' (keeps lease active, writes .gen<N>.ask.json, notifies webhook) and local_signal mode without self-revoking lease", async () => {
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
        generation: 1,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        preserveWhileActive: true,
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
        homeDir: fakeHome,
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
            item_or_task_id: `${jobId}:g1`,
            summary: "仕様分岐A/Bのどちらを採用しますか？",
            outcome: "ask"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(askRes.ok, true, askRes.error);
      const askOut = askRes.result as { mode: string; outcome: string; leaseRevoked: boolean };
      assert.equal(askOut.mode, "webhook");
      assert.equal(askOut.outcome, "ask");
      assert.equal(askOut.leaseRevoked, false);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen1.ask.json`)), true);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen1.done.json`)), false);
      assert.equal(receivedPayloads.length, 1);
      assert.equal(receivedPayloads[0]?.event, "gemini_task_ask");
      assert.equal(receivedPayloads[0]?.generation, 1);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);

      const localPolicy = createSecurityPolicy({
        homeDir: fakeHome,
        readOnlyRoots: [roDir],
        writableRoots: [rwDir],
        leasesDir,
        jobsDir,
        orcaWebhookUrl: ""
      });
      const localDone = await handleToolRequest(
        {
          type: "tool_request",
          requestId: "local_sig_done",
          tool: "notify_orca_done",
          args: {
            item_or_task_id: `${jobId}:g2`,
            summary: "Local signal completion",
            outcome: "succeeded"
          },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        localPolicy
      );
      assert.equal(localDone.ok, true, localDone.error);
      assert.equal((localDone.result as { mode: string; leaseRevoked: boolean }).mode, "local_signal");
      assert.equal((localDone.result as { mode: string; leaseRevoked: boolean }).leaseRevoked, false);
      assert.equal(fs.existsSync(path.join(jobsDir, `${jobId}.gen2.done.json`)), true);
      assert.equal(JSON.parse(fs.readFileSync(leasePath, "utf8")).revokedAt, null);
    } finally {
      server.close();
    }
  });

  it("rejects deprecated start_fixed_job actions (omp_run, local_hand) fail-closed, validates typed args, and persists fixedJobs across restarts (Able to fail)", async () => {
    const leasesDir = path.join(tmpRoot, "fj-leases");
    const fixedJobsDir = path.join(tmpRoot, "fj-persist");
    const wtDir = path.join(tmpRoot, "fj-wt");
    fs.mkdirSync(leasesDir, { recursive: true });
    fs.mkdirSync(fixedJobsDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const anchorFile = path.join(wtDir, "anchor.json");
    const gitmodulesFile = path.join(wtDir, ".gitmodules");
    fs.writeFileSync(anchorFile, JSON.stringify({ taskId: "1:t1" }), "utf8");
    fs.writeFileSync(gitmodulesFile, "[submodule]\n", "utf8");

    const mockActionScript = path.join(tmpRoot, "mock-fixed-actions.mjs");
    fs.writeFileSync(
      mockActionScript,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
      "utf8"
    );

    const actions = buildDefaultFixedJobActions(mockActionScript);
    assert.equal(actions.omp_run, undefined);
    assert.equal(actions.local_hand, undefined);
    for (const key of ["shipping_gate", "commit_push_pr", "check_pr_gate"]) {
      assert.ok(actions[key], `Missing default action ${key}`);
      assert.equal(path.isAbsolute(actions[key]!.args[0]!), true);
    }

    const legacyActions = {
      ...actions,
      omp_run: { command: process.execPath, args: [mockActionScript, "omp_run"] },
      local_hand: { command: process.execPath, args: [mockActionScript, "local_hand"] }
    };

    const jobId = "gem_fj_typed";
    fs.writeFileSync(
      path.join(leasesDir, `${jobId}.json`),
      JSON.stringify({
        jobId,
        worktreePath: wtDir,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: legacyActions,
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      orcaHomeDir: path.join(fakeHome, ".orca"),
      readOnlyRoots: [roDir, path.join(fakeHome, ".orca")],
      writableRoots: [rwDir],
      leasesDir,
      fixedJobsDir,
      fixedJobActions: legacyActions,
      enableFixedJobs: false
    });

    for (const depAction of ["omp_run", "local_hand"]) {
      const depRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `dep_${depAction}`,
          tool: "start_fixed_job",
          args: { action: depAction, worktree_path: wtDir },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(depRes.ok, false);
      assert.match(depRes.error ?? "", /deprecated and disabled/i);
    }

    const okStart = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "fj_ok",
        tool: "start_fixed_job",
        args: {
          action: "commit_push_pr",
          worktree_path: wtDir,
          task_id: "1:smoke",
          pr_profile: "feature",
          anchor_path: anchorFile,
          commit_message: "feat(smoke): verified single-line commit",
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
    assert.equal((okOut.result as { exit_code: number }).exit_code, 0);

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
    assert.equal((postRestartRunning.result as { status: string }).status, "interrupted_by_restart");

    const badPayloads: Array<Record<string, unknown>> = [
      { action: "shipping_gate", worktree_path: wtDir, target_files: [gitmodulesFile] },
      {
        action: "shipping_gate",
        worktree_path: wtDir,
        target_files: [path.join(fakeHome, ".orca", "bots", "bot-alpha", "SOUL.md")]
      },
      { action: "shipping_gate", worktree_path: wtDir, target_files: [path.join(outsideDir, "secret.txt")] },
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
      assert.equal(badRes.ok, false, `Expected rejection for bad payload ${i}`);
    }
  });

  it("validates tokens/webhook URLs and preserves existing config fields across partial merges", () => {
    assert.equal(validateClientToken("  gcli_abc123def456  \r\n"), "gcli_abc123def456");
    assert.throws(() => validateClientToken("<placeholder>"), /placeholder/i);
    assert.throws(() => validateClientToken("トークン_非ASCII"), /non-ASCII/i);
    assert.equal(validateWebhookUrl("  https://hooks.orca.dev/abc  "), "https://hooks.orca.dev/abc");
    assert.throws(() => validateWebhookUrl("ftp://hooks.orca.dev/abc"), /https: or http:/i);

    const merged = mergeClientConfig(
      {
        serverUrl: "https://example.workers.dev",
        clientToken: "gcli_dummy42",
        deviceId: "dev_1",
        deviceName: "pc",
        orcaDefaultBot: "bot-alpha",
        orcaWebhookUrl: "https://hooks.orca.dev/webhook_abc",
        jobsDir: "~/.orca/.tmp/gemini-jobs",
        allowedRootsPath: "~/.gemini-mcp/allowed-roots.json",
        fixedActionsScriptPath: "~/.gemini-mcp/scripts/fixed-actions.mjs"
      },
      {
        deviceName: "pc-updated"
      }
    );
    assert.equal(merged.orcaDefaultBot, "bot-alpha");
    assert.equal(merged.orcaWebhookUrl, "https://hooks.orca.dev/webhook_abc");
    assert.equal(merged.jobsDir, "~/.orca/.tmp/gemini-jobs");
    assert.equal(merged.allowedRootsPath, "~/.gemini-mcp/allowed-roots.json");
    assert.equal(merged.fixedActionsScriptPath, "~/.gemini-mcp/scripts/fixed-actions.mjs");
    assert.equal(merged.clientToken, "gcli_dummy42");
    assert.equal(merged.deviceName, "pc-updated");
  });

  it("enforces activeLease as sole fixedActions ceiling without falling back to policy.fixedJobActions even when policy.enableFixedJobs is true (Able to fail)", async () => {
    const leasesDir = path.join(tmpRoot, "ceiling-leases");
    const fixedJobsDir = path.join(tmpRoot, "ceiling-fixed-jobs");
    const streamDWorktree = path.join(tmpRoot, "ceiling-wt-stream-d");
    const noJobsLeaseWorktree = path.join(tmpRoot, "ceiling-wt-no-jobs");
    const unleasedWritable = path.join(tmpRoot, "ceiling-unleased-rw");
    for (const d of [leasesDir, fixedJobsDir, streamDWorktree, noJobsLeaseWorktree, unleasedWritable]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const mockScript = path.join(tmpRoot, "ceiling-mock-script.mjs");
    fs.writeFileSync(
      mockScript,
      "console.log(JSON.stringify({ argv: process.argv.slice(2) }));\n",
      "utf8"
    );

    const fullPolicyActions = buildDefaultFixedJobActions(mockScript);

    fs.writeFileSync(
      path.join(leasesDir, "gem_ceiling_bcd.json"),
      JSON.stringify({
        jobId: "gem_ceiling_bcd",
        worktreePath: streamDWorktree,
        allowWrite: true,
        enableFixedJobs: true,
        fixedActions: {
          test: { command: process.execPath, args: [mockScript, "lease_test"] },
          lint: { command: process.execPath, args: [mockScript, "lease_lint"] }
        },
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(leasesDir, "gem_ceiling_disabled.json"),
      JSON.stringify({
        jobId: "gem_ceiling_disabled",
        worktreePath: noJobsLeaseWorktree,
        allowWrite: true,
        enableFixedJobs: false,
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        revokedAt: null
      }),
      "utf8"
    );

    const policy = createSecurityPolicy({
      homeDir: fakeHome,
      readOnlyRoots: [roDir],
      writableRoots: [unleasedWritable],
      leasesDir,
      fixedJobsDir,
      fixedJobActions: fullPolicyActions,
      enableFixedJobs: true
    });

    for (const unpermittedAction of ["shipping_gate", "commit_push_pr", "check_pr_gate"]) {
      const blockedRes = await handleToolRequest(
        {
          type: "tool_request",
          requestId: `ceiling_block_${unpermittedAction}`,
          tool: "start_fixed_job",
          args: { action: unpermittedAction, worktree_path: streamDWorktree, dry_run: true },
          workspaces: dummyWorkspaces,
          commandTimeoutMs: 5000
        },
        policy
      );
      assert.equal(
        blockedRes.ok,
        false,
        `Expected lease ceiling rejection for '${unpermittedAction}' even with policy.enableFixedJobs=true`
      );
      assert.match(blockedRes.error ?? "", /Unknown or unpermitted fixed job action/i);
    }

    const disabledLeaseRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "ceiling_disabled_lease",
        tool: "start_fixed_job",
        args: { action: "test", worktree_path: noJobsLeaseWorktree },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(disabledLeaseRes.ok, false);
    assert.match(disabledLeaseRes.error ?? "", /Unknown or unpermitted fixed job action/i);

    const permittedLeaseRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "ceiling_ok_test",
        tool: "start_fixed_job",
        args: { action: "test", worktree_path: streamDWorktree },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(permittedLeaseRes.ok, true, permittedLeaseRes.error);
    const leaseJobOut = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "ceiling_ok_test_out",
        tool: "get_fixed_job_output",
        args: { job_id: (permittedLeaseRes.result as { job_id: string }).job_id, wait_ms: 3000 },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(leaseJobOut.ok, true, leaseJobOut.error);
    assert.equal((leaseJobOut.result as { exit_code: number }).exit_code, 0);

    const unleasedRes = await handleToolRequest(
      {
        type: "tool_request",
        requestId: "ceiling_unleased_ok",
        tool: "start_fixed_job",
        args: { action: "shipping_gate", worktree_path: unleasedWritable, dry_run: true },
        workspaces: dummyWorkspaces,
        commandTimeoutMs: 5000
      },
      policy
    );
    assert.equal(unleasedRes.ok, true, unleasedRes.error);
  });

  it("resolves Windows .exe vs .cmd/.bat executables deterministically and rejects shell metacharacters for batch wrappers (Able to fail)", () => {
    const winBinPrimary = path.join(tmpRoot, "Program Files", "nodejs");
    const winBinSecondary = path.join(tmpRoot, "win-tools");
    fs.mkdirSync(winBinPrimary, { recursive: true });
    fs.mkdirSync(winBinSecondary, { recursive: true });

    const npmCmdPath = path.join(winBinPrimary, "npm.cmd");
    const npxCmdPath = path.join(winBinPrimary, "npx.cmd");
    const gitExePath = path.join(winBinSecondary, "git.exe");
    const gitCmdShadowPath = path.join(winBinSecondary, "git.cmd");
    const orcaBatPath = path.join(winBinSecondary, "orca.bat");
    for (const f of [npmCmdPath, npxCmdPath, gitExePath, gitCmdShadowPath, orcaBatPath]) {
      fs.writeFileSync(f, "@echo off\r\n", "utf8");
    }

    const fakeComSpec = "C:\\Windows\\System32\\cmd.exe";
    const fakeNodeExe = "C:\\Program Files\\nodejs\\node.exe";
    const fakeWinEnv: NodeJS.ProcessEnv = {
      Path: `"${winBinPrimary}";${winBinSecondary}`,
      ComSpec: fakeComSpec
    };

    const nodeSpec = resolvePlatformSpawnSpec("node", ["script.mjs", "--flag"], {
      platform: "win32",
      env: fakeWinEnv,
      execPath: fakeNodeExe
    });
    assert.equal(nodeSpec.command, fakeNodeExe);
    assert.deepEqual(nodeSpec.args, ["script.mjs", "--flag"]);
    assert.equal(nodeSpec.windowsVerbatimArguments, undefined);

    const gitSpec = resolvePlatformSpawnSpec("git", ["diff", "--no-ext-diff"], {
      platform: "win32",
      env: fakeWinEnv,
      execPath: fakeNodeExe
    });
    assert.equal(gitSpec.command, gitExePath);
    assert.deepEqual(gitSpec.args, ["diff", "--no-ext-diff"]);
    assert.equal(gitSpec.windowsVerbatimArguments, undefined);

    const npmSpec = resolvePlatformSpawnSpec("npm", ["run", "typecheck"], {
      platform: "win32",
      env: fakeWinEnv,
      execPath: fakeNodeExe
    });
    assert.equal(npmSpec.command, fakeComSpec);
    assert.equal(npmSpec.windowsVerbatimArguments, true);
    assert.deepEqual(npmSpec.args, ["/d", "/s", "/c", `""${npmCmdPath}" run typecheck"`]);

    const npxWithSpaceArg = resolvePlatformSpawnSpec(
      path.join(winBinPrimary, "npx"),
      ["eslint", "src dir/index.ts"],
      {
        platform: "win32",
        env: fakeWinEnv,
        execPath: fakeNodeExe
      }
    );
    assert.equal(npxWithSpaceArg.command, fakeComSpec);
    assert.equal(npxWithSpaceArg.windowsVerbatimArguments, true);
    assert.deepEqual(npxWithSpaceArg.args, [
      "/d",
      "/s",
      "/c",
      `""${npxCmdPath}" eslint "src dir/index.ts""`
    ]);

    const batSpec = resolvePlatformSpawnSpec("orca", ["status"], {
      platform: "win32",
      env: fakeWinEnv,
      execPath: fakeNodeExe
    });
    assert.equal(batSpec.command, fakeComSpec);
    assert.equal(batSpec.windowsVerbatimArguments, true);
    assert.deepEqual(batSpec.args, ["/d", "/s", "/c", `""${orcaBatPath}" status"`]);

    const linuxSpec = resolvePlatformSpawnSpec("npm", ["test"], {
      platform: "linux",
      env: { PATH: "/usr/bin" },
      execPath: "/usr/bin/node"
    });
    assert.equal(linuxSpec.command, "npm");
    assert.deepEqual(linuxSpec.args, ["test"]);
    assert.equal(linuxSpec.windowsVerbatimArguments, undefined);

    for (const dangerousArg of [
      "test & calc.exe",
      "lint | whoami",
      "out > pwn.txt",
      "in < secret.txt",
      "caret^escape",
      "%USERPROFILE%",
      "line1\nline2",
      "line1\rline2",
      "null\x00byte",
      'quote"breakout'
    ]) {
      assert.throws(
        () =>
          resolvePlatformSpawnSpec("npm", ["run", dangerousArg], {
            platform: "win32",
            env: fakeWinEnv,
            execPath: fakeNodeExe
          }),
        /shell metacharacters are forbidden/i,
        `Expected metacharacter rejection for arg: ${JSON.stringify(dangerousArg)}`
      );
    }
  });
});

describe("file-scan scheduling and live access checks", () => {
  const request = (tool: string, args: Record<string, unknown>) => ({
    type: "tool_request" as const, requestId: tool, tool, args,
    workspaces: [], commandTimeoutMs: 5_000
  });
  const fixture = () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-scan-")));
    const worktree = path.join(root, "worktree");
    const leasesDir = path.join(root, "leases");
    fs.mkdirSync(worktree);
    fs.mkdirSync(leasesDir);
    for (let index = 0; index < 192; index++) {
      fs.writeFileSync(path.join(worktree, `${String(index).padStart(3, "0")}.txt`), "fixture match\n");
    }
    const leasePath = path.join(leasesDir, "scan-test.json");
    const lease = { jobId: "scan-test", worktreePath: worktree, expiresAt: Date.now() + 60_000 };
    fs.writeFileSync(leasePath, JSON.stringify(lease));
    return { root, worktree, leasesDir, leasePath, lease };
  };
  it("checks leases per slice, lets a small read finish first, and preserves grep result order", async (t) => {
    const { root, worktree, leasesDir } = fixture();
    const realReaddir = fs.readdirSync;
    let leaseScans = 0;
    const mocked = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === leasesDir) leaseScans++;
      return realReaddir(...args);
    });
    try {
      const policy = createSecurityPolicy({ leasesDir });
      const order: string[] = [];
      const grep = handleToolRequest(request("grep_search", {
        path: worktree, query: "match", max_results: 300
      }), policy).then(result => { order.push("grep"); return result; });
      const small = handleToolRequest(request("read_file", {
        path: path.join(worktree, "000.txt")
      }), policy).then(result => { order.push("read"); return result; });
      const [searched, read] = await Promise.all([grep, small]);
      assert.deepEqual(order, ["read", "grep"]);
      assert.equal(read.ok, true);
      assert.equal(searched.ok, true);
      const result = searched.result as { count: number; matches: Array<{ file: string }> };
      assert.equal(result.count, 192);
      assert.equal(result.matches[0]?.file, path.join(worktree, "000.txt"));
      assert.equal(result.matches[191]?.file, path.join(worktree, "191.txt"));
      assert.ok(leaseScans < 40, `Unexpected full lease scans: ${leaseScans}`);
    } finally {
      mocked.mock.restore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes hits that become denied while their search is in progress", async () => {
    const { root, worktree, leasesDir, leasePath, lease } = fixture();
    try {
      const blocked = path.join(worktree, "000.txt");
      const policy = createSecurityPolicy({ leasesDir });
      const grep = handleToolRequest(request("grep_search", {
        path: worktree, query: "match", max_results: 300
      }), policy);
      fs.writeFileSync(leasePath, JSON.stringify({ ...lease, deniedReadPaths: [blocked] }));
      const result = await grep;
      assert.equal(result.ok, true);
      const content = result.result as { count: number; matches: Array<{ file: string }> };
      assert.equal(content.count, 191);
      assert.ok(content.matches.every(({ file }) => file !== blocked));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns no partial result if the only authorizing lease is revoked mid-scan", async () => {
    const { root, worktree, leasesDir, leasePath } = fixture();
    try {
      const scan = handleToolRequest(request("find_files", { path: worktree, max_results: 500 }),
        createSecurityPolicy({ leasesDir }));
      fs.unlinkSync(leasePath);
      const result = await scan;
      assert.equal(result.ok, false);
      assert.equal(result.result, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it("does not overwrite a newer same-file write after yielding for the diff", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-edit-")));
  try {
    const file = path.join(root, "work.txt");
    fs.writeFileSync(file, `original\n${"unchanged\n".repeat(12_000)}`);
    const policy = createSecurityPolicy({ writableRoots: [root], leasesDir: path.join(root, "leases") });
    const edit = (replacement: string) => handleToolRequest({
      type: "tool_request", requestId: replacement, tool: "edit_file",
      args: { path: file, target: "original", replacement }, workspaces: [], commandTimeoutMs: 5_000
    }, policy);
    const results = await Promise.all([edit("first"), edit("second")]);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    const [won] = results.filter((r) => r.ok);
    const [lost] = results.filter((r) => !r.ok);
    assert.match(lost?.error ?? "", /file changed/i);
    assert.equal(fs.readFileSync(file, "utf8").split("\n")[0], won?.requestId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

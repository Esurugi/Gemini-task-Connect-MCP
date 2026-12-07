/*
 * Modified by Esurugi on 2026-12-07 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Enforced scoped read/write/git/fixed-job tool handlers, added notify_task_done
 * (with notify_orca_done backward-compatible alias), and generic webhook/signal notifications.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolRequestPayload, ToolResponsePayload, Workspace } from "@gemini-mcp/shared";
import { buildDiffPayload } from "./diff.js";
import {
  createSecurityPolicy,
  findMatchingActiveLease,
  isInviolablePath,
  isProtectedWriteTarget,
  isSecretFile,
  isValidJobId,
  isValidTaskId,
  resolveSafeReadPath,
  resolveSafeWritePath,
  revokeLease,
  validateGitReadonlyArgs,
  type SecurityPolicy
} from "./security.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".wrangler", "dist", ".turbo"]);
const MAX_READ_BYTES = 512 * 1024;
const MAX_ABSOLUTE_READ_BYTES = 16 * 1024 * 1024;
const MAX_GREP_REGEX_LEN = 500;
const MAX_MEDIA_BYTES = 700 * 1024;
const MAX_CMD_OUTPUT_BYTES = 128 * 1024;

const SENSITIVE_ENV_RE =
  /^(GEMINI_MCP_|ORCA_|ADMIN_PASSWORD$|SESSION_SECRET$|CLOUDFLARE_|CF_API_|AWS_SECRET|AWS_SESSION_TOKEN|OPENAI_API_|ANTHROPIC_API_|GITHUB_TOKEN$|GH_TOKEN$|NPM_TOKEN$)/i;

const GIT_DIFF_SECRET_EXCLUDES = [
  ":(exclude,glob,icase)**/.env",
  ":(exclude,glob,icase)**/.env.*",
  ":(exclude,glob,icase)**/.dev.vars",
  ":(exclude,glob,icase)**/.dev.vars.*",
  ":(exclude,glob,icase)**/*.pem",
  ":(exclude,glob,icase)**/*.key",
  ":(exclude,glob,icase)**/*.pfx",
  ":(exclude,glob,icase)**/*.p12",
  ":(exclude,glob,icase)**/.npmrc",
  ":(exclude,glob,icase)**/.netrc",
  ":(exclude,glob,icase)**/.git-credentials",
  ":(exclude,glob,icase)**/.pypirc",
  ":(exclude,glob,icase)**/auth.json",
  ":(exclude,glob,icase)**/.credentials.json",
  ":(exclude,glob,icase)**/id_rsa*",
  ":(exclude,glob,icase)**/id_ed25519*",
  ":(exclude,glob,icase)**/id_ecdsa*",
  ":(exclude,glob,icase)**/id_dsa*"
];

export function buildSanitizedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function quoteWinCmdArg(arg: string): string {
  return `"${arg.replace(/"/g, '\"')}"`;
}

function spawnCrossPlatform(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv }
) {
  if (process.platform === "win32") {
    if (command === "npm" && process.env.npm_execpath) {
      return spawn(process.execPath, [process.env.npm_execpath, ...args], {
        cwd: opts.cwd,
        shell: false,
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    }
    if (
      command === "npm" ||
      command === "npx" ||
      command === "orca" ||
      /\.(?:cmd|bat)$/i.test(command)
    ) {
      const cmdLine = [quoteWinCmdArg(command), ...args.map(quoteWinCmdArg)].join(" ");
      return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
        cwd: opts.cwd,
        shell: false,
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: true
      });
    }
  }
  return spawn(command, args, {
    cwd: opts.cwd,
    shell: false,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
}

type FixedJobStatus = "running" | "exited" | "interrupted_by_restart";

interface FixedJobRecord {
  id: string;
  action: string;
  cwd: string;
  viaLease?: boolean;
  status: FixedJobStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: number;
  finishedAt: number | null;
}

const fixedJobs = new Map<string, FixedJobRecord>();

function getFixedJobPaths(fixedJobsDir: string, jobId: string): {
  metaPath: string;
  stdoutPath: string;
  stderrPath: string;
} {
  return {
    metaPath: path.join(fixedJobsDir, `${jobId}.json`),
    stdoutPath: path.join(fixedJobsDir, `${jobId}.stdout.log`),
    stderrPath: path.join(fixedJobsDir, `${jobId}.stderr.log`)
  };
}

function writeFixedJobMeta(fixedJobsDir: string, record: FixedJobRecord): void {
  if (!fixedJobsDir || !isValidJobId(record.id)) return;
  try {
    fs.mkdirSync(fixedJobsDir, { recursive: true });
    const { metaPath } = getFixedJobPaths(fixedJobsDir, record.id);
    const tmp = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
    const payload = {
      id: record.id,
      action: record.action,
      cwd: record.cwd,
      viaLease: Boolean(record.viaLease),
      status: record.status,
      exitCode: record.exitCode,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, metaPath);
  } catch {
    // Best-effort persistence so job execution is not aborted by disk metadata error
  }
}

function appendFixedJobLog(logPath: string, text: string): void {
  if (!logPath || !text) return;
  try {
    fs.appendFileSync(logPath, text, "utf8");
  } catch {
    // ignore
  }
}

function readCappedLogFile(logPath: string): string {
  if (!logPath || !fs.existsSync(logPath)) return "";
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    return raw.length > MAX_CMD_OUTPUT_BYTES ? raw.slice(-MAX_CMD_OUTPUT_BYTES) : raw;
  } catch {
    return "";
  }
}

function loadPersistedFixedJob(fixedJobsDir: string, jobId: string): FixedJobRecord | null {
  if (!fixedJobsDir || !isValidJobId(jobId)) return null;
  const { metaPath, stdoutPath, stderrPath } = getFixedJobPaths(fixedJobsDir, jobId);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = fs.readFileSync(metaPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Partial<FixedJobRecord>;
    if (!parsed || typeof parsed.id !== "string" || parsed.id !== jobId || typeof parsed.action !== "string") {
      return null;
    }
    let status: FixedJobStatus =
      parsed.status === "exited" || parsed.status === "interrupted_by_restart" || parsed.status === "running"
        ? parsed.status
        : "interrupted_by_restart";
    let finishedAt = typeof parsed.finishedAt === "number" ? parsed.finishedAt : null;
    const record: FixedJobRecord = {
      id: parsed.id,
      action: parsed.action,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      viaLease: parsed.viaLease === true,
      status,
      exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : null,
      stdout: readCappedLogFile(stdoutPath),
      stderr: readCappedLogFile(stderrPath),
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      finishedAt
    };
    if (status === "running") {
      record.status = "interrupted_by_restart";
      record.finishedAt = finishedAt ?? Date.now();
      writeFixedJobMeta(fixedJobsDir, record);
    }
    return record;
  } catch {
    return null;
  }
}

const FIXED_JOB_ALLOWED_ARGS: Record<string, Set<string>> = {
  test: new Set(),
  lint: new Set(),
  omp_run: new Set(["prompt_file"]),
  shipping_gate: new Set(["task_id", "target_files", "dry_run"]),
  commit_push_pr: new Set([
    "task_id",
    "pr_profile",
    "pr_number",
    "anchor_path",
    "fork_snapshot",
    "statechart_image",
    "statechart_summary",
    "screenshots",
    "commit_message",
    "dry_run"
  ]),
  check_pr_gate: new Set(["task_id", "pr_profile", "pr_number", "dry_run"]),
  local_hand: new Set(["subcommand", "task_id", "target_files", "dry_run"])
};

const VALID_PR_PROFILES = new Set(["feature", "bugfix", "refactor", "docs-ops"]);
const VALID_LOCAL_HAND_SUBCOMMANDS = new Set(["review-doc", "gui-verify"]);
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

function validateAndResolveInputFile(
  rawPath: unknown,
  fieldName: string,
  workspaces: Workspace[],
  policy: SecurityPolicy,
  checkProtected = true
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error(`Invalid ${fieldName}: must be a non-empty file path string.`);
  }
  const trimmed = rawPath.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: control characters are forbidden.`);
  }
  const target = resolveSafeReadPath(trimmed, undefined, workspaces, policy);
  if (checkProtected) {
    const protReason = isProtectedWriteTarget(target.resolvedPath, policy);
    if (protReason) {
      throw new Error(`Invalid ${fieldName}: ${protReason}`);
    }
  }
  if (!fs.existsSync(target.resolvedPath) || !fs.statSync(target.resolvedPath).isFile()) {
    throw new Error(`Invalid ${fieldName}: file not found (${target.resolvedPath}).`);
  }
  return target.resolvedPath;
}

function buildValidatedFixedJobArgs(
  action: string,
  baseArgs: string[],
  args: Record<string, unknown>,
  workspaces: Workspace[],
  policy: SecurityPolicy
): string[] {
  const allowedKeys = FIXED_JOB_ALLOWED_ARGS[action] ?? new Set<string>();
  for (const [k, v] of Object.entries(args)) {
    if (k === "action" || k === "worktree_path" || v === undefined) continue;
    if (!allowedKeys.has(k)) {
      throw new Error(`Unpermitted argument '${k}' for fixed job action '${action}'.`);
    }
  }

  const jobArgs = [...baseArgs];
  if (action === "omp_run") {
    if (args.prompt_file !== undefined) {
      const promptResolved = validateAndResolveInputFile(args.prompt_file, "prompt_file", workspaces, policy, false);
      jobArgs.push("--prompt-file", promptResolved);
    }
    return jobArgs;
  }

  if (action === "local_hand") {
    const sub = typeof args.subcommand === "string" ? args.subcommand.trim() : "";
    if (!VALID_LOCAL_HAND_SUBCOMMANDS.has(sub)) {
      throw new Error(
        `Invalid subcommand '${String(args.subcommand ?? "")}' for local_hand: allowed values are review-doc, gui-verify.`
      );
    }
    jobArgs.push("--subcommand", sub);
  }

  if (args.task_id !== undefined) {
    if (typeof args.task_id !== "string" || !isValidTaskId(args.task_id.trim())) {
      throw new Error(`Invalid task_id '${String(args.task_id)}': must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$.`);
    }
    jobArgs.push("--task-id", args.task_id.trim());
  }

  if (args.pr_profile !== undefined) {
    const prof = typeof args.pr_profile === "string" ? args.pr_profile.trim() : "";
    if (!VALID_PR_PROFILES.has(prof)) {
      throw new Error(`Invalid pr_profile '${String(args.pr_profile)}': expected feature|bugfix|refactor|docs-ops.`);
    }
    jobArgs.push("--pr-profile", prof);
  }

  if (args.pr_number !== undefined) {
    if (typeof args.pr_number !== "number" || !Number.isInteger(args.pr_number) || args.pr_number < 1) {
      throw new Error(`Invalid pr_number '${String(args.pr_number)}': must be an integer >= 1.`);
    }
    jobArgs.push("--pr-number", String(args.pr_number));
  }

  for (const [key, flag] of [
    ["anchor_path", "--anchor-path"],
    ["fork_snapshot", "--fork-snapshot"],
    ["statechart_image", "--statechart-image"],
    ["statechart_summary", "--statechart-summary"]
  ] as const) {
    if (args[key] !== undefined) {
      const resolved = validateAndResolveInputFile(args[key], key, workspaces, policy, true);
      jobArgs.push(flag, resolved);
    }
  }

  for (const [key, flag] of [
    ["target_files", "--target-file"],
    ["screenshots", "--screenshot"]
  ] as const) {
    if (args[key] !== undefined) {
      if (!Array.isArray(args[key]) || args[key].length > 100) {
        throw new Error(`Invalid ${key}: must be an array of up to 100 file paths.`);
      }
      for (let i = 0; i < args[key].length; i += 1) {
        const resolved = validateAndResolveInputFile(args[key][i], `${key}[${i}]`, workspaces, policy, true);
        jobArgs.push(flag, resolved);
      }
    }
  }

  if (args.commit_message !== undefined) {
    if (typeof args.commit_message !== "string") {
      throw new Error("Invalid commit_message: must be a string.");
    }
    const msg = args.commit_message.trim();
    if (!msg || msg.length > 500 || CONTROL_CHAR_RE.test(msg)) {
      throw new Error("Invalid commit_message: must be a non-empty single-line string (<= 500 chars, no control chars).");
    }
    jobArgs.push("--commit-message", msg);
  }

  if (args.dry_run !== undefined) {
    if (typeof args.dry_run !== "boolean") {
      throw new Error("Invalid dry_run: must be a boolean.");
    }
    if (args.dry_run === true) {
      jobArgs.push("--dry-run");
    }
  }

  return jobArgs;
}

const MEDIA_FORMATS: Record<string, { mediaType: "image" | "audio" | "resource"; mimeType: string }> = {
  ".png": { mediaType: "image", mimeType: "image/png" },
  ".jpg": { mediaType: "image", mimeType: "image/jpeg" },
  ".jpeg": { mediaType: "image", mimeType: "image/jpeg" },
  ".gif": { mediaType: "image", mimeType: "image/gif" },
  ".webp": { mediaType: "image", mimeType: "image/webp" },
  ".bmp": { mediaType: "image", mimeType: "image/bmp" },
  ".mp3": { mediaType: "audio", mimeType: "audio/mpeg" },
  ".wav": { mediaType: "audio", mimeType: "audio/wav" },
  ".ogg": { mediaType: "audio", mimeType: "audio/ogg" },
  ".m4a": { mediaType: "audio", mimeType: "audio/mp4" },
  ".flac": { mediaType: "audio", mimeType: "audio/flac" },
  ".aac": { mediaType: "audio", mimeType: "audio/aac" },
  ".pdf": { mediaType: "resource", mimeType: "application/pdf" }
};

function detectMediaFormat(filePath: string): { mediaType: "image" | "audio" | "resource"; mimeType: string } | null {
  return MEDIA_FORMATS[path.extname(filePath).toLowerCase()] ?? null;
}

function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

function execArgvCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = buildSanitizedChildEnv()
): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawnCrossPlatform(command, args, { cwd, env });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (result: { exitCode: number; stdout: string; stderr: string; durationMs: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish({
        exitCode: 124,
        stdout,
        stderr: `${stderr}\n[Timed out after ${timeoutMs}ms]`.trim(),
        durationMs: Date.now() - start
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CMD_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CMD_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      finish({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        durationMs: Date.now() - start
      });
    });

    child.on("close", (code) => {
      const durationMs = Date.now() - start;
      const suffix = timedOut ? `\n[Timed out after ${timeoutMs}ms]` : "";
      finish({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: `${stderr}${suffix}`.trim(),
        durationMs
      });
    });
  });
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function walkFiles(
  rootDir: string,
  callback: (absPath: string, relPath: string) => boolean
): void {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const nextAbs = path.join(current.abs, entry.name);
      const nextRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push({ abs: nextAbs, rel: nextRel });
      } else if (entry.isFile()) {
        const shouldContinue = callback(nextAbs, nextRel);
        if (!shouldContinue) {
          return;
        }
      }
    }
  }
}

async function detectGitBranch(dirPath: string): Promise<string | null> {
  if (!fs.existsSync(dirPath)) {
    return null;
  }
  const res = await execArgvCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], dirPath, 4000);
  if (res.exitCode === 0) {
    const branch = res.stdout.trim();
    return branch || null;
  }
  return null;
}

export async function handleToolRequest(
  req: ToolRequestPayload,
  policy: SecurityPolicy = createSecurityPolicy()
): Promise<ToolResponsePayload> {
  const { requestId, tool, args, workspaces } = req;

  try {
    if (tool === "verify_workspace") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const exists = fs.existsSync(target.resolvedPath) && fs.statSync(target.resolvedPath).isDirectory();
      const gitBranch = exists ? await detectGitBranch(target.resolvedPath) : null;
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { exists, resolvedPath: target.resolvedPath, gitBranch }
      };
    }

    if (tool === "list_dir") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const includeHidden = args.include_hidden === true;
      const entries = fs.readdirSync(target.resolvedPath, { withFileTypes: true });
      const items = entries
        .filter((e) => {
          if (!includeHidden && e.name.startsWith(".")) return false;
          const full = path.join(target.resolvedPath, e.name);
          if (isInviolablePath(full, policy) || isSecretFile(full, policy)) return false;
          return true;
        })
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .map((e) => {
          const full = path.join(target.resolvedPath, e.name);
          let size = 0;
          try {
            if (e.isFile()) {
              size = fs.statSync(full).size;
            }
          } catch {
            // ignore
          }
          return {
            name: e.name,
            type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "symlink" : "file",
            size
          };
        });
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { path: target.resolvedPath, workspace: target.workspace.name, entries: items }
      };
    }

    if (tool === "find_files") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
      const maxResults = Math.max(1, Math.min(500, Number(args.max_results ?? 100) || 100));
      const regex = pattern
        ? globToRegex(pattern.includes("*") || pattern.includes("?") ? pattern : `*${pattern}*`)
        : null;
      const files: string[] = [];

      walkFiles(target.resolvedPath, (absPath, relPath) => {
        if (isInviolablePath(absPath, policy) || isSecretFile(absPath, policy)) {
          return true;
        }
        if (!regex || regex.test(path.basename(relPath)) || regex.test(relPath)) {
          files.push(absPath);
        }
        return files.length < maxResults;
      });

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { root: target.resolvedPath, count: files.length, files }
      };
    }

    if (tool === "read_file") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const stat = fs.statSync(target.resolvedPath);
      if (!stat.isFile()) {
        throw new Error(`'${target.resolvedPath}' is not a file`);
      }
      const media = detectMediaFormat(target.resolvedPath);
      if (media) {
        if (stat.size > MAX_MEDIA_BYTES) {
          throw new Error(`Media file is ${stat.size} bytes (> ${MAX_MEDIA_BYTES} bytes limit).`);
        }
        const buf = fs.readFileSync(target.resolvedPath);
        return {
          type: "tool_response",
          requestId,
          ok: true,
          result: {
            path: target.resolvedPath,
            encoding: "base64",
            mediaType: media.mediaType,
            mimeType: media.mimeType,
            sizeBytes: buf.length,
            data: buf.toString("base64")
          }
        };
      }
      if (stat.size > MAX_ABSOLUTE_READ_BYTES) {
        throw new Error(
          `File is ${stat.size} bytes (> ${MAX_ABSOLUTE_READ_BYTES} bytes absolute safety limit).`
        );
      }
      if (stat.size > MAX_READ_BYTES && args.start_line === undefined) {
        throw new Error(
          `File is ${stat.size} bytes (> ${MAX_READ_BYTES} bytes). Pass start_line and end_line to read a range.`
        );
      }
      const buf = fs.readFileSync(target.resolvedPath);
      if (looksBinary(buf)) {
        throw new Error(`File '${target.resolvedPath}' appears to be an unsupported binary file.`);
      }
      const raw = buf.toString("utf8");
      const lines = raw.split("\n");
      const start = Math.max(1, Number(args.start_line ?? 1) || 1);
      const end = Math.min(lines.length, Number(args.end_line ?? lines.length) || lines.length);
      const rawSlice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join("\n");
      const slice =
        rawSlice.length > MAX_READ_BYTES
          ? `${rawSlice.slice(0, MAX_READ_BYTES)}\n... [truncated at ${MAX_READ_BYTES} chars; request a narrower start_line/end_line range]`
          : rawSlice;

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: {
          path: target.resolvedPath,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: slice
        }
      };
    }

    if (tool === "grep_search") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) {
        throw new Error("'query' must be non-empty");
      }
      const isRegex = args.is_regex === true;
      const caseSensitive = args.case_sensitive !== false;
      const maxResults = Math.max(1, Math.min(300, Number(args.max_results ?? 100) || 100));

      if (isRegex && query.length > MAX_GREP_REGEX_LEN) {
        throw new Error(`Regex query exceeds maximum length of ${MAX_GREP_REGEX_LEN} characters.`);
      }
      const matcher = isRegex ? new RegExp(query, caseSensitive ? "" : "i") : null;
      const needleLower = caseSensitive ? query : query.toLowerCase();
      const matches: Array<{ file: string; line: number; text: string }> = [];

      const scanFile = (filePath: string): boolean => {
        if (isInviolablePath(filePath, policy) || isSecretFile(filePath, policy)) {
          return true;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(filePath);
        } catch {
          return true;
        }
        if (stat.size > MAX_READ_BYTES) {
          return true;
        }
        let buf: Buffer;
        try {
          buf = fs.readFileSync(filePath);
        } catch {
          return true;
        }
        if (buf.includes(0)) {
          return true;
        }
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i]!;
          const hit = matcher
            ? matcher.test(lineText)
            : (caseSensitive ? lineText : lineText.toLowerCase()).includes(needleLower);
          if (hit) {
            matches.push({ file: filePath, line: i + 1, text: lineText.slice(0, 300) });
            if (matches.length >= maxResults) {
              return false;
            }
          }
        }
        return true;
      };

      const rootStat = fs.statSync(target.resolvedPath);
      if (rootStat.isFile()) {
        scanFile(target.resolvedPath);
      } else {
        walkFiles(target.resolvedPath, (absPath) => scanFile(absPath));
      }

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { count: matches.length, matches }
      };
    }

    if (tool === "git_readonly") {
      const target = resolveSafeReadPath(args.path, args.workspace, workspaces, policy);
      const gitArgs = validateGitReadonlyArgs(args.subcommand, args.staged, args.limit);
      const stat = fs.statSync(target.resolvedPath);
      const cwd = stat.isDirectory() ? target.resolvedPath : path.dirname(target.resolvedPath);
      if (args.subcommand === "diff") {
        if (stat.isFile()) {
          gitArgs.push("--", target.resolvedPath);
        } else {
          gitArgs.push("--", ".", ...GIT_DIFF_SECRET_EXCLUDES);
        }
      }
      const res = await execArgvCommand(
        "git",
        ["--no-pager", "-c", "core.fsmonitor=false", ...gitArgs],
        cwd,
        15_000
      );
      return {
        type: "tool_response",
        requestId,
        ok: res.exitCode === 0,
        ...(res.exitCode !== 0 ? { error: res.stderr || "git_readonly failed" } : {}),
        result: { cwd, subcommand: args.subcommand, stdout: res.stdout, stderr: res.stderr }
      };
    }

    if (tool === "write_file") {
      const target = resolveSafeWritePath(args.path, args.workspace, workspaces, policy);
      const newContent = typeof args.content === "string" ? args.content : "";
      const existed = fs.existsSync(target.resolvedPath);
      const oldContent = existed ? fs.readFileSync(target.resolvedPath, "utf8") : "";

      fs.mkdirSync(path.dirname(target.resolvedPath), { recursive: true });
      fs.writeFileSync(target.resolvedPath, newContent, "utf8");

      const operation = existed ? "write" : "create";
      const diff = buildDiffPayload({
        filePath: target.resolvedPath,
        oldContent,
        newContent,
        operation,
        workspace: target.workspace,
        summary: existed ? `Overwrote ${target.relativePath}` : `Created ${target.relativePath}`
      });

      return {
        type: "tool_response",
        requestId,
        ok: true,
        diff,
        result: {
          path: target.resolvedPath,
          operation,
          additions: diff.additions,
          deletions: diff.deletions
        }
      };
    }

    if (tool === "edit_file") {
      const target = resolveSafeWritePath(args.path, args.workspace, workspaces, policy);
      if (!fs.existsSync(target.resolvedPath)) {
        throw new Error(`File not found: ${target.resolvedPath}`);
      }
      const searchStr = typeof args.target === "string" ? args.target : "";
      const replaceStr = typeof args.replacement === "string" ? args.replacement : "";
      const replaceAll = args.replace_all === true;

      if (!searchStr) {
        throw new Error("'target' must be a non-empty string");
      }

      const oldContent = fs.readFileSync(target.resolvedPath, "utf8");
      const firstIdx = oldContent.indexOf(searchStr);
      if (firstIdx === -1) {
        throw new Error("Target text not found in file. Read the file first to verify exact whitespace.");
      }

      let newContent: string;
      let occurrences = 0;
      if (replaceAll) {
        const parts = oldContent.split(searchStr);
        occurrences = parts.length - 1;
        newContent = parts.join(replaceStr);
      } else {
        const secondIdx = oldContent.indexOf(searchStr, firstIdx + searchStr.length);
        if (secondIdx !== -1) {
          throw new Error(
            "Target text matched multiple locations. Include more surrounding lines or pass replace_all=true."
          );
        }
        occurrences = 1;
        newContent =
          oldContent.slice(0, firstIdx) +
          replaceStr +
          oldContent.slice(firstIdx + searchStr.length);
      }

      fs.writeFileSync(target.resolvedPath, newContent, "utf8");
      const diff = buildDiffPayload({
        filePath: target.resolvedPath,
        oldContent,
        newContent,
        operation: "edit",
        workspace: target.workspace,
        summary: `Edited ${target.relativePath} (${occurrences} replacement${occurrences > 1 ? "s" : ""})`
      });

      return {
        type: "tool_response",
        requestId,
        ok: true,
        diff,
        result: {
          path: target.resolvedPath,
          occurrences,
          additions: diff.additions,
          deletions: diff.deletions
        }
      };
    }

    if (tool === "notify_task_done" || tool === "notify_orca_done") {
      if (!policy.orcaNotifyEnabled) {
        throw new Error(`${tool} is disabled by local security policy.`);
      }
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) {
        throw new Error("'summary' must be a non-empty string.");
      }
      const outcome =
        args.outcome === "failed"
          ? "failed"
          : args.outcome === "ask"
            ? "ask"
            : "succeeded";
      const isAsk = outcome === "ask";
      const rawRef = typeof args.item_or_task_id === "string" ? args.item_or_task_id.trim() : "";
      let numericItem = "";
      let corrJobId = "";
      let explicitJobIdForLease = "";
      if (/^\d+$/.test(rawRef)) {
        numericItem = rawRef;
        corrJobId = rawRef;
        explicitJobIdForLease = rawRef;
      } else if (/^(\d+):([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/.test(rawRef)) {
        const m = rawRef.match(/^(\d+):([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/)!;
        numericItem = m[1]!;
        corrJobId = m[2]!;
        explicitJobIdForLease = m[2]!;
      } else if (rawRef && isValidJobId(rawRef)) {
        corrJobId = rawRef;
        explicitJobIdForLease = rawRef;
      } else if (rawRef) {
        const sanitized = rawRef.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80);
        corrJobId =
          sanitized && isValidJobId(sanitized) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(sanitized)
            ? sanitized
            : `task_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      } else {
        corrJobId = `task_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      }

      let resolvedArtifactPath: string | undefined;
      if (typeof args.artifact_path === "string" && args.artifact_path.trim()) {
        const artifact = resolveSafeReadPath(args.artifact_path, undefined, workspaces, policy);
        if (!fs.existsSync(artifact.resolvedPath)) {
          throw new Error(`Artifact not found: ${artifact.resolvedPath}`);
        }
        resolvedArtifactPath = artifact.resolvedPath;
      }

      let signalFilePath: string | null = null;
      let leaseRevoked = false;
      if (!policy.orcaDryRun) {
        fs.mkdirSync(policy.jobsDir, { recursive: true });
        signalFilePath = path.join(policy.jobsDir, `${corrJobId}.${isAsk ? "ask" : "done"}.json`);
        const tmpSignal = `${signalFilePath}.tmp.${process.pid}.${Date.now()}`;
        const nowTs = Date.now();
        const signalPayload = {
          ok: outcome !== "failed",
          jobId: corrJobId,
          item: numericItem || null,
          outcome,
          summary,
          artifact_path: resolvedArtifactPath ?? null,
          ...(isAsk ? { askedAt: nowTs } : {}),
          completedAt: nowTs
        };
        fs.writeFileSync(tmpSignal, JSON.stringify(signalPayload, null, 2) + "\n", "utf8");
        fs.renameSync(tmpSignal, signalFilePath);
        if (!isAsk && explicitJobIdForLease) {
          leaseRevoked = revokeLease(policy.leasesDir, explicitJobIdForLease);
        }
      }

      const itemOrTask = numericItem || rawRef || corrJobId;
      if (policy.orcaWebhookUrl) {
        const webhookPayload = {
          event: isAsk ? "gemini_task_ask" : "gemini_task_done",
          outcome,
          item_or_task_id: itemOrTask || null,
          job_id: corrJobId,
          summary,
          artifact_path: resolvedArtifactPath ?? null
        };
        let urlMasked = "https://***";
        try {
          const parsed = new URL(policy.orcaWebhookUrl);
          urlMasked = `${parsed.origin}/***`;
        } catch {
          throw new Error("Invalid webhookUrl configured.");
        }
        if (policy.orcaDryRun) {
          return {
            type: "tool_response",
            requestId,
            ok: true,
            result: { dryRun: true, mode: "webhook", urlMasked, payload: webhookPayload }
          };
        }
        const resp = await fetch(policy.orcaWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(webhookPayload),
          redirect: "error",
          signal: AbortSignal.timeout(15_000)
        });
        if (!resp.ok) {
          throw new Error(`Webhook POST failed with HTTP ${resp.status}`);
        }
        return {
          type: "tool_response",
          requestId,
          ok: true,
          result: {
            mode: "webhook",
            outcome,
            jobId: corrJobId,
            status: resp.status,
            urlMasked,
            ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
            leaseRevoked
          }
        };
      }

      if (policy.orcaDryRun || process.env.ORCA_TERMINAL_HANDLE) {
        const orcaArgs = [
          "orchestration",
          "send",
          "--to",
          `bot:${policy.orcaDefaultBot}`,
          "--type",
          "handoff",
          "--subject",
          `Gemini Task ${outcome}${itemOrTask ? ` (${itemOrTask})` : ""}`,
          "--body",
          `[outcome=${outcome}]${itemOrTask ? ` [ref=${itemOrTask}]` : ""}\n${summary}`
        ];
        if (/^\d+$/.test(itemOrTask)) {
          orcaArgs.push("--item", itemOrTask);
        }
        if (resolvedArtifactPath) {
          orcaArgs.push("--file", resolvedArtifactPath);
        }

        if (policy.orcaDryRun) {
          return {
            type: "tool_response",
            requestId,
            ok: true,
            result: { dryRun: true, mode: "cli", command: "orca", args: orcaArgs }
          };
        }

        const res = await execArgvCommand("orca", orcaArgs, process.cwd(), 15_000, process.env);
        return {
          type: "tool_response",
          requestId,
          ok: res.exitCode === 0,
          ...(res.exitCode !== 0 ? { error: res.stderr || "orca orchestration send failed" } : {}),
          result: {
            mode: "cli",
            outcome,
            jobId: corrJobId,
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
            leaseRevoked
          }
        };
      }

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: {
          mode: "local_signal",
          outcome,
          jobId: corrJobId,
          ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
          leaseRevoked
        }
      };
    }

    if (tool === "start_fixed_job") {
      const target = resolveSafeWritePath(args.worktree_path, undefined, workspaces, policy);
      const activeLease = findMatchingActiveLease(policy.leasesDir, target.resolvedPath);
      const leaseAllowsJobs = Boolean(activeLease && activeLease.enableFixedJobs);
      if (!policy.enableFixedJobs && !leaseAllowsJobs) {
        throw new Error(
          "start_fixed_job is disabled by default (Model 1). Enable enableFixedJobs locally or acquire an active worktree job lease for Model 2."
        );
      }
      const action = typeof args.action === "string" ? args.action.trim() : "";
      const spec =
        (leaseAllowsJobs ? activeLease?.fixedActions?.[action] : undefined) ??
        (policy.enableFixedJobs ? policy.fixedJobActions[action] : undefined);
      if (!spec) {
        throw new Error(`Unknown or unpermitted fixed job action '${action}'.`);
      }
      const stat = fs.statSync(target.resolvedPath);
      if (!stat.isDirectory()) {
        throw new Error(`worktree_path '${target.resolvedPath}' must be a directory.`);
      }

      const jobArgs = buildValidatedFixedJobArgs(action, spec.args, args, workspaces, policy);
      const execCmd = spec.command === "node" ? process.execPath : spec.command;

      const jobId = `fjob_${crypto.randomBytes(6).toString("hex")}`;
      const record: FixedJobRecord = {
        id: jobId,
        action,
        cwd: target.resolvedPath,
        viaLease: leaseAllowsJobs && !policy.enableFixedJobs,
        status: "running",
        exitCode: null,
        stdout: "",
        stderr: "",
        startedAt: Date.now(),
        finishedAt: null
      };
      fixedJobs.set(jobId, record);
      writeFixedJobMeta(policy.fixedJobsDir, record);
      const { stdoutPath, stderrPath } = getFixedJobPaths(policy.fixedJobsDir, jobId);

      const child = spawnCrossPlatform(execCmd, jobArgs, {
        cwd: target.resolvedPath,
        env: buildSanitizedChildEnv()
      });
      let settled = false;
      const finalizeRecord = (code: number) => {
        if (settled) return;
        settled = true;
        record.status = "exited";
        record.exitCode = code;
        record.finishedAt = Date.now();
        writeFixedJobMeta(policy.fixedJobsDir, record);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        if (record.stdout.length < MAX_CMD_OUTPUT_BYTES) {
          const text = chunk.toString("utf8");
          const room = MAX_CMD_OUTPUT_BYTES - record.stdout.length;
          const sliced = text.length > room ? text.slice(0, room) : text;
          record.stdout += sliced;
          appendFixedJobLog(stdoutPath, sliced);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (record.stderr.length < MAX_CMD_OUTPUT_BYTES) {
          const text = chunk.toString("utf8");
          const room = MAX_CMD_OUTPUT_BYTES - record.stderr.length;
          const sliced = text.length > room ? text.slice(0, room) : text;
          record.stderr += sliced;
          appendFixedJobLog(stderrPath, sliced);
        }
      });
      child.on("error", (err) => {
        if (record.stderr.length < MAX_CMD_OUTPUT_BYTES) {
          const msg = `${record.stderr ? "\n" : ""}${err.message}`;
          record.stderr += msg;
          appendFixedJobLog(stderrPath, msg);
        }
        finalizeRecord(1);
      });
      child.on("close", (code) => {
        finalizeRecord(code ?? 1);
      });

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { job_id: jobId, action, cwd: target.resolvedPath, status: record.status }
      };
    }

    if (tool === "get_fixed_job_output") {
      const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
      const record = fixedJobs.get(jobId) ?? loadPersistedFixedJob(policy.fixedJobsDir, jobId);
      if (!policy.enableFixedJobs && !record?.viaLease) {
        throw new Error("get_fixed_job_output is disabled by default (Model 1).");
      }
      if (!record) {
        throw new Error(`Fixed job '${jobId}' not found.`);
      }
      const waitMs = Math.max(0, Math.min(10_000, Number(args.wait_ms ?? 0) || 0));
      if (waitMs > 0 && record.status === "running") {
        const deadline = Date.now() + waitMs;
        while (record.status === "running" && Date.now() < deadline) {
          const remaining = deadline - Date.now();
          await new Promise((r) => setTimeout(r, Math.min(remaining, 150)));
        }
      }
      const tailLines = Math.max(1, Math.min(200, Number(args.tail_lines ?? 50) || 50));
      const tail = (s: string) => s.split("\n").slice(-tailLines).join("\n");
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: {
          job_id: record.id,
          action: record.action,
          status: record.status,
          exit_code: record.exitCode,
          stdout: tail(record.stdout),
          stderr: tail(record.stderr)
        }
      };
    }

    return {
      type: "tool_response",
      requestId,
      ok: false,
      error: `Unsupported or disabled client tool: ${tool}`
    };
  } catch (err) {
    return {
      type: "tool_response",
      requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

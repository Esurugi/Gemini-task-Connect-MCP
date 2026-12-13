import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToIo } from "node:timers/promises";
import { promisify } from "node:util";
import type { ToolRequestPayload, ToolResponsePayload, Workspace } from "@gemini-mcp/shared";
import { buildDiffPayload } from "./diff.js";
import {
  DEPRECATED_FIXED_JOB_ACTIONS,
  createSecurityPolicy,
  expandHomePath,
  findDeniedResolvedReadPath,
  findMatchingActiveLease,
  isInsideRoot,
  isProtectedWriteTarget,
  isSecretFile,
  isValidJobId,
  isValidTaskId,
  loadActiveLeases,
  resolveRealPathSafe,
  resolveSafeReadPath,
  resolveSafeWritePath,
  touchLeaseActivity,
  touchResolvedLeaseActivity,
  validateGitReadonlyArgs,
  type SecurityPolicy
} from "./security.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".wrangler", "dist", ".turbo"]);
const MAX_READ_BYTES = 512 * 1024;
const MAX_MEDIA_BYTES = 700 * 1024;
const MAX_CMD_OUTPUT_BYTES = 128 * 1024;
const IO_SLICE_MS = 8;
const IO_SLICE_ENTRIES = 64;
const ASYNC_READ_THRESHOLD = 32 * 1024;
const readFromFd = promisify(fs.readFile);

const MANAGED_REF_WITH_GEN_RE =
  /^(?:(?:item-)?(\d+):)?([A-Za-z0-9][A-Za-z0-9._-]{0,80}):g([1-9]\d*)$/i;
const PURE_ITEM_REF_RE = /^(?:item-)?(\d+)$/i;
const JOB_REF_WITHOUT_GEN_RE =
  /^(?:(?:item-)?(\d+):)?([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/i;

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
    const status: FixedJobStatus =
      parsed.status === "exited" || parsed.status === "interrupted_by_restart" || parsed.status === "running"
        ? parsed.status
        : "interrupted_by_restart";
    const finishedAt = typeof parsed.finishedAt === "number" ? parsed.finishedAt : null;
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
  check_pr_gate: new Set(["task_id", "pr_profile", "pr_number", "dry_run"])
};

const VALID_PR_PROFILES = new Set(["feature", "bugfix", "refactor", "docs-ops"]);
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
  const expanded = expandHomePath(trimmed, policy.homeDir);
  const target = resolveSafeReadPath(expanded, undefined, workspaces, policy);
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

export interface ResolvedSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

const WIN_CMD_FORBIDDEN_META_RE = /[&|<>^%\r\n\x00"]/;
const WIN_EXECUTABLE_EXTS = [".exe", ".com", ".cmd", ".bat"] as const;

function findCaseInsensitiveEnv(
  env: NodeJS.ProcessEnv,
  keyName: string
): string | undefined {
  const direct = env[keyName];
  if (typeof direct === "string") {
    return direct;
  }
  const lower = keyName.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

function isExistingRegularFile(candidatePath: string): boolean {
  try {
    return fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function joinDirAndEntry(dir: string, entry: string): string {
  if (dir.includes("\\")) {
    return `${dir.replace(/[\\/]+$/, "")}\\${entry}`;
  }
  return path.join(dir, entry);
}

function resolveWindowsCommandPath(rawCommand: string, env: NodeJS.ProcessEnv): string {
  const hasPathSep = /[\\/]/.test(rawCommand) || /^[A-Za-z]:/.test(rawCommand);
  const ext = path.win32.extname(rawCommand).toLowerCase();

  if (hasPathSep) {
    if (ext) {
      return rawCommand;
    }
    for (const candExt of WIN_EXECUTABLE_EXTS) {
      const withExt = `${rawCommand}${candExt}`;
      if (isExistingRegularFile(withExt)) {
        return withExt;
      }
    }
    return rawCommand;
  }

  const rawPathEnv = findCaseInsensitiveEnv(env, "PATH") ?? "";
  const pathDirs = rawPathEnv
    .split(";")
    .map((d) => d.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);

  for (const dir of pathDirs) {
    if (ext) {
      const candidate = joinDirAndEntry(dir, rawCommand);
      if (isExistingRegularFile(candidate)) {
        return candidate;
      }
    } else {
      for (const candExt of WIN_EXECUTABLE_EXTS) {
        const candidate = joinDirAndEntry(dir, `${rawCommand}${candExt}`);
        if (isExistingRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  return rawCommand;
}

export function resolvePlatformSpawnSpec(
  command: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    execPath?: string;
  } = {}
): ResolvedSpawnSpec {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const trimmedCmd = command.trim();
  if (!trimmedCmd || CONTROL_CHAR_RE.test(trimmedCmd)) {
    throw new Error("Invalid command: must be a non-empty string without control characters.");
  }

  if (trimmedCmd === "node" || (platform === "win32" && trimmedCmd.toLowerCase() === "node")) {
    return { command: execPath, args: [...args] };
  }

  if (platform !== "win32") {
    return { command: trimmedCmd, args: [...args] };
  }

  const resolvedCmd = resolveWindowsCommandPath(trimmedCmd, env);
  if (!/\.(?:cmd|bat)$/i.test(resolvedCmd)) {
    return { command: resolvedCmd, args: [...args] };
  }

  if (WIN_CMD_FORBIDDEN_META_RE.test(resolvedCmd)) {
    throw new Error(
      `Unsafe Windows batch executable path '${resolvedCmd}': shell metacharacters are forbidden.`
    );
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (WIN_CMD_FORBIDDEN_META_RE.test(arg)) {
      throw new Error(
        `Unsafe argument at index ${i} for Windows batch command: shell metacharacters are forbidden.`
      );
    }
  }

  const quoteWinToken = (token: string, forceQuote = false): string => {
    if (forceQuote || token.length === 0 || /[\s()!;,=]/.test(token)) {
      return `"${token}"`;
    }
    return token;
  };

  const innerCmd = [
    quoteWinToken(resolvedCmd, true),
    ...args.map((a) => quoteWinToken(a, false))
  ].join(" ");
  const comspec = findCaseInsensitiveEnv(env, "ComSpec")?.trim() || "cmd.exe";

  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${innerCmd}"`],
    windowsVerbatimArguments: true
  };
}

function execArgvCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  let spawnSpec: ResolvedSpawnSpec;
  try {
    spawnSpec = resolvePlatformSpawnSpec(command, args);
  } catch (err) {
    return Promise.resolve({
      exitCode: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - start
    });
  }
  return new Promise((resolve) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      shell: false,
      windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments === true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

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

type ActiveLeases = ReturnType<typeof loadActiveLeases>;
type ReadGuard = {
  generation: () => number;
  shouldYield: () => boolean;
  yieldAndRefresh: () => Promise<void>;
  refresh: () => void;
  allows: (absolutePath: string) => boolean;
  allowsDirectory: (absolutePath: string) => boolean;
};

function createReadGuard(
  rootPath: string,
  access: ActiveLeases,
  resolveAgain: (leases: ActiveLeases) => string,
  policy: SecurityPolicy
): ReadGuard {
  let activeLeases = access;
  let generation = 0;
  let entries = 0;
  let startedAt = performance.now();
  const allows = (absolutePath: string): boolean =>
    findDeniedResolvedReadPath(absolutePath, activeLeases) === null;
  const refresh = (): void => {
    const latest = loadActiveLeases(policy.leasesDir, Date.now(), policy.homeDir);
    if (path.relative(rootPath, resolveAgain(latest)) !== "") {
      throw new Error("Access denied: the search root changed during traversal.");
    }
    activeLeases = latest;
    generation++;
    entries = 0;
    startedAt = performance.now();
  };
  return {
    generation: () => generation,
    allows,
    shouldYield: () => ++entries > IO_SLICE_ENTRIES || performance.now() - startedAt >= IO_SLICE_MS,
    refresh,
    yieldAndRefresh: async () => { await yieldToIo(); refresh(); },
    allowsDirectory: (dir) => {
      try {
        return path.relative(dir, resolveRealPathSafe(dir, policy.homeDir)) === "" && allows(dir);
      } catch {
        return false;
      }
    }
  };
}

function liveRegularFile(file: string): fs.Stats | undefined {
  try {
    // Do not follow a symlink substituted for a file after readdir or a yield.
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

async function readKnownFile(file: string, stat: fs.Stats): Promise<Buffer> {
  if (!stat.isFile()) throw new Error("Read target is not a regular file.");
  if (stat.size <= ASYNC_READ_THRESHOLD) return fs.readFileSync(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Read target is not a regular file.");
    return await readFromFd(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Keep the grep size ceiling even if a file grows after lstat. Read from the
// checked descriptor and keep at most one large read pending per search.
function readGrepFile(file: string, expected: fs.Stats): Buffer | Promise<Buffer> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  let closeHere = true;
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino ||
        current.size > MAX_READ_BYTES) {
      throw new Error("Search file is no longer the expected regular file within the size limit.");
    }
    const buffer = Buffer.allocUnsafe(current.size + 1);
    if (current.size <= ASYNC_READ_THRESHOLD) {
      let length = 0;
      while (length < buffer.length) {
        const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
        if (!count) break;
        length += count;
      }
      if (length > current.size) throw new Error("Search file grew while reading.");
      return buffer.subarray(0, length);
    }
    closeHere = false;
    return (async () => {
      try {
        let length = 0;
        while (length < buffer.length) {
          const count = await new Promise<number>((resolve, reject) => {
            fs.read(fd, buffer, length, buffer.length - length, length, (err, bytesRead) => {
              if (err) reject(err);
              else resolve(bytesRead);
            });
          });
          if (!count) break;
          length += count;
        }
        if (length > current.size) throw new Error("Search file grew while reading.");
        return buffer.subarray(0, length);
      } finally {
        fs.closeSync(fd);
      }
    })();
  } finally {
    if (closeHere) fs.closeSync(fd);
  }
}

function assertUnchangedFile(file: string, original: fs.Stats | undefined): void {
  const current = fs.statSync(file, { throwIfNoEntry: false });
  if (Boolean(original) !== Boolean(current) ||
      (original && current &&
       (current.dev !== original.dev || current.ino !== original.ino ||
        current.size !== original.size || current.mtimeMs !== original.mtimeMs ||
        current.ctimeMs !== original.ctimeMs))) {
    throw new Error("The file changed while preparing the edit; read it again and retry.");
  }
}

async function walkFiles(
  rootDir: string,
  guard: ReadGuard,
  callback: (absPath: string, relPath: string, stat: fs.Stats) => boolean | Promise<boolean>
): Promise<void> {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
  while (stack.length > 0) {
    if (guard.shouldYield()) await guard.yieldAndRefresh();
    const current = stack.pop()!;
    if (!guard.allowsDirectory(current.abs)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (guard.shouldYield()) {
        await guard.yieldAndRefresh();
        if (!guard.allowsDirectory(current.abs)) break;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      const nextAbs = path.join(current.abs, entry.name);
      const nextRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (!guard.allows(nextAbs)) continue;
      if (entry.isDirectory()) {
        stack.push({ abs: nextAbs, rel: nextRel });
      } else if (entry.isFile()) {
        const stat = liveRegularFile(nextAbs);
        if (!stat) continue;
        const keepGoing = callback(nextAbs, nextRel, stat);
        if (typeof keepGoing === "boolean") {
          if (!keepGoing) return;
        } else {
          const generation = guard.generation();
          if (!(await keepGoing)) return;
          if (guard.generation() !== generation && !guard.allowsDirectory(current.abs)) break;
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

function parseExplicitGenerationArg(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1) {
      throw new Error(`Invalid generation '${String(raw)}': must be an integer >= 1.`);
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new Error(`Invalid generation '${raw}': must be an integer >= 1.`);
    }
    return Number.parseInt(trimmed, 10);
  }
  throw new Error(`Invalid generation '${String(raw)}': must be an integer >= 1.`);
}

function hasManagedJobRecord(policy: SecurityPolicy, candidateJobId: string): boolean {
  if (!candidateJobId || !isValidJobId(candidateJobId)) return false;
  const jobsDir = expandHomePath(policy.jobsDir, policy.homeDir);
  const leasesDir = expandHomePath(policy.leasesDir, policy.homeDir);
  return (
    fs.existsSync(path.join(jobsDir, `${candidateJobId}.meta.json`)) ||
    fs.existsSync(path.join(leasesDir, `${candidateJobId}.json`))
  );
}

/**
 * Reads ONLY `expectedArtifact` from `<jobsDir>/<jobId>.meta.json` when present.
 * Never reads or infers `generation` from `.meta.json`.
 */
function readExpectedArtifactFromMeta(policy: SecurityPolicy, corrJobId: string): string | null {
  if (!corrJobId || !isValidJobId(corrJobId)) return null;
  const jobsDir = expandHomePath(policy.jobsDir, policy.homeDir);
  const metaPath = path.join(jobsDir, `${corrJobId}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = fs.readFileSync(metaPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.expectedArtifact === "string" && parsed.expectedArtifact.trim()) {
      return expandHomePath(parsed.expectedArtifact.trim(), policy.homeDir);
    }
    return null;
  } catch {
    return null;
  }
}

function readWorktreePathFromMeta(policy: SecurityPolicy, corrJobId: string): string | null {
  if (!corrJobId || !isValidJobId(corrJobId)) return null;
  const jobsDir = expandHomePath(policy.jobsDir, policy.homeDir);
  const metaPath = path.join(jobsDir, `${corrJobId}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = fs.readFileSync(metaPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.worktreePath === "string" && parsed.worktreePath.trim()) {
      return resolveRealPathSafe(parsed.worktreePath.trim(), policy.homeDir);
    }
    return null;
  } catch {
    return null;
  }
}

function assertNotTemporaryNotesArtifact(
  resolvedArtifactPath: string,
  policy: SecurityPolicy,
  corrJobId: string
): void {
  const activeLease = findMatchingActiveLease(
    policy.leasesDir,
    resolvedArtifactPath,
    Date.now(),
    policy.homeDir
  );
  if (activeLease) {
    return;
  }
  const metaWt = corrJobId ? readWorktreePathFromMeta(policy, corrJobId) : null;
  if (metaWt && isInsideRoot(resolvedArtifactPath, metaWt)) {
    return;
  }

  const tmpRoots: string[] = [];
  if (policy.orcaHomeDir) {
    tmpRoots.push(resolveRealPathSafe(path.join(policy.orcaHomeDir, ".tmp"), policy.homeDir));
  }
  const envTmp =
    process.env.ORCA_TMP_DIR?.trim() || process.env.ORCA_OMP_TASKS_DIR?.trim();
  if (envTmp) {
    tmpRoots.push(resolveRealPathSafe(envTmp, policy.homeDir));
  }
  if (policy.jobsDir) {
    const realJobs = resolveRealPathSafe(policy.jobsDir, policy.homeDir);
    if (path.basename(realJobs).toLowerCase() === "gemini-jobs") {
      tmpRoots.push(path.dirname(realJobs));
    }
  }

  let insideTmpNotes = false;
  for (const tmpRoot of tmpRoots) {
    if (isInsideRoot(resolvedArtifactPath, tmpRoot)) {
      const rel = path.relative(tmpRoot, resolvedArtifactPath);
      if (/(?:^|[\\/])notes(?:[\\/]|$)/i.test(rel)) {
        insideTmpNotes = true;
        break;
      }
    }
  }
  if (!insideTmpNotes) {
    const normPosix = resolvedArtifactPath.replace(/\\/g, "/");
    const dotTmpMatch = normPosix.match(/\/(?:\.tmp|\.omp-tasks)\/(.+)$/i);
    if (dotTmpMatch && /(?:^|\/)notes(?:\/|$)/i.test(dotTmpMatch[1]!)) {
      insideTmpNotes = true;
    }
  }

  if (insideTmpNotes) {
    throw new Error(
      `Artifact verification failed: temporary notes path '${resolvedArtifactPath}' inside .tmp/**/notes/ cannot be reported as a succeeded deliverable.`
    );
  }
}

function assertPhysicalArtifactNonEmptyAndReadable(targetPath: string): void {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Artifact not found: ${targetPath}`);
  }
  const st = fs.statSync(targetPath);
  if (st.isFile()) {
    if (st.size <= 0) {
      throw new Error(`Artifact verification failed: '${targetPath}' is empty (0 bytes).`);
    }
    let fd: number | null = null;
    try {
      fd = fs.openSync(targetPath, "r");
      const probe = Buffer.alloc(1);
      const bytesRead = fs.readSync(fd, probe, 0, 1, 0);
      if (bytesRead < 1) {
        throw new Error("read 0 bytes");
      }
    } catch (err) {
      throw new Error(
        `Artifact verification failed: '${targetPath}' is not readable (${
          err instanceof Error ? err.message : String(err)
        }).`
      );
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
    return;
  }
  if (st.isDirectory()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(targetPath);
    } catch (err) {
      throw new Error(
        `Artifact verification failed: directory '${targetPath}' is not readable (${
          err instanceof Error ? err.message : String(err)
        }).`
      );
    }
    if (entries.length === 0) {
      throw new Error(`Artifact verification failed: directory '${targetPath}' is empty.`);
    }
    return;
  }
  throw new Error(
    `Artifact verification failed: '${targetPath}' is neither a regular file nor a directory.`
  );
}

function writeAtomicJsonFile(filePath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function persistStageOneJobSignal(params: {
  policy: SecurityPolicy;
  corrJobId: string;
  generation: number;
  numericItem: string;
  canonicalRef: string;
  outcome: "succeeded" | "failed" | "ask";
  summary: string;
  resolvedArtifactPath?: string;
  webhookConfigured: boolean;
  webhookDelivered: boolean;
  webhookStatus?: number | null;
  webhookError?: string | null;
  sentAt?: number;
}): string | null {
  const {
    policy,
    corrJobId,
    generation,
    numericItem,
    canonicalRef,
    outcome,
    summary,
    resolvedArtifactPath,
    webhookConfigured,
    webhookDelivered,
    webhookStatus,
    webhookError,
    sentAt
  } = params;
  if (!corrJobId || policy.orcaDryRun) {
    return null;
  }
  const isAsk = outcome === "ask";
  const jobsDir = expandHomePath(policy.jobsDir, policy.homeDir);
  const signalFilePath = path.join(
    jobsDir,
    `${corrJobId}.gen${generation}.${isAsk ? "ask" : "done"}.json`
  );
  const nowTs = sentAt ?? Date.now();
  const signalPayload: Record<string, unknown> = {
    ok: outcome !== "failed",
    stage: "sent",
    jobId: corrJobId,
    job_id: corrJobId,
    generation,
    item: numericItem || null,
    item_or_task_id: canonicalRef,
    outcome,
    summary,
    artifact_path: resolvedArtifactPath ?? null,
    webhookConfigured,
    webhookDelivered,
    ...(webhookStatus !== undefined ? { webhookStatus } : {}),
    ...(webhookError ? { lastWebhookError: webhookError } : {}),
    ...(isAsk ? { askedAt: nowTs } : {}),
    sentAt: nowTs,
    completedAt: nowTs
  };
  writeAtomicJsonFile(signalFilePath, signalPayload);
  return signalFilePath;
}

export async function handleToolRequest(
  req: ToolRequestPayload,
  policy: SecurityPolicy = createSecurityPolicy()
): Promise<ToolResponsePayload> {
  const { requestId, tool, args, workspaces } = req;

  try {
    if (tool === "verify_workspace") {
      const target = typeof args.path === "string" ? args.path : "";
      const real = resolveRealPathSafe(target, policy.homeDir);
      const exists = fs.existsSync(real) && fs.statSync(real).isDirectory();
      const gitBranch = exists ? await detectGitBranch(real) : null;
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { exists, resolvedPath: real, gitBranch }
      };
    }

    const authorizeRead = () => {
      const activeLeases = loadActiveLeases(policy.leasesDir, Date.now(), policy.homeDir);
      const resolve = (leases: ActiveLeases) =>
        resolveSafeReadPath(args.path, args.workspace, workspaces, policy, leases);
      const target = resolve(activeLeases);
      touchResolvedLeaseActivity(target.resolvedPath, policy, activeLeases);
      return {
        target,
        guard: createReadGuard(target.resolvedPath, activeLeases, (leases) => resolve(leases).resolvedPath, policy)
      };
    };

    if (tool === "list_dir") {
      const { target, guard } = authorizeRead();
      const includeHidden = args.include_hidden === true;
      const entries = fs.readdirSync(target.resolvedPath, { withFileTypes: true })
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const items: Array<{ name: string; type: "dir" | "symlink" | "file"; size: number }> = [];
      for (const entry of entries) {
        if (guard.shouldYield()) await guard.yieldAndRefresh();
        if (!includeHidden && entry.name.startsWith(".")) continue;
        const full = path.join(target.resolvedPath, entry.name);
        let checked = full;
        try {
          // List a symlink only if its resolved destination is also visible, as before.
          if (entry.isSymbolicLink()) checked = resolveRealPathSafe(full, policy.homeDir);
        } catch {
          continue;
        }
        if (!guard.allows(full) || !guard.allows(checked)) continue;
        const stat = entry.isFile() ? liveRegularFile(full) : undefined;
        if (entry.isFile() && !stat) continue;
        items.push({
          name: entry.name,
          type: entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "symlink" : "file",
          size: stat?.size ?? 0
        });
      }
      guard.refresh();
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { path: target.resolvedPath, workspace: target.workspace.name, entries: items.filter((entry) => {
          const full = path.join(target.resolvedPath, entry.name);
          if (!guard.allows(full)) return false;
          if (entry.type !== "symlink") return true;
          try {
            return guard.allows(resolveRealPathSafe(full, policy.homeDir));
          } catch {
            return false;
          }
        }) }
      };
    }

    if (tool === "find_files") {
      const { target, guard } = authorizeRead();
      const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
      const maxResults = Math.max(1, Math.min(500, Number(args.max_results ?? 100) || 100));
      const regex = pattern
        ? globToRegex(pattern.includes("*") || pattern.includes("?") ? pattern : `*${pattern}*`)
        : null;
      const files: string[] = [];

      await walkFiles(target.resolvedPath, guard, (absPath, relPath) => {
        if (isSecretFile(absPath, policy)) {
          return true;
        }
        if (!regex || regex.test(path.basename(relPath)) || regex.test(relPath)) {
          files.push(absPath);
        }
        return files.length < maxResults;
      });

      guard.refresh();
      const visible = files.filter((file) =>
        guard.allows(file) && guard.allows(resolveRealPathSafe(file, policy.homeDir))
      );
      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { root: target.resolvedPath, count: visible.length, files: visible }
      };
    }

    if (tool === "read_file") {
      const { target, guard } = authorizeRead();
      const read = async (): Promise<Buffer> => {
        const buffer = await readKnownFile(target.resolvedPath, stat);
        guard.refresh();
        return buffer;
      };
      const stat = fs.statSync(target.resolvedPath);
      if (!stat.isFile()) {
        throw new Error(`'${target.resolvedPath}' is not a file`);
      }
      const media = detectMediaFormat(target.resolvedPath);
      if (media) {
        if (stat.size > MAX_MEDIA_BYTES) {
          throw new Error(`Media file is ${stat.size} bytes (> ${MAX_MEDIA_BYTES} bytes limit).`);
        }
        const buf = stat.size <= ASYNC_READ_THRESHOLD ? fs.readFileSync(target.resolvedPath) : await read();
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
      if (stat.size > MAX_READ_BYTES && args.start_line === undefined) {
        throw new Error(
          `File is ${stat.size} bytes (> ${MAX_READ_BYTES} bytes). Pass start_line and end_line to read a range.`
        );
      }
      const buf = stat.size <= ASYNC_READ_THRESHOLD ? fs.readFileSync(target.resolvedPath) : await read();
      if (looksBinary(buf)) {
        throw new Error(`File '${target.resolvedPath}' appears to be an unsupported binary file.`);
      }
      const raw = buf.toString("utf8");
      const lines = raw.split("\n");
      const start = Math.max(1, Number(args.start_line ?? 1) || 1);
      const end = Math.min(lines.length, Number(args.end_line ?? lines.length) || lines.length);
      const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join("\n");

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
      const { target, guard } = authorizeRead();
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) {
        throw new Error("'query' must be non-empty");
      }
      const isRegex = args.is_regex === true;
      const caseSensitive = args.case_sensitive !== false;
      const maxResults = Math.max(1, Math.min(300, Number(args.max_results ?? 100) || 100));

      const matcher = isRegex ? new RegExp(query, caseSensitive ? "" : "i") : null;
      const needleLower = caseSensitive ? query : query.toLowerCase();
      // An ASCII literal absent from UTF-8 bytes cannot occur in any decoded
      // line, even when the file contains malformed UTF-8. Use this only to
      // reject misses; existing line matching still determines all results.
      const asciiNeedle = !isRegex && caseSensitive && /^[\x00-\x7f]+$/.test(query)
        ? Buffer.from(query, "ascii")
        : undefined;
      const matches: Array<{ file: string; line: number; text: string }> = [];

      const stillVisible = (file: string): boolean => {
        try {
          return guard.allows(file) && path.relative(file, resolveRealPathSafe(file, policy.homeDir)) === "";
        } catch {
          return false;
        }
      };

      const scanFile = async (filePath: string, stat: fs.Stats): Promise<boolean> => {
        if (isSecretFile(filePath, policy) || stat.size > MAX_READ_BYTES) return true;
        let read: Buffer | Promise<Buffer>;
        try {
          read = readGrepFile(filePath, stat);
        } catch {
          return true;
        }
        let buf: Buffer;
        if (Buffer.isBuffer(read)) {
          buf = read;
        } else {
          try {
            buf = await read;
          } catch {
            // Other requests could have revoked scope even when this read failed.
            guard.refresh();
            return true;
          }
          guard.refresh();
          if (!stillVisible(filePath)) return true;
        }
        if (asciiNeedle && !buf.includes(asciiNeedle)) return true;
        if (buf.includes(0)) return true;
        const text = buf.toString("utf8");
        if (!asciiNeedle && !isRegex && caseSensitive && !text.includes(query)) return true;
        const lines = text.split("\n");
        const fileMatches: typeof matches = [];
        for (let i = 0; i < lines.length; i++) {
          if (i > 0 && i % 128 === 0 && guard.shouldYield()) {
            await guard.yieldAndRefresh();
            if (!stillVisible(filePath)) return true;
          }
          const lineText = lines[i]!;
          const hit = matcher
            ? matcher.test(lineText)
            : (caseSensitive ? lineText : lineText.toLowerCase()).includes(needleLower);
          if (hit) {
            fileMatches.push({ file: filePath, line: i + 1, text: lineText.slice(0, 300) });
            if (matches.length + fileMatches.length >= maxResults) break;
          }
        }
        matches.push(...fileMatches);
        return matches.length < maxResults;
      };

      const rootStat = fs.statSync(target.resolvedPath);
      if (rootStat.isFile()) {
        await scanFile(target.resolvedPath, rootStat);
      } else {
        await walkFiles(target.resolvedPath, guard, (absPath, _relPath, stat) => scanFile(absPath, stat));
      }
      guard.refresh();
      const visibility = new Map<string, boolean>();
      const visible = matches.filter(({ file }) => {
        const cached = visibility.get(file);
        if (cached !== undefined) return cached;
        const allowed = stillVisible(file);
        visibility.set(file, allowed);
        return allowed;
      });

      return {
        type: "tool_response",
        requestId,
        ok: true,
        result: { count: visible.length, matches: visible }
      };
    }

    if (tool === "git_readonly") {
      const { target } = authorizeRead();
      const gitArgs = validateGitReadonlyArgs(args.subcommand, args.staged, args.limit);
      const stat = fs.statSync(target.resolvedPath);
      const cwd = stat.isDirectory() ? target.resolvedPath : path.dirname(target.resolvedPath);
      if (args.subcommand === "diff" && stat.isFile()) {
        gitArgs.push("--", target.resolvedPath);
      }
      const res = await execArgvCommand(
        "git",
        ["-c", "core.fsmonitor=false", ...gitArgs],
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

    const authorizeWrite = () => {
      const access = loadActiveLeases(policy.leasesDir, Date.now(), policy.homeDir);
      const target = resolveSafeWritePath(args.path, args.workspace, workspaces, policy, access);
      touchResolvedLeaseActivity(target.resolvedPath, policy, access);
      return target;
    };
    const assertStillWritable = (absolutePath: string, original: fs.Stats | undefined) => {
      const current = resolveSafeWritePath(args.path, args.workspace, workspaces, policy);
      if (path.relative(absolutePath, current.resolvedPath) !== "") {
        throw new Error("Access denied: the write target changed while preparing the edit.");
      }
      assertUnchangedFile(absolutePath, original);
    };

    if (tool === "write_file") {
      const target = authorizeWrite();
      const newContent = typeof args.content === "string" ? args.content : "";
      const original = fs.statSync(target.resolvedPath, { throwIfNoEntry: false });
      const existed = Boolean(original);
      const oldContent = original ? (await readKnownFile(target.resolvedPath, original)).toString("utf8") : "";

      const operation = existed ? "write" : "create";
      const diff = await buildDiffPayload({
        filePath: target.resolvedPath,
        oldContent,
        newContent,
        operation,
        workspace: target.workspace,
        summary: existed ? `Overwrote ${target.relativePath}` : `Created ${target.relativePath}`
      });

      assertStillWritable(target.resolvedPath, original);
      fs.mkdirSync(path.dirname(target.resolvedPath), { recursive: true });
      fs.writeFileSync(target.resolvedPath, newContent, "utf8");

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
      const target = authorizeWrite();
      const original = fs.statSync(target.resolvedPath, { throwIfNoEntry: false });
      if (!original) {
        throw new Error(`File not found: ${target.resolvedPath}`);
      }
      const searchStr = typeof args.target === "string" ? args.target : "";
      const replaceStr = typeof args.replacement === "string" ? args.replacement : "";
      const replaceAll = args.replace_all === true;

      if (!searchStr) {
        throw new Error("'target' must be a non-empty string");
      }

      const oldContent = (await readKnownFile(target.resolvedPath, original)).toString("utf8");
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

      const diff = await buildDiffPayload({
        filePath: target.resolvedPath,
        oldContent,
        newContent,
        operation: "edit",
        workspace: target.workspace,
        summary: `Edited ${target.relativePath} (${occurrences} replacement${occurrences > 1 ? "s" : ""})`
      });

      assertStillWritable(target.resolvedPath, original);
      fs.writeFileSync(target.resolvedPath, newContent, "utf8");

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

    if (tool === "notify_orca_done") {
      if (!policy.orcaNotifyEnabled) {
        throw new Error("notify_orca_done is disabled by local security policy.");
      }
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) {
        throw new Error("'summary' must be a non-empty string.");
      }
      let outcome: "succeeded" | "failed" | "ask";
      if (
        args.outcome === "succeeded" ||
        args.outcome === "failed" ||
        args.outcome === "ask"
      ) {
        outcome = args.outcome;
      } else {
        throw new Error(
          `Invalid outcome '${String(args.outcome)}': must be one of 'succeeded', 'failed', or 'ask'.`
        );
      }
      const isAsk = outcome === "ask";
      const explicitGeneration = parseExplicitGenerationArg(args.generation);

      const rawRef = typeof args.item_or_task_id === "string" ? args.item_or_task_id.trim() : "";
      let numericItem = "";
      let corrJobId = "";
      let generation: number | null = null;

      if (rawRef) {
        const genMatch = rawRef.match(MANAGED_REF_WITH_GEN_RE);
        if (genMatch) {
          numericItem = genMatch[1] ? String(Number(genMatch[1])) : "";
          corrJobId = genMatch[2]!;
          const refGen = Number.parseInt(genMatch[3]!, 10);
          if (explicitGeneration !== null && explicitGeneration !== refGen) {
            throw new Error(
              `Conflicting generation between item_or_task_id (:g${refGen}) and explicit generation (${explicitGeneration}).`
            );
          }
          generation = refGen;
        } else {
          const pureItemMatch = rawRef.match(PURE_ITEM_REF_RE);
          if (pureItemMatch && !hasManagedJobRecord(policy, rawRef)) {
            numericItem = String(Number(pureItemMatch[1]!));
            generation = explicitGeneration;
          } else {
            const noGenMatch = rawRef.match(JOB_REF_WITHOUT_GEN_RE);
            if (noGenMatch) {
              numericItem = noGenMatch[1] ? String(Number(noGenMatch[1])) : "";
              corrJobId = noGenMatch[2]!;
              if (explicitGeneration === null) {
                throw new Error(
                  `Missing generation (:g<N>) in item_or_task_id '${rawRef}' for managed job '${corrJobId}'. Automatic generation backfill from .meta.json is forbidden.`
                );
              }
              generation = explicitGeneration;
            } else {
              throw new Error(
                `Invalid item_or_task_id '${rawRef}': expected '<item>:<jobId>:g<generation>' or '<jobId>:g<generation>' (with positive integer generation).`
              );
            }
          }
        }
      } else if (typeof args.job_id === "string" && args.job_id.trim()) {
        const candidateJob = args.job_id.trim();
        if (!isValidJobId(candidateJob)) {
          throw new Error(`Invalid job_id '${candidateJob}'.`);
        }
        if (explicitGeneration === null) {
          throw new Error(
            `Missing generation (:g<N>) for managed job '${candidateJob}'. Automatic generation backfill from .meta.json is forbidden.`
          );
        }
        corrJobId = candidateJob;
        generation = explicitGeneration;
      }

      if (corrJobId && generation === null) {
        throw new Error(
          `Missing generation (:g<N>) for managed job '${corrJobId}'. Automatic generation backfill from .meta.json is forbidden.`
        );
      }

      const metaExpectedArtifact = corrJobId
        ? readExpectedArtifactFromMeta(policy, corrJobId)
        : null;

      let resolvedArtifactPath: string | undefined;
      if (typeof args.artifact_path === "string" && args.artifact_path.trim()) {
        const expandedArtifact = expandHomePath(args.artifact_path.trim(), policy.homeDir);
        const artifact = resolveSafeReadPath(expandedArtifact, undefined, workspaces, policy);
        if (outcome === "succeeded") {
          assertPhysicalArtifactNonEmptyAndReadable(artifact.resolvedPath);
          assertNotTemporaryNotesArtifact(artifact.resolvedPath, policy, corrJobId);
        } else if (!fs.existsSync(artifact.resolvedPath)) {
          throw new Error(`Artifact not found: ${artifact.resolvedPath}`);
        }
        resolvedArtifactPath = artifact.resolvedPath;
      }

      if (outcome === "succeeded" && metaExpectedArtifact) {
        const safeExpected = resolveSafeReadPath(metaExpectedArtifact, undefined, workspaces, policy);
        assertPhysicalArtifactNonEmptyAndReadable(safeExpected.resolvedPath);
        if (!resolvedArtifactPath) {
          resolvedArtifactPath = safeExpected.resolvedPath;
        }
      }

      const canonicalRef =
        corrJobId && generation !== null
          ? numericItem
            ? `${numericItem}:${corrJobId}:g${generation}`
            : `${corrJobId}:g${generation}`
          : numericItem || rawRef;

      // When no orcaWebhookUrl is configured, pure job correlation IDs return via local Stage 1 signal file only.
      // Lease is NEVER self-revoked by notify_orca_done.
      if (corrJobId && generation !== null && !numericItem && !policy.orcaDryRun && !policy.orcaWebhookUrl) {
        const signalFilePath = persistStageOneJobSignal({
          policy,
          corrJobId,
          generation,
          numericItem,
          canonicalRef,
          outcome,
          summary,
          resolvedArtifactPath,
          webhookConfigured: false,
          webhookDelivered: false
        });
        return {
          type: "tool_response",
          requestId,
          ok: true,
          result: {
            mode: "local_signal",
            stage: "sent",
            outcome,
            jobId: corrJobId,
            generation,
            ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
            leaseRevoked: false
          }
        };
      }

      if (policy.orcaWebhookUrl) {
        let urlMasked = "https://***";
        try {
          const parsed = new URL(policy.orcaWebhookUrl);
          urlMasked = `${parsed.origin}/***`;
        } catch {
          throw new Error("Invalid orcaWebhookUrl configured.");
        }

        const webhookPayload = {
          event: isAsk ? "gemini_task_ask" : "gemini_task_done",
          stage: "sent",
          outcome,
          item_or_task_id: canonicalRef || null,
          ...(numericItem ? { item: numericItem } : {}),
          ...(corrJobId ? { job_id: corrJobId } : {}),
          ...(generation !== null ? { generation } : {}),
          summary,
          artifact_path: resolvedArtifactPath ?? null
        };

        if (policy.orcaDryRun) {
          return {
            type: "tool_response",
            requestId,
            ok: true,
            result: { dryRun: true, mode: "webhook", urlMasked, payload: webhookPayload }
          };
        }

        const sentAt = Date.now();
        // Stage ① (sent): Atomically persist local signal BEFORE Webhook POST so temporary HTTP failures never lose the signal!
        const signalFilePath =
          corrJobId && generation !== null
            ? persistStageOneJobSignal({
                policy,
                corrJobId,
                generation,
                numericItem,
                canonicalRef,
                outcome,
                summary,
                resolvedArtifactPath,
                webhookConfigured: true,
                webhookDelivered: false,
                sentAt
              })
            : null;

        let resp: Response;
        try {
          resp = await fetch(policy.orcaWebhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(webhookPayload),
            signal: AbortSignal.timeout(15_000)
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (corrJobId && generation !== null) {
            persistStageOneJobSignal({
              policy,
              corrJobId,
              generation,
              numericItem,
              canonicalRef,
              outcome,
              summary,
              resolvedArtifactPath,
              webhookConfigured: true,
              webhookDelivered: false,
              webhookError: errMsg,
              sentAt
            });
          }
          throw new Error(`Orca webhook POST network error: ${errMsg}`);
        }

        if (!resp.ok) {
          const httpErr = `Orca webhook POST failed with HTTP ${resp.status}`;
          if (corrJobId && generation !== null) {
            persistStageOneJobSignal({
              policy,
              corrJobId,
              generation,
              numericItem,
              canonicalRef,
              outcome,
              summary,
              resolvedArtifactPath,
              webhookConfigured: true,
              webhookDelivered: false,
              webhookStatus: resp.status,
              webhookError: httpErr,
              sentAt
            });
          }
          throw new Error(httpErr);
        }

        if (corrJobId && generation !== null) {
          persistStageOneJobSignal({
            policy,
            corrJobId,
            generation,
            numericItem,
            canonicalRef,
            outcome,
            summary,
            resolvedArtifactPath,
            webhookConfigured: true,
            webhookDelivered: true,
            webhookStatus: resp.status,
            sentAt
          });
        }

        return {
          type: "tool_response",
          requestId,
          ok: true,
          result: {
            mode: "webhook",
            stage: "sent",
            outcome,
            ...(corrJobId ? { jobId: corrJobId } : {}),
            ...(generation !== null ? { generation } : {}),
            status: resp.status,
            urlMasked,
            ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
            leaseRevoked: false
          }
        };
      }

      const targetBot = policy.orcaDefaultBot.trim();
      if (!targetBot) {
        throw new Error(
          "Missing target bot for CLI handoff: orcaDefaultBot is empty. Configure --orca-bot (or GEMINI_MCP_ORCA_BOT / orcaDefaultBot in config.json), or configure --orca-webhook-url (or GEMINI_MCP_ORCA_WEBHOOK_URL)."
        );
      }

      if (!policy.orcaDryRun && !process.env.ORCA_TERMINAL_HANDLE) {
        throw new Error(
          "Cannot run 'orca orchestration send' outside an Orca terminal (ORCA_TERMINAL_HANDLE is not set). Configure --orca-webhook-url (or GEMINI_MCP_ORCA_WEBHOOK_URL), or launch gemini-mcp.cjs inside an Orca terminal."
        );
      }

      const orcaArgs = [
        "orchestration",
        "send",
        "--to",
        `bot:${targetBot}`,
        "--type",
        "handoff",
        "--subject",
        `Gemini Task ${outcome}${canonicalRef ? ` (${canonicalRef})` : ""}`,
        "--body",
        `[outcome=${outcome}]${canonicalRef ? ` [ref=${canonicalRef}]` : ""}\n${summary}`
      ];
      if (numericItem && /^\d+$/.test(numericItem)) {
        orcaArgs.push("--item", numericItem);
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

      const sentAt = Date.now();
      let signalFilePath: string | null = null;
      if (corrJobId && generation !== null) {
        signalFilePath = persistStageOneJobSignal({
          policy,
          corrJobId,
          generation,
          numericItem,
          canonicalRef,
          outcome,
          summary,
          resolvedArtifactPath,
          webhookConfigured: false,
          webhookDelivered: false,
          sentAt
        });
      }

      const res = await execArgvCommand("orca", orcaArgs, process.cwd(), 15_000);
      if (res.exitCode === 0 && corrJobId && generation !== null) {
        persistStageOneJobSignal({
          policy,
          corrJobId,
          generation,
          numericItem,
          canonicalRef,
          outcome,
          summary,
          resolvedArtifactPath,
          webhookConfigured: false,
          webhookDelivered: true,
          sentAt
        });
      }
      return {
        type: "tool_response",
        requestId,
        ok: res.exitCode === 0,
        ...(res.exitCode !== 0 ? { error: res.stderr || "orca orchestration send failed" } : {}),
        result: {
          mode: "cli",
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(isAsk ? { askFile: signalFilePath } : { doneFile: signalFilePath }),
          leaseRevoked: false
        }
      };
    }

    if (tool === "start_fixed_job") {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (DEPRECATED_FIXED_JOB_ACTIONS.has(action)) {
        throw new Error(
          `Fixed job action '${action}' is deprecated and disabled (fail-closed).`
        );
      }
      const target = resolveSafeWritePath(args.worktree_path, undefined, workspaces, policy);
      const nowMs = Date.now();
      const activeLease = findMatchingActiveLease(
        policy.leasesDir,
        target.resolvedPath,
        nowMs,
        policy.homeDir
      );
      if (activeLease) {
        touchLeaseActivity(policy.leasesDir, target.resolvedPath, nowMs, policy.homeDir);
      }
      const leaseAllowsJobs = Boolean(activeLease && activeLease.enableFixedJobs);
      if (!policy.enableFixedJobs && !leaseAllowsJobs) {
        throw new Error(
          "start_fixed_job is disabled by default (Model 1). Enable enableFixedJobs locally or acquire an active worktree job lease for Model 2."
        );
      }
      const spec = activeLease
        ? activeLease.enableFixedJobs
          ? activeLease.fixedActions?.[action]
          : undefined
        : policy.enableFixedJobs
          ? policy.fixedJobActions[action]
          : undefined;
      if (!spec) {
        throw new Error(`Unknown or unpermitted fixed job action '${action}'.`);
      }
      const stat = fs.statSync(target.resolvedPath);
      if (!stat.isDirectory()) {
        throw new Error(`worktree_path '${target.resolvedPath}' must be a directory.`);
      }

      const jobArgs = buildValidatedFixedJobArgs(action, spec.args, args, workspaces, policy);
      const spawnSpec = resolvePlatformSpawnSpec(spec.command, jobArgs);

      const fixedJobsDir = expandHomePath(policy.fixedJobsDir, policy.homeDir);
      const jobId = `fjob_${crypto.randomBytes(6).toString("hex")}`;
      const record: FixedJobRecord = {
        id: jobId,
        action,
        cwd: target.resolvedPath,
        viaLease: leaseAllowsJobs,
        status: "running",
        exitCode: null,
        stdout: "",
        stderr: "",
        startedAt: Date.now(),
        finishedAt: null
      };
      fixedJobs.set(jobId, record);
      writeFixedJobMeta(fixedJobsDir, record);
      const { stdoutPath, stderrPath } = getFixedJobPaths(fixedJobsDir, jobId);

      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: target.resolvedPath,
        shell: false,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments === true,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let settled = false;
      const finalizeRecord = (code: number) => {
        if (settled) return;
        settled = true;
        record.status = "exited";
        record.exitCode = code;
        record.finishedAt = Date.now();
        writeFixedJobMeta(fixedJobsDir, record);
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
      const fixedJobsDir = expandHomePath(policy.fixedJobsDir, policy.homeDir);
      const record = fixedJobs.get(jobId) ?? loadPersistedFixedJob(fixedJobsDir, jobId);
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

/*
 * Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Added 3-layer physical read/write boundary isolation, dangling-symlink-safe lstat/readlink resolution,
 * NTFS ADS / trailing-dot / reserved-name / lowercase HEAD guards, ~/.gemini-mcp self-protection,
 * fail-closed readOnlyRoots, tilde expansion, secret-file and package-manifest protection, and git_readonly hardening.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Workspace } from "@gemini-mcp/shared";

export interface ResolvedWorkspacePath {
  resolvedPath: string;
  workspace: Workspace;
  relativePath: string;
}

export interface FixedJobActionSpec {
  command: string;
  args: string[];
}

export interface JobLease {
  jobId: string;
  worktreePath: string;
  allowWrite: boolean;
  enableFixedJobs: boolean;
  fixedActions?: Record<string, FixedJobActionSpec>;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number | null;
}

export interface SecurityPolicy {
  readOnlyRoots: string[];
  writableRoots: string[];
  protectedFileNames: string[];
  protectedPathSegments: string[];
  secretFilePatterns: RegExp[];
  enableFixedJobs: boolean;
  fixedJobActions: Record<string, FixedJobActionSpec>;
  configDir: string;
  fixedActionsScriptPath: string;
  leasesDir: string;
  jobsDir: string;
  fixedJobsDir: string;
  trustRemoteWorkspaces: boolean;
  orcaNotifyEnabled: boolean;
  orcaDefaultBot: string;
  orcaWebhookUrl: string;
  orcaDryRun: boolean;
}

const MAX_SYMLINK_DEPTH = 32;
const RESERVED_WINDOWS_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
const PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const DEFAULT_PROTECTED_FILES = [
  "soul.md",
  "memory.md",
  ".gitmodules",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".yarnrc.yml"
];

export function resolveProtectedFileNames(customFiles?: string[] | string): string[] {
  const extra = Array.isArray(customFiles)
    ? customFiles
    : typeof customFiles === "string"
      ? customFiles.split(",")
      : [];
  const normalized = extra.map((s) => s.trim().toLowerCase()).filter(Boolean);
  return Array.from(new Set([...DEFAULT_PROTECTED_FILES, ...normalized]));
}

const DEFAULT_PROTECTED_SEGMENTS = [".git", ".githooks", ".vscode"];

export const DEFAULT_SECRET_PATTERNS = [
  /^\.env($|\.)/i,
  /^\.dev\.vars($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /^auth\.json$/i,
  /^\.credentials\.json$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.pypirc$/i
];

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function getDefaultFixedActionsScriptPath(): string {
  const env =
    process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT?.trim() ||
    process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT?.trim();
  return env
    ? path.resolve(expandHomePath(env))
    : path.join(os.homedir(), ".gemini-mcp", "fixed-actions.mjs");
}

export function buildDefaultFixedJobActions(
  fixedActionsScriptPath = getDefaultFixedActionsScriptPath()
): Record<string, FixedJobActionSpec> {
  return {
    test: { command: "npm", args: ["test"] },
    lint: { command: "npm", args: ["run", "typecheck"] },
    omp_run: { command: process.execPath, args: [fixedActionsScriptPath, "omp_run"] },
    shipping_gate: { command: process.execPath, args: [fixedActionsScriptPath, "shipping_gate"] },
    commit_push_pr: { command: process.execPath, args: [fixedActionsScriptPath, "commit_push_pr"] },
    check_pr_gate: { command: process.execPath, args: [fixedActionsScriptPath, "check_pr_gate"] },
    local_hand: { command: process.execPath, args: [fixedActionsScriptPath, "local_hand"] }
  };
}

export const DEFAULT_FIXED_JOB_ACTIONS: Record<string, FixedJobActionSpec> =
  buildDefaultFixedJobActions();

export function getDefaultLeasesDir(): string {
  const env = process.env.GEMINI_MCP_LEASES_DIR?.trim();
  return env
    ? path.resolve(expandHomePath(env))
    : path.join(os.homedir(), ".gemini-mcp", "leases");
}

export function getDefaultJobsDir(): string {
  const env =
    process.env.GEMINI_MCP_JOBS_DIR?.trim() || process.env.ORCA_GEMINI_JOBS_DIR?.trim();
  return env
    ? path.resolve(expandHomePath(env))
    : path.join(os.homedir(), ".gemini-mcp", "jobs");
}

export function getDefaultFixedJobsDir(): string {
  const env = process.env.GEMINI_MCP_FIXED_JOBS_DIR?.trim();
  return env
    ? path.resolve(expandHomePath(env))
    : path.join(os.homedir(), ".gemini-mcp", "fixed-jobs");
}

export function createSecurityPolicy(overrides: Partial<SecurityPolicy> = {}): SecurityPolicy {
  const fixedActionsScriptPath =
    overrides.fixedActionsScriptPath ?? getDefaultFixedActionsScriptPath();
  return {
    readOnlyRoots: (overrides.readOnlyRoots ?? []).map(expandHomePath),
    writableRoots: (overrides.writableRoots ?? []).map(expandHomePath),
    protectedFileNames: (overrides.protectedFileNames ?? DEFAULT_PROTECTED_FILES).map((s) =>
      s.toLowerCase()
    ),
    protectedPathSegments: (overrides.protectedPathSegments ?? DEFAULT_PROTECTED_SEGMENTS).map((s) =>
      s.toLowerCase()
    ),
    secretFilePatterns: overrides.secretFilePatterns ?? DEFAULT_SECRET_PATTERNS,
    enableFixedJobs: overrides.enableFixedJobs ?? false,
    fixedJobActions:
      overrides.fixedJobActions ?? buildDefaultFixedJobActions(fixedActionsScriptPath),
    configDir: overrides.configDir
      ? path.resolve(expandHomePath(overrides.configDir))
      : path.join(os.homedir(), ".gemini-mcp"),
    fixedActionsScriptPath,
    leasesDir: overrides.leasesDir
      ? path.resolve(expandHomePath(overrides.leasesDir))
      : getDefaultLeasesDir(),
    jobsDir: overrides.jobsDir
      ? path.resolve(expandHomePath(overrides.jobsDir))
      : getDefaultJobsDir(),
    fixedJobsDir: overrides.fixedJobsDir
      ? path.resolve(expandHomePath(overrides.fixedJobsDir))
      : getDefaultFixedJobsDir(),
    trustRemoteWorkspaces: overrides.trustRemoteWorkspaces ?? false,
    orcaNotifyEnabled: overrides.orcaNotifyEnabled ?? true,
    orcaDefaultBot: overrides.orcaDefaultBot ?? "",
    orcaWebhookUrl: overrides.orcaWebhookUrl ?? "",
    orcaDryRun: overrides.orcaDryRun ?? false
  };
}

/**
 * Rejects dangerous cross-platform path syntax such as Windows NTFS alternate data streams (:),
 * trailing dots/spaces on segments, control characters, and Windows reserved device names.
 */
export function assertSafePathSyntax(inputPath: string): void {
  if (PATH_CONTROL_CHAR_RE.test(inputPath)) {
    throw new Error("Access denied: control characters are forbidden in path.");
  }
  if (/^(\\\\[.?]\\|\\\\)/.test(inputPath)) {
    throw new Error("Access denied: UNC or device namespace path is forbidden.");
  }
  const withoutDrive = inputPath.replace(/^[A-Za-z]:(?=[\\/]|$)/, "");
  const segments = withoutDrive.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      continue;
    }
    if (seg.includes(":")) {
      throw new Error(
        `Access denied: colon/alternate data stream syntax in '${seg}' is forbidden.`
      );
    }
    if (/[.\s]$/.test(seg)) {
      throw new Error(
        `Access denied: trailing dot or whitespace in path segment '${seg}' is forbidden.`
      );
    }
    if (RESERVED_WINDOWS_DEVICE_RE.test(seg)) {
      throw new Error(
        `Access denied: reserved device name '${seg}' is forbidden.`
      );
    }
  }
}

/**
 * Resolves the realpath of an existing file/dir, or for a not-yet-existing path (including
 * dangling symlinks and parent-directory symlinks), walks up with lstatSync, follows any
 * symlink via readlinkSync with a cycle limit, and re-attaches remaining segments.
 */
export function resolveRealPathSafe(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error("Access denied: too many levels of symbolic links while resolving path.");
  }
  const raw = depth === 0 ? expandHomePath(targetPath) : targetPath;
  const abs = path.resolve(raw.replace(/^\\\\\?\\/, ""));
  const missingSegments: string[] = [];
  let cursor = abs;

  while (true) {
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return missingSegments.length > 0 ? path.join(cursor, ...missingSegments) : cursor;
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
      continue;
    }
    if (st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(cursor).replace(/^\\\\\?\\/, "");
      const realParent = fs.realpathSync(path.dirname(cursor));
      const nextBase = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.resolve(realParent, linkTarget);
      const nextFull =
        missingSegments.length > 0 ? path.join(nextBase, ...missingSegments) : nextBase;
      return resolveRealPathSafe(nextFull, depth + 1);
    }
    const realBase = fs.realpathSync(cursor).replace(/^\\\\\?\\/, "");
    return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
  }
}

export function isInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getInviolablePaths(policy: SecurityPolicy): string[] {
  const raw = [
    path.join(os.homedir(), ".gemini-mcp"),
    policy.configDir,
    policy.leasesDir,
    policy.jobsDir,
    policy.fixedJobsDir,
    policy.fixedActionsScriptPath
  ].filter(Boolean);
  const resolved = new Set<string>();
  for (const p of raw) {
    try {
      resolved.add(resolveRealPathSafe(p));
    } catch {
      resolved.add(path.resolve(expandHomePath(p)));
    }
  }
  return Array.from(resolved);
}

export function isInviolablePath(resolvedPath: string, policy: SecurityPolicy): boolean {
  for (const inv of getInviolablePaths(policy)) {
    if (isInsideRoot(resolvedPath, inv)) {
      return true;
    }
  }
  return false;
}

export function isSecretFile(resolvedPath: string, policy: SecurityPolicy): boolean {
  const base = path.basename(resolvedPath);
  return policy.secretFilePatterns.some((re) => re.test(base));
}

export function isProtectedWriteTarget(resolvedPath: string, policy: SecurityPolicy): string | null {
  const baseLower = path.basename(resolvedPath).toLowerCase();
  if (policy.protectedFileNames.includes(baseLower)) {
    return `Protected file '${path.basename(resolvedPath)}' cannot be modified.`;
  }
  const segments = resolvedPath.split(/[\\/]+/).map((s) => s.toLowerCase());
  for (const seg of policy.protectedPathSegments) {
    if (segments.includes(seg)) {
      return `Protected path segment '${seg}' cannot be modified.`;
    }
  }
  if (isSecretFile(resolvedPath, policy)) {
    return `Secret file '${path.basename(resolvedPath)}' cannot be modified.`;
  }
  return null;
}

function buildRootWorkspaces(roots: string[], labelPrefix: string): Workspace[] {
  return roots
    .map((r) => expandHomePath(r))
    .filter(Boolean)
    .map((r, idx) => ({
      id: `${labelPrefix}_${idx}`,
      name: `${labelPrefix}:${path.basename(r) || r}`,
      path: r,
      description: labelPrefix,
      enabled: true,
      createdAt: 0,
      lastVerifiedAt: null,
      existsOnClient: null,
      gitBranch: null
    }));
}

export function isValidJobId(jobId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(jobId);
}

export function isValidTaskId(taskId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/.test(taskId);
}

export function loadActiveLeases(leasesDir: string, nowMs = Date.now()): JobLease[] {
  if (!leasesDir || !fs.existsSync(leasesDir)) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(leasesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active: JobLease[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const filePath = path.join(leasesDir, ent.name);
    try {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as Partial<JobLease>;
      if (
        !parsed ||
        typeof parsed.jobId !== "string" ||
        !isValidJobId(parsed.jobId) ||
        typeof parsed.worktreePath !== "string" ||
        !parsed.worktreePath.trim() ||
        typeof parsed.expiresAt !== "number" ||
        !Number.isFinite(parsed.expiresAt)
      ) {
        continue;
      }
      if (parsed.revokedAt !== undefined && parsed.revokedAt !== null) {
        continue;
      }
      if (nowMs >= parsed.expiresAt) {
        continue;
      }
      active.push({
        jobId: parsed.jobId,
        worktreePath: resolveRealPathSafe(parsed.worktreePath),
        allowWrite: parsed.allowWrite === true,
        enableFixedJobs: parsed.enableFixedJobs === true,
        fixedActions: parsed.fixedActions,
        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
        expiresAt: parsed.expiresAt,
        revokedAt: null
      });
    } catch {
      // Ignore malformed lease files (fail-closed)
    }
  }
  return active;
}

export function findMatchingActiveLease(
  leasesDir: string,
  targetPath: string,
  nowMs = Date.now()
): JobLease | null {
  const realTarget = resolveRealPathSafe(targetPath);
  const leases = loadActiveLeases(leasesDir, nowMs);
  for (const lease of leases) {
    if (isInsideRoot(realTarget, lease.worktreePath)) {
      return lease;
    }
  }
  return null;
}

export function revokeLease(leasesDir: string, jobId: string, nowMs = Date.now()): boolean {
  if (!leasesDir || !isValidJobId(jobId)) {
    return false;
  }
  const leasePath = path.join(leasesDir, `${jobId}.json`);
  if (!fs.existsSync(leasePath)) {
    return false;
  }
  try {
    const raw = fs.readFileSync(leasePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    parsed.revokedAt = nowMs;
    const tmp = `${leasePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, leasePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveSafeReadPath(
  inputPath: unknown,
  workspaceArg: unknown,
  workspaces: Workspace[],
  policy: SecurityPolicy
): ResolvedWorkspacePath {
  const roWorkspaces =
    policy.readOnlyRoots.length > 0
      ? buildRootWorkspaces(policy.readOnlyRoots, "ro")
      : policy.trustRemoteWorkspaces
        ? workspaces.filter((w) => w.enabled)
        : [];
  const leaseRoots = loadActiveLeases(policy.leasesDir).map((l) => l.worktreePath);
  const rwWorkspaces = buildRootWorkspaces([...policy.writableRoots, ...leaseRoots], "rw");
  const combined = [...rwWorkspaces, ...roWorkspaces];
  if (combined.length === 0) {
    throw new Error(
      "Access denied: no readable or writable roots are configured (fail-closed). Configure --ro-roots or --rw-roots locally."
    );
  }

  const resolved = resolveSafePath(inputPath, workspaceArg, combined);
  if (isInviolablePath(resolved.resolvedPath, policy)) {
    throw new Error(
      "Access denied: client state directory (~/.gemini-mcp) is strictly protected from tool access."
    );
  }
  if (isSecretFile(resolved.resolvedPath, policy)) {
    throw new Error(
      `Access denied: '${path.basename(resolved.resolvedPath)}' is blocked by secret-file guard.`
    );
  }
  return resolved;
}

export function resolveSafeWritePath(
  inputPath: unknown,
  workspaceArg: unknown,
  _workspaces: Workspace[],
  policy: SecurityPolicy
): ResolvedWorkspacePath {
  const leaseRoots = loadActiveLeases(policy.leasesDir)
    .filter((l) => l.allowWrite)
    .map((l) => l.worktreePath);
  const rwWorkspaces = buildRootWorkspaces([...policy.writableRoots, ...leaseRoots], "rw");
  if (rwWorkspaces.length === 0) {
    throw new Error(
      "Write denied: writable_roots is empty (fail-closed). Configure writable_roots locally to allow writes."
    );
  }

  const resolved = resolveSafePath(inputPath, workspaceArg, rwWorkspaces);
  if (isInviolablePath(resolved.resolvedPath, policy)) {
    throw new Error(
      "Write denied: client state directory (~/.gemini-mcp) is strictly protected from tool access."
    );
  }
  const protectedReason = isProtectedWriteTarget(resolved.resolvedPath, policy);
  if (protectedReason) {
    throw new Error(`Write denied: ${protectedReason}`);
  }
  if (path.basename(resolved.resolvedPath).toLowerCase() === "head") {
    throw new Error("Write denied: creating or modifying HEAD (bare-repo injection) is blocked.");
  }
  return resolved;
}

export function validateGitReadonlyArgs(
  subcommand: unknown,
  staged: unknown,
  limit: unknown
): string[] {
  if (subcommand !== "status" && subcommand !== "diff" && subcommand !== "log") {
    throw new Error(
      `git_readonly rejected subcommand '${String(subcommand)}': only status, diff, log are allowed.`
    );
  }
  if (subcommand === "status") {
    return ["status", "--short", "--branch"];
  }
  if (subcommand === "diff") {
    return staged === true
      ? ["diff", "--no-ext-diff", "--no-textconv", "--staged"]
      : ["diff", "--no-ext-diff", "--no-textconv"];
  }
  const n =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(1, Math.min(50, Math.floor(limit)))
      : 10;
  return ["log", "-n", String(n), "--oneline"];
}

export function resolveSafePath(
  inputPath: unknown,
  workspaceArg: unknown,
  workspaces: Workspace[]
): ResolvedWorkspacePath {
  const enabled = workspaces.filter((w) => w.enabled);
  if (enabled.length === 0) {
    throw new Error("No enabled workspaces are registered. Add and enable a workspace in the WebUI.");
  }

  let matchedWs: Workspace | undefined;
  if (typeof workspaceArg === "string" && workspaceArg.trim().length > 0) {
    const needle = workspaceArg.trim();
    matchedWs = enabled.find((w) => w.id === needle || w.name === needle || w.path === needle);
    if (!matchedWs) {
      throw new Error(`Enabled workspace '${needle}' not found.`);
    }
  }

  const rawInput = typeof inputPath === "string" ? inputPath : "";
  const rawPath = rawInput.trim();
  if (!rawPath) {
    if (matchedWs) {
      const realRoot = resolveRealPathSafe(matchedWs.path);
      return { resolvedPath: realRoot, workspace: matchedWs, relativePath: "." };
    }
    if (enabled.length === 1) {
      const only = enabled[0]!;
      return { resolvedPath: resolveRealPathSafe(only.path), workspace: only, relativePath: "." };
    }
    throw new Error("Missing 'path' argument.");
  }

  assertSafePathSyntax(rawInput);
  const expandedRaw = expandHomePath(rawPath);

  let candidateAbs: string;
  if (path.isAbsolute(expandedRaw)) {
    candidateAbs = expandedRaw;
  } else {
    const baseWs =
      matchedWs ??
      (enabled.length === 1
        ? enabled[0]!
        : (() => {
            throw new Error(
              "Relative path requires 'workspace' argument when multiple workspaces exist."
            );
          })());
    candidateAbs = path.join(expandHomePath(baseWs.path), expandedRaw);
  }

  const realCandidate = resolveRealPathSafe(candidateAbs);
  assertSafePathSyntax(realCandidate);

  const candidates = matchedWs ? [matchedWs] : enabled;
  for (const ws of candidates) {
    const realRoot = resolveRealPathSafe(ws.path);
    if (isInsideRoot(realCandidate, realRoot)) {
      const rel = path.relative(realRoot, realCandidate) || ".";
      return { resolvedPath: realCandidate, workspace: ws, relativePath: rel };
    }
  }

  throw new Error(`Access denied: '${rawPath}' resolves outside allowed root boundaries.`);
}

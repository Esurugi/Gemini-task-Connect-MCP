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
  generation?: number;
  worktreePath: string;
  repoRoot?: string | null;
  branchName?: string | null;
  allowWrite: boolean;
  enableFixedJobs: boolean;
  fixedActions?: Record<string, FixedJobActionSpec>;
  preserveWhileActive?: boolean;
  deniedReadPaths?: string[];
  createdAt: number;
  lastActivityAt?: number;
  ttlMs?: number;
  expiresAt: number;
  revokedAt?: number | null;
}

export interface AllowedRootsConfig {
  readOnlyRoots?: string[];
  writableRoots?: string[];
}

export interface SecurityPolicy {
  homeDir: string;
  orcaHomeDir: string;
  allowedRootsPath: string | null;
  lockReadOnlyRoots: boolean;
  lockWritableRoots: boolean;
  readOnlyRoots: string[];
  writableRoots: string[];
  protectedFileNames: string[];
  protectedPathSegments: string[];
  secretFilePatterns: RegExp[];
  enableFixedJobs: boolean;
  fixedJobActions: Record<string, FixedJobActionSpec>;
  leasesDir: string;
  jobsDir: string;
  fixedJobsDir: string;
  orcaNotifyEnabled: boolean;
  orcaDefaultBot: string;
  orcaWebhookUrl: string;
  orcaDryRun: boolean;
}

export const DEPRECATED_FIXED_JOB_ACTIONS = new Set(["omp_run", "local_hand"]);

const DEFAULT_LEASE_SLIDING_TTL_MS = 45 * 60 * 1000;
const MAX_PRESERVED_ACTIVE_LEASE_IDLE_MS = 14 * 24 * 60 * 60 * 1000;

const DEFAULT_PROTECTED_FILES = [".gitmodules"];
const DEFAULT_PROTECTED_SEGMENTS = [".git", ".githooks", ".vscode"];
const DEFAULT_SECRET_PATTERNS = [
  /^\.env($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /^auth\.json$/i,
  /^\.credentials\.json$/i
];

const BOT_PROTECTED_REALPATH_RE =
  /(?:^|\/)\.orca\/bots\/[^/]+\/(?:soul\.md|memory\.md|bot-role\.json)$/i;
const BOT_REL_PROTECTED_RE =
  /^[^/]+\/(?:soul\.md|memory\.md|bot-role\.json)$/i;
const DECISION_LOG_FILE_RE =
  /(?:^|[\\/])(?:\.orca_decisions|[^\\/]+_decisions)\.md$/i;

const CAPTURED_OS_TMPDIR = os.tmpdir();
let cachedIsolatedTestHomeDir: string | null = null;

export function isInsideTmpDir(candidatePath: string): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  if (process.platform !== "win32" && /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return false;
  }
  if (!path.isAbsolute(trimmed)) {
    return false;
  }
  const absCandidate = path.resolve(trimmed);
  const absTmp = path.resolve(CAPTURED_OS_TMPDIR);
  const normCandidate = process.platform === "win32" ? absCandidate.toLowerCase() : absCandidate;
  const normTmp = process.platform === "win32" ? absTmp.toLowerCase() : absTmp;
  const rel = path.relative(normTmp, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isTestRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  if (
    Boolean(env.NODE_TEST_CONTEXT) ||
    env.ORCA_ISOLATED_TEST === "1" ||
    env.ORCA_TEST_MODE === "1"
  ) {
    return true;
  }
  if (Array.isArray(process.execArgv) && process.execArgv.includes("--test")) {
    return true;
  }
  const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
  return /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test-[^/]+\.[cm]?[jt]sx?$)/i.test(entry);
}

/**
 * Resolves the effective user home directory strictly via environment variables / isolated temp roots.
 * Under test execution (`NODE_TEST_CONTEXT` / `ORCA_ISOLATED_TEST=1` / `--test`),
 * automatically isolates to an ephemeral directory under `os.tmpdir()` unless
 * `ORCA_HOME_DIR` is explicitly provided.
 */
export function resolveEffectiveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitOrcaHome = env.ORCA_HOME_DIR?.trim();
  if (explicitOrcaHome) {
    return path.resolve(explicitOrcaHome);
  }
  const envHome = (env.USERPROFILE || env.HOME || "").trim();
  if (isTestRuntime(env)) {
    if (envHome && isInsideTmpDir(envHome)) {
      return path.resolve(envHome);
    }
    if (!cachedIsolatedTestHomeDir) {
      cachedIsolatedTestHomeDir = fs.mkdtempSync(
        path.join(CAPTURED_OS_TMPDIR, `gemini-mcp-isolated-home-${process.pid}-`)
      );
    }
    return cachedIsolatedTestHomeDir;
  }
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(CAPTURED_OS_TMPDIR, `gemini-mcp-fallback-home-${process.pid}`);
}

/**
 * Expands leading `~`, `~/...`, or `~\...` against `homeDir`.
 */
export function expandHomePath(
  inputPath: string,
  homeDir = resolveEffectiveHomeDir()
): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    if (homeDir) {
      if (trimmed === "~") {
        return homeDir;
      }
      const rest = trimmed.slice(2).replace(/[\\/]+/g, path.sep);
      return path.join(homeDir, rest);
    }
  }
  return trimmed;
}

export function getDefaultOrcaHomeDir(homeDir = resolveEffectiveHomeDir()): string {
  const env = process.env.ORCA_ROOT?.trim() || process.env.ORCA_HOME?.trim();
  return env ? path.resolve(expandHomePath(env, homeDir)) : path.join(homeDir, ".orca");
}

export function getDefaultAllowedRootsPath(
  homeDir = resolveEffectiveHomeDir()
): string | null {
  const env =
    process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH?.trim() ||
    process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH?.trim();
  return env ? path.resolve(expandHomePath(env, homeDir)) : null;
}

export function loadAllowedRootsFile(
  filePath: string,
  homeDir = resolveEffectiveHomeDir()
): AllowedRootsConfig | null {
  const expandedPath = expandHomePath(filePath, homeDir);
  if (!expandedPath) return null;
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(expandedPath, "utf8").replace(/^\uFEFF/, "");
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Invalid JSON in allowed roots file '${expandedPath}': ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid allowed roots file '${expandedPath}': expected a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  const rawRo = obj.readOnlyRoots ?? obj.read_only_roots;
  const rawRw = obj.writableRoots ?? obj.writable_roots;

  const normalizeList = (val: unknown, field: string): string[] | undefined => {
    if (val === undefined) return undefined;
    if (!Array.isArray(val)) {
      throw new Error(`Invalid '${field}' in '${expandedPath}': expected an array of path strings.`);
    }
    return val
      .filter((item): item is string => typeof item === "string")
      .map((item) => expandHomePath(item, homeDir))
      .filter(Boolean);
  };

  const readOnlyRoots = normalizeList(rawRo, "readOnlyRoots");
  const writableRoots = normalizeList(rawRw, "writableRoots");
  return {
    ...(readOnlyRoots !== undefined ? { readOnlyRoots } : {}),
    ...(writableRoots !== undefined ? { writableRoots } : {})
  };
}

export function resolveEffectiveRoots(policy: SecurityPolicy): {
  readOnlyRoots: string[];
  writableRoots: string[];
} {
  const policyAllowedPath = policy.allowedRootsPath?.trim();
  const dynamicPath = policyAllowedPath
    ? path.resolve(expandHomePath(policyAllowedPath, policy.homeDir))
    : getDefaultAllowedRootsPath(policy.homeDir);

  const dynamicRoots = dynamicPath ? loadAllowedRootsFile(dynamicPath, policy.homeDir) : null;

  const envRo = process.env.GEMINI_MCP_READ_ONLY_ROOTS?.trim();
  const envRw = process.env.GEMINI_MCP_WRITABLE_ROOTS?.trim();
  const splitEnv = (raw: string): string[] =>
    raw
      .split(",")
      .map((s) => expandHomePath(s, policy.homeDir))
      .filter(Boolean);

  const rawReadOnly = policy.lockReadOnlyRoots
    ? policy.readOnlyRoots
    : envRo
      ? splitEnv(envRo)
      : dynamicRoots?.readOnlyRoots !== undefined
        ? dynamicRoots.readOnlyRoots
        : policy.readOnlyRoots;

  const rawWritable = policy.lockWritableRoots
    ? policy.writableRoots
    : envRw
      ? splitEnv(envRw)
      : dynamicRoots?.writableRoots !== undefined
        ? dynamicRoots.writableRoots
        : policy.writableRoots;

  return {
    readOnlyRoots: rawReadOnly.map((r) => expandHomePath(r, policy.homeDir)).filter(Boolean),
    writableRoots: rawWritable.map((r) => expandHomePath(r, policy.homeDir)).filter(Boolean)
  };
}

export function getDefaultFixedActionsScriptPath(
  homeDir = resolveEffectiveHomeDir()
): string {
  const env =
    process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT?.trim() ||
    process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT?.trim() ||
    process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT?.trim();
  return env
    ? path.resolve(expandHomePath(env, homeDir))
    : path.join(homeDir, ".gemini-mcp", "scripts", "fixed-actions.mjs");
}

export function buildDefaultFixedJobActions(
  fixedActionsScriptPath = getDefaultFixedActionsScriptPath()
): Record<string, FixedJobActionSpec> {
  return {
    test: { command: "npm", args: ["test"] },
    lint: { command: "npm", args: ["run", "typecheck"] },
    shipping_gate: { command: process.execPath, args: [fixedActionsScriptPath, "shipping_gate"] },
    commit_push_pr: { command: process.execPath, args: [fixedActionsScriptPath, "commit_push_pr"] },
    check_pr_gate: { command: process.execPath, args: [fixedActionsScriptPath, "check_pr_gate"] }
  };
}

export const DEFAULT_FIXED_JOB_ACTIONS: Record<string, FixedJobActionSpec> =
  buildDefaultFixedJobActions();

export function getDefaultLeasesDir(homeDir = resolveEffectiveHomeDir()): string {
  const env = process.env.GEMINI_MCP_LEASES_DIR?.trim();
  return env
    ? path.resolve(expandHomePath(env, homeDir))
    : path.join(homeDir, ".gemini-mcp", "leases");
}

/**
 * Resolves the jobs directory. The public default is the generic
 * `~/.gemini-mcp/gemini-jobs`; the shared `<orcaRoot>/.tmp/gemini-jobs` location
 * is opt-in only, via `GEMINI_MCP_JOBS_DIR` / `ORCA_GEMINI_JOBS_DIR` /
 * `ORCA_TMP_DIR` / `ORCA_OMP_TASKS_DIR` environment overrides, an explicit
 * `jobsDir` setting, or an explicitly passed `orcaHomeDir` argument.
 */
export function getDefaultJobsDir(
  homeDir = resolveEffectiveHomeDir(),
  orcaHomeDir?: string
): string {
  const env =
    process.env.GEMINI_MCP_JOBS_DIR?.trim() ||
    process.env.ORCA_GEMINI_JOBS_DIR?.trim();
  if (env) {
    return path.resolve(expandHomePath(env, homeDir));
  }
  const tmpOverride =
    process.env.ORCA_TMP_DIR?.trim() ||
    process.env.ORCA_OMP_TASKS_DIR?.trim();
  if (tmpOverride) {
    return path.join(path.resolve(expandHomePath(tmpOverride, homeDir)), "gemini-jobs");
  }
  if (orcaHomeDir) {
    return path.join(path.resolve(expandHomePath(orcaHomeDir, homeDir)), ".tmp", "gemini-jobs");
  }
  return path.join(homeDir, ".gemini-mcp", "gemini-jobs");
}

export function getDefaultFixedJobsDir(homeDir = resolveEffectiveHomeDir()): string {
  const env = process.env.GEMINI_MCP_FIXED_JOBS_DIR?.trim();
  return env
    ? path.resolve(expandHomePath(env, homeDir))
    : path.join(homeDir, ".gemini-mcp", "fixed-jobs");
}

export interface SecurityPolicyOverrides extends Partial<SecurityPolicy> {
  fixedActionsScriptPath?: string;
}

export function createSecurityPolicy(overrides: SecurityPolicyOverrides = {}): SecurityPolicy {
  const homeDir = overrides.homeDir ?? resolveEffectiveHomeDir();
  const orcaHomeDir = overrides.orcaHomeDir
    ? path.resolve(expandHomePath(overrides.orcaHomeDir, homeDir))
    : getDefaultOrcaHomeDir(homeDir);
  const allowedRootsPath =
    overrides.allowedRootsPath !== undefined
      ? overrides.allowedRootsPath?.trim()
        ? path.resolve(expandHomePath(overrides.allowedRootsPath, homeDir))
        : null
      : getDefaultAllowedRootsPath(homeDir);
  const fixedActionsScriptPath = overrides.fixedActionsScriptPath?.trim()
    ? path.resolve(expandHomePath(overrides.fixedActionsScriptPath, homeDir))
    : getDefaultFixedActionsScriptPath(homeDir);

  return {
    homeDir,
    orcaHomeDir,
    allowedRootsPath,
    lockReadOnlyRoots: overrides.lockReadOnlyRoots ?? false,
    lockWritableRoots: overrides.lockWritableRoots ?? false,
    readOnlyRoots: overrides.readOnlyRoots ?? [],
    writableRoots: overrides.writableRoots ?? [],
    protectedFileNames: (overrides.protectedFileNames ?? DEFAULT_PROTECTED_FILES).map((s) =>
      s.toLowerCase()
    ),
    protectedPathSegments: (overrides.protectedPathSegments ?? DEFAULT_PROTECTED_SEGMENTS).map((s) =>
      s.toLowerCase()
    ),
    secretFilePatterns: overrides.secretFilePatterns ?? DEFAULT_SECRET_PATTERNS,
    enableFixedJobs: overrides.enableFixedJobs ?? false,
    fixedJobActions:
      overrides.fixedJobActions ??
      buildDefaultFixedJobActions(fixedActionsScriptPath),
    leasesDir: overrides.leasesDir ?? getDefaultLeasesDir(homeDir),
    jobsDir:
      overrides.jobsDir ??
      getDefaultJobsDir(homeDir, overrides.orcaHomeDir ? orcaHomeDir : undefined),
    fixedJobsDir: overrides.fixedJobsDir ?? getDefaultFixedJobsDir(homeDir),
    orcaNotifyEnabled: overrides.orcaNotifyEnabled ?? true,
    orcaDefaultBot: overrides.orcaDefaultBot ?? "",
    orcaWebhookUrl: overrides.orcaWebhookUrl ?? "",
    orcaDryRun: overrides.orcaDryRun ?? false
  };
}

/**
 * Expands leading `~` and resolves the realpath of an existing file/dir, or for a
 * not-yet-existing path, walks up to the nearest existing ancestor, takes its realpath,
 * and re-attaches the remaining segments. Prevents symlink and '..' traversal escapes.
 */
export function resolveRealPathSafe(
  targetPath: string,
  homeDir = resolveEffectiveHomeDir()
): string {
  const expanded = expandHomePath(targetPath, homeDir);
  const abs = path.resolve(expanded);
  const missingSegments: string[] = [];
  let cursor = abs;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.join(realBase, ...missingSegments);
}

export function isInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isSecretFile(resolvedPath: string, policy: SecurityPolicy): boolean {
  const base = path.basename(resolvedPath);
  return policy.secretFilePatterns.some((re) => re.test(base));
}

export function isOrcaBotProtectedFile(resolvedPath: string, policy: SecurityPolicy): boolean {
  const normPath = resolvedPath.replace(/\\/g, "/");
  if (BOT_PROTECTED_REALPATH_RE.test(normPath)) {
    return true;
  }
  if (policy.orcaHomeDir) {
    const realOrcaBots = path.join(
      resolveRealPathSafe(policy.orcaHomeDir, policy.homeDir),
      "bots"
    );
    if (isInsideRoot(resolvedPath, realOrcaBots)) {
      const rel = path.relative(realOrcaBots, resolvedPath).replace(/\\/g, "/");
      if (BOT_REL_PROTECTED_RE.test(rel)) {
        return true;
      }
    }
  }
  return false;
}

export function isDecisionLogFile(resolvedPath: string): boolean {
  return DECISION_LOG_FILE_RE.test(resolvedPath);
}

export function isProtectedWriteTarget(resolvedPath: string, policy: SecurityPolicy): string | null {
  const baseLower = path.basename(resolvedPath).toLowerCase();
  if (policy.protectedFileNames.includes(baseLower)) {
    return `Protected file '${path.basename(resolvedPath)}' cannot be modified.`;
  }
  if (isOrcaBotProtectedFile(resolvedPath, policy)) {
    return `Protected Orca bot definition '${path.basename(resolvedPath)}' cannot be modified.`;
  }
  if (isDecisionLogFile(resolvedPath)) {
    return `Protected decision log '${path.basename(resolvedPath)}' cannot be modified directly.`;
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

function buildRootWorkspaces(
  roots: string[],
  labelPrefix: string,
  homeDir = resolveEffectiveHomeDir()
): Workspace[] {
  return roots
    .map((r) => expandHomePath(r, homeDir))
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

export function loadActiveLeases(
  leasesDir: string,
  nowMs = Date.now(),
  homeDir = resolveEffectiveHomeDir()
): JobLease[] {
  const expandedLeasesDir = leasesDir ? expandHomePath(leasesDir, homeDir) : "";
  if (!expandedLeasesDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(expandedLeasesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active: JobLease[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const filePath = path.join(expandedLeasesDir, ent.name);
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

      const preserveWhileActive = parsed.preserveWhileActive === true;
      const createdAt = typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
        ? parsed.createdAt
        : 0;
      const lastActivityAt =
        typeof parsed.lastActivityAt === "number" && Number.isFinite(parsed.lastActivityAt)
          ? parsed.lastActivityAt
          : createdAt;
      const ttlMs =
        typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
          ? parsed.ttlMs
          : DEFAULT_LEASE_SLIDING_TTL_MS;

      if (preserveWhileActive) {
        const anchorTs = lastActivityAt > 0 ? lastActivityAt : parsed.expiresAt;
        if (anchorTs > 0 && nowMs - anchorTs >= MAX_PRESERVED_ACTIVE_LEASE_IDLE_MS) {
          continue;
        }
      } else {
        const slidingExpiresAt =
          lastActivityAt > 0 ? Math.max(parsed.expiresAt, lastActivityAt + ttlMs) : parsed.expiresAt;
        if (nowMs >= slidingExpiresAt) {
          continue;
        }
      }

      const deniedReadPaths = Array.isArray(parsed.deniedReadPaths)
        ? parsed.deniedReadPaths
            .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            .map((p) => resolveRealPathSafe(p, homeDir))
        : [];

      const generation =
        typeof parsed.generation === "number" &&
        Number.isInteger(parsed.generation) &&
        parsed.generation >= 1
          ? parsed.generation
          : undefined;

      active.push({
        jobId: parsed.jobId,
        ...(generation !== undefined ? { generation } : {}),
        worktreePath: resolveRealPathSafe(parsed.worktreePath, homeDir),
        ...(typeof parsed.repoRoot === "string" || parsed.repoRoot === null
          ? { repoRoot: parsed.repoRoot }
          : {}),
        ...(typeof parsed.branchName === "string" || parsed.branchName === null
          ? { branchName: parsed.branchName }
          : {}),
        allowWrite: parsed.allowWrite === true,
        enableFixedJobs: parsed.enableFixedJobs === true,
        fixedActions: parsed.fixedActions,
        preserveWhileActive,
        deniedReadPaths,
        createdAt,
        ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
        ttlMs,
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
  nowMs = Date.now(),
  homeDir = resolveEffectiveHomeDir()
): JobLease | null {
  const realTarget = resolveRealPathSafe(targetPath, homeDir);
  const leases = loadActiveLeases(leasesDir, nowMs, homeDir);
  return findResolvedPathLease(realTarget, leases);
}

function findResolvedPathLease(realPath: string, leases: readonly JobLease[]): JobLease | null {
  return leases.find((lease) => isInsideRoot(realPath, lease.worktreePath)) ?? null;
}

/**
 * Sliding activity renewal for an active lease (`lastActivityAt` & `expiresAt`).
 */
export function touchLeaseActivity(
  leasesDir: string,
  targetPath: string,
  nowMs = Date.now(),
  homeDir = resolveEffectiveHomeDir()
): boolean {
  const matched = findMatchingActiveLease(leasesDir, targetPath, nowMs, homeDir);
  return touchMatchedLeaseActivity(leasesDir, matched, nowMs, homeDir);
}

/** Use a lease already found by the same synchronous authorization check. */
export function touchResolvedLeaseActivity(
  targetPath: string,
  policy: SecurityPolicy,
  activeLeases: readonly JobLease[],
  nowMs = Date.now()
): boolean {
  return touchMatchedLeaseActivity(
    policy.leasesDir, findResolvedPathLease(targetPath, activeLeases), nowMs, policy.homeDir
  );
}

function touchMatchedLeaseActivity(
  leasesDir: string, matched: JobLease | null, nowMs: number, homeDir: string
): boolean {
  if (!matched) return false;
  const expandedLeasesDir = leasesDir ? expandHomePath(leasesDir, homeDir) : "";
  if (!expandedLeasesDir) return false;
  const leasePath = path.join(expandedLeasesDir, `${matched.jobId}.json`);
  try {
    const raw = fs.readFileSync(leasePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.jobId !== matched.jobId ||
        parsed.generation !== matched.generation ||
        (parsed.revokedAt !== undefined && parsed.revokedAt !== null)) {
      return false;
    }
    const ttlMs =
      typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
        ? parsed.ttlMs
        : DEFAULT_LEASE_SLIDING_TTL_MS;
    const prevExpires =
      typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
        ? parsed.expiresAt
        : 0;
    // Coalesce rapid touches, but never skip one near the active expiry.
    const previousActivity = typeof parsed.lastActivityAt === "number" ? parsed.lastActivityAt : 0;
    const minInterval = Math.min(1_000, ttlMs / 16);
    if (previousActivity > 0 && nowMs >= previousActivity &&
        nowMs - previousActivity < minInterval && prevExpires - nowMs > minInterval * 2) {
      return true;
    }
    parsed.lastActivityAt = nowMs;
    parsed.expiresAt = Math.max(prevExpires, nowMs + ttlMs);
    const tmp = `${leasePath}.tmp.${process.pid}.${nowMs}`;
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, leasePath);
    return true;
  } catch {
    return false;
  }
}

export function findDeniedReadLease(
  targetPath: string,
  policy: SecurityPolicy,
  nowMs = Date.now()
): { jobId: string; deniedPath: string } | null {
  const realTarget = resolveRealPathSafe(targetPath, policy.homeDir);
  const activeLeases = loadActiveLeases(policy.leasesDir, nowMs, policy.homeDir);
  return findDeniedResolvedReadPath(realTarget, activeLeases);
}

export function findDeniedResolvedReadPath(
  realTarget: string, activeLeases: readonly JobLease[]
): { jobId: string; deniedPath: string } | null {
  for (const lease of activeLeases) {
    if (!lease.deniedReadPaths || lease.deniedReadPaths.length === 0) continue;
    for (const denied of lease.deniedReadPaths) {
      if (isInsideRoot(realTarget, denied)) {
        return { jobId: lease.jobId, deniedPath: denied };
      }
    }
  }
  return null;
}

export function revokeLease(
  leasesDir: string,
  jobId: string,
  nowMs = Date.now(),
  homeDir = resolveEffectiveHomeDir()
): boolean {
  const expandedLeasesDir = leasesDir ? expandHomePath(leasesDir, homeDir) : "";
  if (!expandedLeasesDir || !isValidJobId(jobId)) {
    return false;
  }
  const leasePath = path.join(expandedLeasesDir, `${jobId}.json`);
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
  policy: SecurityPolicy,
  activeLeases = loadActiveLeases(policy.leasesDir, Date.now(), policy.homeDir)
): ResolvedWorkspacePath {
  const { readOnlyRoots, writableRoots } = resolveEffectiveRoots(policy);
  const roWorkspaces =
    readOnlyRoots.length > 0
      ? buildRootWorkspaces(readOnlyRoots, "ro", policy.homeDir)
      : workspaces
          .filter((w) => w.enabled)
          .map((w) => ({ ...w, path: expandHomePath(w.path, policy.homeDir) }));
  const leaseRoots = activeLeases.map((l) => l.worktreePath);
  const rwWorkspaces = buildRootWorkspaces(
    [...writableRoots, ...leaseRoots],
    "rw",
    policy.homeDir
  );
  const combined = [...rwWorkspaces, ...roWorkspaces];
  if (combined.length === 0) {
    throw new Error("No readable or writable roots are configured.");
  }

  const resolved = resolveSafePath(inputPath, workspaceArg, combined, policy.homeDir);
  if (isSecretFile(resolved.resolvedPath, policy)) {
    throw new Error(
      `Access denied: '${path.basename(resolved.resolvedPath)}' is blocked by secret-file guard.`
    );
  }
  const deniedHit = findDeniedResolvedReadPath(resolved.resolvedPath, activeLeases);
  if (deniedHit) {
    throw new Error(
      `Access denied: '${resolved.resolvedPath}' is blocked by active lease deniedReadPaths (${deniedHit.jobId}).`
    );
  }
  return resolved;
}

export function resolveSafeWritePath(
  inputPath: unknown,
  workspaceArg: unknown,
  _workspaces: Workspace[],
  policy: SecurityPolicy,
  activeLeases = loadActiveLeases(policy.leasesDir, Date.now(), policy.homeDir)
): ResolvedWorkspacePath {
  const { writableRoots } = resolveEffectiveRoots(policy);
  const leaseRoots = activeLeases
    .filter((l) => l.allowWrite)
    .map((l) => l.worktreePath);
  const rwWorkspaces = buildRootWorkspaces(
    [...writableRoots, ...leaseRoots],
    "rw",
    policy.homeDir
  );
  if (rwWorkspaces.length === 0) {
    throw new Error(
      "Write denied: writable_roots is empty (fail-closed). Configure writable_roots locally to allow writes."
    );
  }

  const resolved = resolveSafePath(inputPath, workspaceArg, rwWorkspaces, policy.homeDir);
  const protectedReason = isProtectedWriteTarget(resolved.resolvedPath, policy);
  if (protectedReason) {
    throw new Error(`Write denied: ${protectedReason}`);
  }
  if (
    path.basename(resolved.resolvedPath) === "HEAD" &&
    resolved.relativePath === "HEAD"
  ) {
    throw new Error("Write denied: creating top-level HEAD (bare-repo injection) is blocked.");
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
      ? ["diff", "--no-ext-diff", "--staged"]
      : ["diff", "--no-ext-diff"];
  }
  const n =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(1, Math.min(50, Math.floor(limit)))
      : 10;
  return ["log", "--no-ext-diff", "-n", String(n), "--oneline"];
}

export function resolveSafePath(
  inputPath: unknown,
  workspaceArg: unknown,
  workspaces: Workspace[],
  homeDir = resolveEffectiveHomeDir()
): ResolvedWorkspacePath {
  const enabled = workspaces.filter((w) => w.enabled);
  if (enabled.length === 0) {
    throw new Error("No enabled workspaces are registered. Add and enable a workspace in the WebUI.");
  }

  let matchedWs: Workspace | undefined;
  if (typeof workspaceArg === "string" && workspaceArg.trim().length > 0) {
    const needle = workspaceArg.trim();
    const expandedNeedle = expandHomePath(needle, homeDir);
    matchedWs = enabled.find(
      (w) =>
        w.id === needle ||
        w.name === needle ||
        w.path === needle ||
        expandHomePath(w.path, homeDir) === expandedNeedle
    );
    if (!matchedWs) {
      throw new Error(`Enabled workspace '${needle}' not found.`);
    }
  }

  const rawInput = typeof inputPath === "string" ? inputPath.trim() : "";
  const rawPath = rawInput ? expandHomePath(rawInput, homeDir) : "";
  if (!rawPath) {
    if (matchedWs) {
      const realRoot = resolveRealPathSafe(matchedWs.path, homeDir);
      return { resolvedPath: realRoot, workspace: matchedWs, relativePath: "." };
    }
    if (enabled.length === 1) {
      const only = enabled[0]!;
      return {
        resolvedPath: resolveRealPathSafe(only.path, homeDir),
        workspace: only,
        relativePath: "."
      };
    }
    throw new Error("Missing 'path' argument.");
  }

  let candidateAbs: string;
  if (path.isAbsolute(rawPath)) {
    candidateAbs = rawPath;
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
    candidateAbs = path.join(expandHomePath(baseWs.path, homeDir), rawPath);
  }

  const realCandidate = resolveRealPathSafe(candidateAbs, homeDir);

  const candidates = matchedWs ? [matchedWs] : enabled;
  for (const ws of candidates) {
    const realRoot = resolveRealPathSafe(ws.path, homeDir);
    if (isInsideRoot(realCandidate, realRoot)) {
      const rel = path.relative(realRoot, realCandidate) || ".";
      return { resolvedPath: realCandidate, workspace: ws, relativePath: rel };
    }
  }

  throw new Error(
    `Access denied: '${rawInput || rawPath}' resolves outside allowed root boundaries.`
  );
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  expandHomePath,
  getDefaultAllowedRootsPath,
  getDefaultFixedActionsScriptPath,
  getDefaultJobsDir,
  getDefaultOrcaHomeDir,
  isTestRuntime,
  loadAllowedRootsFile,
  resolveEffectiveHomeDir,
  type AllowedRootsConfig
} from "./security.js";

export {
  expandHomePath,
  getDefaultAllowedRootsPath,
  getDefaultFixedActionsScriptPath,
  getDefaultJobsDir,
  getDefaultOrcaHomeDir,
  isTestRuntime,
  loadAllowedRootsFile,
  resolveEffectiveHomeDir,
  type AllowedRootsConfig
};

export interface ClientConfig {
  serverUrl: string;
  clientToken: string;
  deviceId: string;
  deviceName: string;
  mcpUrl?: string;
  gatewayToken?: string;
  gatewayHeaderName?: string;
  enableSkills?: boolean;
  autoDiscoverSkills?: boolean;
  skillsDirs?: string[];
  readOnlyRoots?: string[];
  writableRoots?: string[];
  allowedRootsPath?: string;
  enableFixedJobs?: boolean;
  fixedActionsScriptPath?: string;
  jobsDir?: string;
  orcaDefaultBot?: string;
  orcaWebhookUrl?: string;
  updatedAt?: string;
}

export function getDefaultConfigPath(homeDir = resolveEffectiveHomeDir()): string {
  return path.join(homeDir, ".gemini-mcp", "config.json");
}

export function loadConfigFile(
  configPath: string,
  homeDir = resolveEffectiveHomeDir()
): Partial<ClientConfig> {
  const expanded = expandHomePath(configPath, homeDir);
  if (!expanded || !fs.existsSync(expanded)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(expanded, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Partial<ClientConfig>;
    }
    return {};
  } catch (err) {
    console.warn(
      `[gemini-mcp-client] Warning: failed to parse config file at ${expanded}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return {};
  }
}

export function saveConfigFile(
  configPath: string,
  config: ClientConfig,
  homeDir = resolveEffectiveHomeDir()
): void {
  const expanded = expandHomePath(configPath, homeDir);
  const dir = path.dirname(expanded);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(expanded, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(expanded, 0o600);
  } catch {
    // ignore on platforms that do not support chmod
  }
}

export function generateDeviceId(): string {
  return `dev_${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * Sanitizes and validates a client token before saving to config or passing to HTTP headers.
 * Never includes the raw token value in error messages.
 */
export function validateClientToken(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error(
      'Missing clientToken. Copy the "gcli_..." token from the WebUI (Overview/Settings -> Reveal) and pass --token "<TOKEN>".'
    );
  }
  if (/^<.*>$/.test(trimmed)) {
    throw new Error(
      'clientToken appears to be a placeholder (<...>). Replace it with the real "gcli_..." token from the WebUI via --token "<TOKEN>".'
    );
  }
  if (!/^[\x21-\x7E]+$/.test(trimmed)) {
    throw new Error(
      `Invalid clientToken (len=${trimmed.length}): contains non-ASCII, whitespace, or control characters not allowed in HTTP headers. Re-run with a valid "gcli_..." token via --token "<TOKEN>".`
    );
  }
  return trimmed;
}

export function validateWebhookUrl(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return "";
  }
  if (!/^[\x21-\x7E]+$/.test(trimmed)) {
    throw new Error("Invalid orcaWebhookUrl: contains non-ASCII or whitespace characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid orcaWebhookUrl: must be a valid https:// URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Invalid orcaWebhookUrl: protocol must be https: or http:.");
  }
  return trimmed;
}

/**
 * Merges new configuration fields into an existing config without dropping
 * unspecified persisted fields (such as orcaWebhookUrl, readOnlyRoots, writableRoots).
 */
export function mergeClientConfig(
  existing: Partial<ClientConfig>,
  updates: Partial<ClientConfig>
): ClientConfig {
  const merged: Partial<ClientConfig> = { ...existing };
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined) {
      (merged as Record<string, unknown>)[k] = v;
    }
  }
  if (merged.clientToken !== undefined) {
    merged.clientToken = validateClientToken(merged.clientToken);
  }
  if (merged.orcaWebhookUrl !== undefined) {
    const cleanUrl = validateWebhookUrl(merged.orcaWebhookUrl);
    if (cleanUrl) {
      merged.orcaWebhookUrl = cleanUrl;
    } else {
      delete merged.orcaWebhookUrl;
    }
  }
  merged.updatedAt = new Date().toISOString();
  return merged as ClientConfig;
}

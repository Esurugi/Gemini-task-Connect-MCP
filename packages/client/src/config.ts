/*
 * Modified by Esurugi on 2026-12-07 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Added webhookUrl, protectedFiles, and scoped root fields to ClientConfig,
 * added validateClientToken, validateWebhookUrl, and mergeClientConfig.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  protectedFiles?: string[];
  enableFixedJobs?: boolean;
  webhookUrl?: string;
  orcaDefaultBot?: string;
  orcaWebhookUrl?: string;
  updatedAt?: string;
}

export function getDefaultConfigPath(): string {
  return path.join(os.homedir(), ".gemini-mcp", "config.json");
}

export function loadConfigFile(configPath: string): Partial<ClientConfig> {
  if (!fs.existsSync(configPath)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as Partial<ClientConfig>;
    }
    return {};
  } catch (err) {
    console.warn(
      `[gemini-mcp-client] Warning: failed to parse config file at ${configPath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return {};
  }
}

export function saveConfigFile(configPath: string, config: ClientConfig): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(configPath, 0o600);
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
    throw new Error("Invalid webhookUrl: contains non-ASCII or whitespace characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid webhookUrl: must be a valid https:// URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Invalid webhookUrl: protocol must be https: or http:.");
  }
  return trimmed;
}

/**
 * Merges new configuration fields into an existing config without dropping
 * unspecified persisted fields (such as webhookUrl, readOnlyRoots, writableRoots, protectedFiles).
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
  if (merged.webhookUrl !== undefined) {
    const cleanUrl = validateWebhookUrl(merged.webhookUrl);
    if (cleanUrl) {
      merged.webhookUrl = cleanUrl;
    } else {
      delete merged.webhookUrl;
    }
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

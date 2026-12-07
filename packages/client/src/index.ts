#!/usr/bin/env node
/*
 * Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Added --ro-roots, --rw-roots, --protected-files, --webhook-url (with --orca-webhook-url
 * backward-compatible alias), --enable-fixed-jobs, --trust-remote-workspaces, --save-only, PID lock,
 * partial config merge, node:util parseArgs (--key=value & boolean flags), and tilde path expansion.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs as nodeParseArgs } from "node:util";
import {
  generateDeviceId,
  getDefaultConfigPath,
  loadConfigFile,
  mergeClientConfig,
  saveConfigFile,
  validateClientToken,
  validateWebhookUrl
} from "./config.js";
import {
  createSecurityPolicy,
  expandHomePath,
  resolveProtectedFileNames
} from "./security.js";
import { RelayWsClient } from "./ws-client.js";

export function parseCliArgs(argv: string[]): {
  command: string | null;
  flags: Record<string, string | boolean>;
} {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      config: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      "device-id": { type: "string" },
      name: { type: "string" },
      "ro-roots": { type: "string" },
      "rw-roots": { type: "string" },
      "protected-files": { type: "string" },
      "webhook-url": { type: "string" },
      "orca-webhook-url": { type: "string" },
      "orca-bot": { type: "string" },
      "enable-fixed-jobs": { type: "boolean" },
      "trust-remote-workspaces": { type: "boolean" },
      skills: { type: "boolean" },
      "skills-dir": { type: "string" },
      save: { type: "boolean" },
      "save-only": { type: "boolean" }
    }
  });
  const flags: Record<string, string | boolean> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === "string" || typeof v === "boolean") {
      flags[k] = v;
    }
  }
  return {
    command: positionals[0] ?? null,
    flags
  };
}

function printHelp(): void {
  console.log(`gemini-mcp - Scoped local machine relay agent for Gemini Remote MCP

Usage:
  gemini-mcp [init] [options]

Commands:
  (default)   Connect to the Gateway server (prompts interactively on first run if unconfigured)
  init        Write/update the local config file and exit without connecting

Options:
  --config <path>            Path to config JSON (default: ~/.gemini-mcp/config.json)
  --url <url>                Server URL (or env GEMINI_MCP_URL)
  --token <token>            Client registration token (or env GEMINI_MCP_CLIENT_TOKEN)
  --device-id <id>           Explicit unique device ID (auto-generated & saved if omitted)
  --name <label>             Display name for this device (defaults to hostname)
  --ro-roots <dirs>          Comma-separated read-only root directories (or env GEMINI_MCP_READ_ONLY_ROOTS)
  --rw-roots <dirs>          Comma-separated writable root directories (or env GEMINI_MCP_WRITABLE_ROOTS)
  --protected-files <names>  Comma-separated extra protected filenames added to defaults (or env GEMINI_MCP_PROTECTED_FILES)
  --webhook-url <url>        Completion/ask webhook URL (or env GEMINI_MCP_WEBHOOK_URL; alias: --orca-webhook-url)
  --enable-fixed-jobs        Enable preset fixed-job runner (or env GEMINI_MCP_ENABLE_FIXED_JOBS=1)
  --trust-remote-workspaces  Allow remote WebUI workspaces when --ro-roots is empty (disabled by default, fail-closed)
  --skills                   Enable read-only local Agent Skills discovery (~/.agents/skills, etc.)
  --skills-dir <dirs>        Comma-separated custom Agent Skills root directories (implies --skills)
  --save                     Persist CLI overrides into config file
  --save-only                Save configuration and exit without connecting
  --help                     Show this help message
`);
}

function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}

async function promptLine(
  rl: readline.Interface,
  label: string,
  required: boolean,
  defaultVal = ""
): Promise<string> {
  while (true) {
    process.stdout.write(`\n${label}\n`);
    try {
      const answer = (await rl.question("> ")).replace(/\r/g, "").trim();
      if (!answer && defaultVal) {
        return defaultVal;
      }
      if (answer || !required) {
        return answer;
      }
      console.log("  Value cannot be empty. Please try again (Ctrl+C to cancel).");
    } catch {
      console.error("\nSetup cancelled.");
      process.exit(1);
    }
  }
}

async function promptMissingConfig(
  currentUrl: string,
  currentToken: string,
  currentName: string
): Promise<{ url: string; token: string; name: string }> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  try {
    console.log("\nFirst-time setup for Gemini MCP Client");
    const url =
      currentUrl ||
      (await promptLine(rl, "[1/3] Server URL (e.g. https://your-gateway.example.com)", true));
    const token =
      currentToken ||
      (await promptLine(rl, "[2/3] Client Token (from WebUI Settings)", true));
    const name = await promptLine(
      rl,
      `[3/3] Device Name [default: ${currentName}]`,
      false,
      currentName
    );
    console.log("");
    return {
      url,
      token,
      name: name || currentName
    };
  } finally {
    rl.close();
  }
}

function acquirePidLock(lockPath: string): () => void {
  if (fs.existsSync(lockPath)) {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    const existingPid = Number.parseInt(raw, 10);
    if (Number.isFinite(existingPid) && existingPid > 0 && existingPid !== process.pid) {
      let alive = false;
      try {
        process.kill(existingPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (alive) {
        throw new Error(
          `Another gemini-mcp instance is already running (PID=${existingPid}, lock=${lockPath}). Stop it before starting a new daemon.`
        );
      }
    }
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, `${process.pid}\n`, "utf8");
  const release = () => {
    try {
      if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, "utf8").trim() === String(process.pid)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore
    }
  };
  process.on("exit", release);
  return release;
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  const rawConfigPath =
    (typeof flags.config === "string" ? flags.config : undefined) ??
    process.env.GEMINI_MCP_CONFIG ??
    getDefaultConfigPath();
  const configPath = path.resolve(expandHomePath(rawConfigPath));

  const fileExists = fs.existsSync(configPath);
  const fileConfig = loadConfigFile(configPath);

  let url =
    (typeof flags.url === "string" ? flags.url : undefined) ??
    process.env.GEMINI_MCP_URL ??
    fileConfig.serverUrl ??
    "";
  let token =
    (typeof flags.token === "string" ? flags.token : undefined) ??
    process.env.GEMINI_MCP_CLIENT_TOKEN ??
    fileConfig.clientToken ??
    "";
  const deviceId =
    (typeof flags["device-id"] === "string" ? flags["device-id"] : undefined) ??
    process.env.GEMINI_MCP_DEVICE_ID ??
    fileConfig.deviceId ??
    generateDeviceId();
  let name =
    (typeof flags.name === "string" ? flags.name : undefined) ??
    process.env.GEMINI_MCP_CLIENT_NAME ??
    fileConfig.deviceName ??
    os.hostname();

  let prompted = false;
  if ((!url || !token) && process.stdin.isTTY && process.stdout.isTTY) {
    const answers = await promptMissingConfig(url, token, name);
    url = answers.url;
    token = answers.token;
    name = answers.name;
    prompted = true;
  }

  url = normalizeServerUrl(url);

  const saveOnly = flags["save-only"] === true;
  const shouldSave = command === "init" || flags.save === true || saveOnly || !fileExists || prompted;

  const rawSkillsDir = typeof flags["skills-dir"] === "string" ? flags["skills-dir"].trim() : "";
  const skillsDirs = rawSkillsDir
    ? rawSkillsDir
        .split(",")
        .map((s) => expandHomePath(s))
        .filter(Boolean)
    : fileConfig.skillsDirs?.map(expandHomePath);

  const hasSkillsHint =
    flags.skills === true ||
    Boolean(rawSkillsDir) ||
    fileConfig.enableSkills !== undefined ||
    fileConfig.autoDiscoverSkills !== undefined;

  const skillsConfigHint = hasSkillsHint
    ? {
        enabled: flags.skills === true || Boolean(rawSkillsDir) || fileConfig.enableSkills === true,
        autoDiscover: fileConfig.autoDiscoverSkills ?? true,
        ...(skillsDirs && skillsDirs.length > 0 ? { customPaths: skillsDirs } : {})
      }
    : undefined;

  if (!url || !token) {
    console.error(
      `Error: Missing serverUrl or clientToken.\nPass --url and --token, or configure them in ${configPath}.\n`
    );
    printHelp();
    process.exit(1);
  }

  const rawRo =
    typeof flags["ro-roots"] === "string"
      ? flags["ro-roots"]
      : (process.env.GEMINI_MCP_READ_ONLY_ROOTS ?? "");
  const rawRw =
    typeof flags["rw-roots"] === "string"
      ? flags["rw-roots"]
      : (process.env.GEMINI_MCP_WRITABLE_ROOTS ?? "");
  const rawProtected =
    typeof flags["protected-files"] === "string"
      ? flags["protected-files"]
      : (process.env.GEMINI_MCP_PROTECTED_FILES ?? "");
  const splitPaths = (s: string) =>
    s
      .split(",")
      .map((x) => expandHomePath(x))
      .filter(Boolean);
  const splitList = (s: string) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const readOnlyRoots = rawRo
    ? splitPaths(rawRo)
    : (fileConfig.readOnlyRoots ?? []).map(expandHomePath);
  const writableRoots = rawRw
    ? splitPaths(rawRw)
    : (fileConfig.writableRoots ?? []).map(expandHomePath);
  const customProtectedFiles = rawProtected
    ? splitList(rawProtected)
    : (fileConfig.protectedFiles ?? []);
  const protectedFileNames = resolveProtectedFileNames(customProtectedFiles);
  const enableFixedJobs =
    flags["enable-fixed-jobs"] === true ||
    process.env.GEMINI_MCP_ENABLE_FIXED_JOBS === "1" ||
    fileConfig.enableFixedJobs === true;
  const trustRemoteWorkspaces =
    flags["trust-remote-workspaces"] === true ||
    process.env.GEMINI_MCP_TRUST_REMOTE_WORKSPACES === "1";
  const orcaDefaultBot =
    (typeof flags["orca-bot"] === "string" ? flags["orca-bot"].trim() : "") ||
    process.env.GEMINI_MCP_ORCA_BOT?.trim() ||
    fileConfig.orcaDefaultBot ||
    "";

  const hasWebhookFlag =
    typeof flags["webhook-url"] === "string" ||
    process.env.GEMINI_MCP_WEBHOOK_URL !== undefined ||
    typeof flags["orca-webhook-url"] === "string" ||
    process.env.GEMINI_MCP_ORCA_WEBHOOK_URL !== undefined;

  const rawWebhookUrl = hasWebhookFlag
    ? (typeof flags["webhook-url"] === "string"
        ? flags["webhook-url"].trim()
        : typeof flags["orca-webhook-url"] === "string"
          ? flags["orca-webhook-url"].trim()
          : (process.env.GEMINI_MCP_WEBHOOK_URL ?? process.env.GEMINI_MCP_ORCA_WEBHOOK_URL ?? "").trim())
    : (fileConfig.webhookUrl || fileConfig.orcaWebhookUrl || "");

  const validatedToken = validateClientToken(token);
  const webhookUrl = validateWebhookUrl(rawWebhookUrl);

  const securityPolicy = createSecurityPolicy({
    readOnlyRoots,
    writableRoots,
    protectedFileNames,
    enableFixedJobs,
    trustRemoteWorkspaces,
    configDir: path.dirname(configPath),
    orcaDefaultBot,
    orcaWebhookUrl: webhookUrl
  });

  const hasRoFlag =
    typeof flags["ro-roots"] === "string" || Boolean(process.env.GEMINI_MCP_READ_ONLY_ROOTS);
  const hasRwFlag =
    typeof flags["rw-roots"] === "string" || Boolean(process.env.GEMINI_MCP_WRITABLE_ROOTS);
  const hasProtectedFlag =
    typeof flags["protected-files"] === "string" ||
    process.env.GEMINI_MCP_PROTECTED_FILES !== undefined;
  const hasFixedFlag =
    flags["enable-fixed-jobs"] === true || process.env.GEMINI_MCP_ENABLE_FIXED_JOBS !== undefined;
  const hasBotFlag =
    typeof flags["orca-bot"] === "string" || Boolean(process.env.GEMINI_MCP_ORCA_BOT);

  if (shouldSave) {
    const nextConfig = mergeClientConfig(fileConfig, {
      serverUrl: url,
      clientToken: validatedToken,
      deviceId,
      deviceName: name,
      ...(hasRoFlag ? { readOnlyRoots } : {}),
      ...(hasRwFlag ? { writableRoots } : {}),
      ...(hasProtectedFlag ? { protectedFiles: customProtectedFiles } : {}),
      ...(hasFixedFlag ? { enableFixedJobs } : {}),
      ...(hasBotFlag ? { orcaDefaultBot } : {}),
      ...(hasWebhookFlag ? { webhookUrl, orcaWebhookUrl: "" } : {}),
      ...(skillsConfigHint
        ? {
            enableSkills: skillsConfigHint.enabled,
            autoDiscoverSkills: skillsConfigHint.autoDiscover,
            skillsDirs: skillsConfigHint.customPaths ?? fileConfig.skillsDirs
          }
        : {})
    });
    saveConfigFile(configPath, nextConfig);
    console.log(`[gemini-mcp-client] Saved configuration to ${configPath}`);
  }

  if (command === "init" || saveOnly) {
    console.log(`[gemini-mcp-client] Saved config (deviceId=${deviceId}). Exiting without connecting.`);
    process.exit(0);
  }

  const pidLockPath = path.join(path.dirname(configPath), "gemini-mcp.pid");
  const releasePidLock = acquirePidLock(pidLockPath);

  const client = new RelayWsClient({
    url,
    token: validatedToken,
    deviceId,
    name,
    configPath,
    saveConnectionFields: shouldSave,
    securityPolicy,
    ...(skillsConfigHint ? { skillsConfig: skillsConfigHint } : {})
  });
  client.start();

  const shutdown = (): void => {
    console.log("\n[gemini-mcp-client] Shutting down...");
    client.stop();
    releasePidLock();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isCjsMain =
  typeof require !== "undefined" && typeof module !== "undefined" && require.main === module;
const isEntrypoint =
  isCjsMain ||
  (typeof process.argv[1] === "string" &&
    /(?:^|[\\/])(index\.(?:js|ts)|gemini-mcp(?:\.cjs)?)$/i.test(process.argv[1]));

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[gemini-mcp-client] Fatal error:", err);
    process.exit(1);
  });
}

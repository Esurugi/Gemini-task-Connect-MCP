#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  expandHomePath,
  generateDeviceId,
  getDefaultAllowedRootsPath,
  getDefaultConfigPath,
  getDefaultFixedActionsScriptPath,
  getDefaultJobsDir,
  loadConfigFile,
  mergeClientConfig,
  resolveEffectiveHomeDir,
  saveConfigFile,
  validateClientToken,
  validateWebhookUrl
} from "./config.js";
import { createSecurityPolicy } from "./security.js";
import { RelayWsClient } from "./ws-client.js";

function parseArgs(argv: string[]): {
  command: string | null;
  flags: Record<string, string | boolean>;
} {
  let command: string | null = null;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else if (!command) {
      command = arg;
    }
  }
  return { command, flags };
}

function printHelp(): void {
  console.log(`gemini-mcp - Local machine relay agent for Gemini Remote MCP

Usage:
  gemini-mcp [init] [options]

Commands:
  (default)   Connect to the Gateway server (prompts interactively on first run if unconfigured)
  init        Write/update the local config file and exit without connecting

Options:
  --config <path>     Path to config JSON (default: ~/.gemini-mcp/config.json)
  --url <url>         Server URL (or env GEMINI_MCP_URL)
  --token <token>     Client registration token (or env GEMINI_MCP_CLIENT_TOKEN)
  --device-id <id>    Explicit unique device ID (auto-generated & saved if omitted)
  --name <label>      Display name for this device (defaults to hostname)
  --skills            Enable read-only local Agent Skills discovery (~/.agents/skills, etc.)
  --skills-dir <dirs> Comma-separated custom Agent Skills root directories (implies --skills)
  --save              Persist CLI --url / --token / --name / --skills overrides into config file
  --help              Show this help message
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
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  const effectiveHome = resolveEffectiveHomeDir();

  const rawConfigPath =
    (typeof flags.config === "string" ? flags.config : undefined) ??
    process.env.GEMINI_MCP_CONFIG ??
    getDefaultConfigPath(effectiveHome);
  const configPath = path.resolve(expandHomePath(rawConfigPath, effectiveHome));

  const fileExists = fs.existsSync(configPath);
  const fileConfig = loadConfigFile(configPath, effectiveHome);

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
        .map((s) => expandHomePath(s, effectiveHome))
        .filter(Boolean)
    : fileConfig.skillsDirs?.map((s) => expandHomePath(s, effectiveHome)).filter(Boolean);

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

  const hasRoFlag =
    typeof flags["ro-roots"] === "string" || Boolean(process.env.GEMINI_MCP_READ_ONLY_ROOTS?.trim());
  const hasRwFlag =
    typeof flags["rw-roots"] === "string" || Boolean(process.env.GEMINI_MCP_WRITABLE_ROOTS?.trim());

  const rawRo =
    typeof flags["ro-roots"] === "string"
      ? flags["ro-roots"]
      : process.env.GEMINI_MCP_READ_ONLY_ROOTS ?? "";
  const rawRw =
    typeof flags["rw-roots"] === "string"
      ? flags["rw-roots"]
      : process.env.GEMINI_MCP_WRITABLE_ROOTS ?? "";
  const splitRoots = (s: string) =>
    s
      .split(",")
      .map((x) => expandHomePath(x, effectiveHome))
      .filter(Boolean);
  const readOnlyRoots = rawRo
    ? splitRoots(rawRo)
    : (fileConfig.readOnlyRoots ?? []).map((x) => expandHomePath(x, effectiveHome)).filter(Boolean);
  const writableRoots = rawRw
    ? splitRoots(rawRw)
    : (fileConfig.writableRoots ?? []).map((x) => expandHomePath(x, effectiveHome)).filter(Boolean);
  const enableFixedJobs =
    flags["enable-fixed-jobs"] === true ||
    process.env.GEMINI_MCP_ENABLE_FIXED_JOBS === "1" ||
    fileConfig.enableFixedJobs === true;
  const orcaDefaultBot =
    (typeof flags["orca-bot"] === "string" ? flags["orca-bot"].trim() : "") ||
    process.env.GEMINI_MCP_ORCA_BOT?.trim() ||
    fileConfig.orcaDefaultBot?.trim() ||
    "";
  const rawWebhookUrl =
    (typeof flags["orca-webhook-url"] === "string" ? flags["orca-webhook-url"].trim() : "") ||
    process.env.GEMINI_MCP_ORCA_WEBHOOK_URL?.trim() ||
    fileConfig.orcaWebhookUrl ||
    "";
  const rawJobsDir =
    (typeof flags["jobs-dir"] === "string" ? flags["jobs-dir"].trim() : "") ||
    process.env.GEMINI_MCP_JOBS_DIR?.trim() ||
    process.env.ORCA_GEMINI_JOBS_DIR?.trim() ||
    fileConfig.jobsDir?.trim() ||
    "";
  const jobsDir = rawJobsDir
    ? path.resolve(expandHomePath(rawJobsDir, effectiveHome))
    : getDefaultJobsDir(effectiveHome);
  const rawAllowedRootsPath =
    (typeof flags["allowed-roots"] === "string" ? flags["allowed-roots"].trim() : "") ||
    process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH?.trim() ||
    process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH?.trim() ||
    fileConfig.allowedRootsPath?.trim() ||
    "";
  const allowedRootsPath = rawAllowedRootsPath
    ? path.resolve(expandHomePath(rawAllowedRootsPath, effectiveHome))
    : getDefaultAllowedRootsPath(effectiveHome);
  const rawFixedActionsScript =
    (typeof flags["fixed-actions-script"] === "string"
      ? flags["fixed-actions-script"].trim()
      : "") ||
    process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT?.trim() ||
    process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT?.trim() ||
    process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT?.trim() ||
    fileConfig.fixedActionsScriptPath?.trim() ||
    "";
  const fixedActionsScriptPath = rawFixedActionsScript
    ? path.resolve(expandHomePath(rawFixedActionsScript, effectiveHome))
    : getDefaultFixedActionsScriptPath(effectiveHome);

  const validatedToken = validateClientToken(token);
  const orcaWebhookUrl = validateWebhookUrl(rawWebhookUrl);

  const securityPolicy = createSecurityPolicy({
    homeDir: effectiveHome,
    readOnlyRoots,
    writableRoots,
    allowedRootsPath,
    lockReadOnlyRoots: hasRoFlag,
    lockWritableRoots: hasRwFlag,
    enableFixedJobs,
    fixedActionsScriptPath,
    jobsDir,
    orcaDefaultBot,
    orcaWebhookUrl
  });

  const hasFixedFlag =
    flags["enable-fixed-jobs"] === true || process.env.GEMINI_MCP_ENABLE_FIXED_JOBS !== undefined;
  const hasBotFlag =
    typeof flags["orca-bot"] === "string" || Boolean(process.env.GEMINI_MCP_ORCA_BOT?.trim());
  const hasWebhookFlag =
    typeof flags["orca-webhook-url"] === "string" ||
    Boolean(process.env.GEMINI_MCP_ORCA_WEBHOOK_URL?.trim());
  const hasJobsDirFlag =
    typeof flags["jobs-dir"] === "string" ||
    Boolean(process.env.GEMINI_MCP_JOBS_DIR?.trim() || process.env.ORCA_GEMINI_JOBS_DIR?.trim());
  const hasAllowedRootsFlag =
    typeof flags["allowed-roots"] === "string" ||
    Boolean(
      process.env.GEMINI_MCP_ALLOWED_ROOTS_PATH?.trim() ||
        process.env.ORCA_GEMINI_ALLOWED_ROOTS_PATH?.trim()
    );
  const hasFixedScriptFlag =
    typeof flags["fixed-actions-script"] === "string" ||
    Boolean(
      process.env.GEMINI_MCP_FIXED_ACTIONS_SCRIPT?.trim() ||
        process.env.GEMINI_MCP_ORCA_FIXED_ACTIONS_SCRIPT?.trim() ||
        process.env.ORCA_GEMINI_FIXED_ACTIONS_SCRIPT?.trim()
    );

  if (shouldSave) {
    const nextConfig = mergeClientConfig(fileConfig, {
      serverUrl: url,
      clientToken: validatedToken,
      deviceId,
      deviceName: name,
      ...(hasRoFlag ? { readOnlyRoots } : {}),
      ...(hasRwFlag ? { writableRoots } : {}),
      ...(hasFixedFlag ? { enableFixedJobs } : {}),
      ...(hasBotFlag ? { orcaDefaultBot } : {}),
      ...(hasWebhookFlag && orcaWebhookUrl ? { orcaWebhookUrl } : {}),
      ...(hasJobsDirFlag && rawJobsDir ? { jobsDir } : {}),
      ...(hasAllowedRootsFlag && allowedRootsPath ? { allowedRootsPath } : {}),
      ...(hasFixedScriptFlag && rawFixedActionsScript ? { fixedActionsScriptPath } : {}),
      ...(skillsConfigHint
        ? {
            enableSkills: skillsConfigHint.enabled,
            autoDiscoverSkills: skillsConfigHint.autoDiscover,
            skillsDirs: skillsConfigHint.customPaths ?? fileConfig.skillsDirs
          }
        : {})
    });
    saveConfigFile(configPath, nextConfig, effectiveHome);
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

main().catch((err) => {
  console.error("[gemini-mcp-client] Fatal error:", err);
  process.exit(1);
});

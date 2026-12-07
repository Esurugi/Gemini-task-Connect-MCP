/*
 * Modified by Esurugi on 2026-12-07 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WORKER_PORT = 18787;
const BASE_URL = `http://127.0.0.1:${WORKER_PORT}`;
const ADMIN_PASSWORD = "dev-admin-pass";
const NEW_ADMIN_PASSWORD = "new-admin-pass-2026";
const CLIENT_TOKEN = "gcli_dev_client_token_replace_me";
const ROOT_DIR = path.resolve(import.meta.dirname, "..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error("Worker did not become healthy in time");
}

async function waitForConfigCreds(configPath, expectedToken, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (cfg.deviceId && cfg.mcpUrl && cfg.gatewayToken) {
          if (!expectedToken || cfg.gatewayToken === expectedToken) {
            return cfg;
          }
        }
      } catch {
        // retry
      }
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for credentials in ${configPath}`);
}

async function mcpCall(mcpUrl, method, params = {}, token) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 100000),
      method,
      params
    })
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

function killProcessTree(proc) {
  if (!proc?.pid) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-e2e-"));
  const tempWs1 = path.join(tempRoot, "ws1");
  const tempWs2 = path.join(tempRoot, "ws2");
  const tempJobsDir = path.join(tempRoot, "jobs");
  fs.mkdirSync(tempWs1, { recursive: true });
  fs.mkdirSync(tempWs2, { recursive: true });
  fs.mkdirSync(tempJobsDir, { recursive: true });
  const cfgPath1 = path.join(tempRoot, "client1.json");
  const cfgPath2 = path.join(tempRoot, "client2.json");
  const wranglerPersist = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-wrangler-"));

  let workerProc;
  let clientProc1;
  let clientProc2;

  try {
    console.log("1. Starting wrangler dev...");
    workerProc = spawn(
      "npx",
      ["wrangler", "dev", "--port", String(WORKER_PORT), "--persist-to", wranglerPersist],
      {
        cwd: path.join(ROOT_DIR, "packages/worker"),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    workerProc.stderr.on("data", (d) => {
      const s = d.toString();
      if (s.includes("ERROR")) process.stderr.write(`[worker] ${s}`);
    });

    await waitForHealth();
    console.log("   Worker healthy.");

    console.log("2. Connecting two independent local clients (Go binary + Node bundle)...");
    clientProc1 = spawn(
      path.join(ROOT_DIR, "packages/client-go/dist/gemini-mcp"),
      [
        "--config",
        cfgPath1,
        "--url",
        BASE_URL,
        "--token",
        CLIENT_TOKEN,
        "--name",
        "device-alpha"
      ],
      { cwd: ROOT_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    clientProc2 = spawn(
      path.join(ROOT_DIR, "packages/client/dist/gemini-mcp.cjs"),
      [
        "--config",
        cfgPath2,
        "--url",
        BASE_URL,
        "--token",
        CLIENT_TOKEN,
        "--name",
        "device-beta",
        "--ro-roots",
        tempWs1,
        "--rw-roots",
        tempWs2
      ],
      {
        cwd: ROOT_DIR,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GEMINI_MCP_JOBS_DIR: tempJobsDir }
      }
    );

    const cfg1 = await waitForConfigCreds(cfgPath1);
    const cfg2 = await waitForConfigCreds(cfgPath2);
    assert.notEqual(cfg1.deviceId, cfg2.deviceId);
    assert.notEqual(cfg1.gatewayToken, cfg2.gatewayToken);
    assert.equal(cfg1.mcpUrl, `${BASE_URL}/mcp/${cfg1.deviceId}`);
    assert.equal(cfg2.mcpUrl, `${BASE_URL}/mcp/${cfg2.deviceId}`);
    console.log(`   Device 1: ${cfg1.deviceId} -> ${cfg1.mcpUrl}`);
    console.log(`   Device 2: ${cfg2.deviceId} -> ${cfg2.mcpUrl}`);

    console.log("3. Testing WebUI login & multi-device list...");
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    assert.equal(loginRes.status, 200);
    let cookieHeader = loginRes.headers.get("set-cookie").split(";")[0];

    const devsRes = await fetch(`${BASE_URL}/api/devices`, {
      headers: { Cookie: cookieHeader }
    });
    const { devices } = await devsRes.json();
    assert.equal(devices.length, 2);
    assert.ok(devices.every((d) => d.online));
    assert.ok(devices.every((d) => d.clientVersion === "v0.1.6"));

    console.log("4. Verifying per-device token isolation & custom password update...");
    const crossAuth = await mcpCall(cfg2.mcpUrl, "initialize", {}, cfg1.gatewayToken);
    assert.equal(crossAuth.status, 401);

    const customDevicePass = "custom-dev1-secret-999";
    const patchDevRes = await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ gatewayToken: customDevicePass })
    });
    assert.equal(patchDevRes.status, 200);
    const syncedCfg1 = await waitForConfigCreds(cfgPath1, customDevicePass);
    assert.equal(syncedCfg1.gatewayToken, customDevicePass);

    const oldTokRes = await mcpCall(cfg1.mcpUrl, "initialize", {}, cfg1.gatewayToken);
    assert.equal(oldTokRes.status, 401);
    const newTokRes = await mcpCall(cfg1.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, customDevicePass);
    assert.equal(newTokRes.status, 200);

    console.log("4b. Testing Gemini Web OAuth 2.1 discovery + PKCE flow...");
    const unauthMcpRes = await fetch(cfg1.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    });
    assert.equal(unauthMcpRes.status, 401);
    const wwwAuth = unauthMcpRes.headers.get("www-authenticate") ?? "";
    const metaMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
    assert.ok(metaMatch?.[1], "Expected WWW-Authenticate resource_metadata header");

    const prmRes = await fetch(metaMatch[1]);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, cfg1.mcpUrl);
    assert.equal(prm.authorization_servers[0], `${BASE_URL}/oauth/d/${cfg1.deviceId}`);

    const asRes = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server/oauth/d/${cfg1.deviceId}`);
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.equal(asMeta.issuer, `${BASE_URL}/oauth/d/${cfg1.deviceId}`);
    assert.equal(asMeta.authorization_endpoint, `${BASE_URL}/oauth/d/${cfg1.deviceId}/authorize`);
    assert.equal(asMeta.token_endpoint, `${BASE_URL}/oauth/d/${cfg1.deviceId}/token`);
    assert.equal(asMeta.registration_endpoint, `${BASE_URL}/oauth/d/${cfg1.deviceId}/register`);

    const directAsRes = await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`);
    assert.equal(directAsRes.status, 200);
    assert.equal((await directAsRes.json()).issuer, `${BASE_URL}/oauth/d/${cfg1.deviceId}`);

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = "https://gemini.google.com/oauth/callback";

    const authPageRes = await fetch(
      `${asMeta.authorization_endpoint}?response_type=code&client_id=${encodeURIComponent(cfg1.deviceId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&resource=${encodeURIComponent(cfg1.mcpUrl)}`
    );
    assert.equal(authPageRes.status, 200);
    const authHtml = await authPageRes.text();
    assert.ok(
      authHtml.indexOf('value="allow"') !== -1 &&
        authHtml.indexOf('value="deny"') !== -1 &&
        authHtml.indexOf('value="allow"') < authHtml.indexOf('value="deny"')
    );
    assert.ok(authHtml.includes("formnovalidate"));

    const form = new FormData();
    form.set("decision", "allow");
    form.set("client_id", cfg1.deviceId);
    form.set("redirect_uri", redirectUri);
    form.set("state", "xyz");
    form.set("code_challenge", challenge);
    form.set("code_challenge_method", "S256");
    form.set("resource", cfg1.mcpUrl);
    form.set("device_id", cfg1.deviceId);
    form.set("password", customDevicePass);

    const authPostRes = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      body: form,
      redirect: "manual"
    });
    assert.equal(authPostRes.status, 302);
    const callbackUrl = new URL(authPostRes.headers.get("location"));
    const authCode = callbackUrl.searchParams.get("code");
    assert.ok(authCode);
    assert.equal(callbackUrl.searchParams.get("state"), "xyz");

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id: cfg1.deviceId,
        client_secret: customDevicePass,
        code_verifier: verifier
      })
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.ok(tokenJson.access_token.startsWith("gmcp_oauth_"));

    const oauthInit = await mcpCall(cfg1.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, tokenJson.access_token);
    assert.equal(oauthInit.status, 200);
    const oauthCross = await mcpCall(cfg2.mcpUrl, "initialize", {}, tokenJson.access_token);
    assert.equal(oauthCross.status, 401);

    // Multi-device admin-scoped OAuth authorization (prevents token overwrite on host-cached clients)
    const adminVerifier = crypto.randomBytes(32).toString("base64url");
    const adminChallenge = crypto.createHash("sha256").update(adminVerifier).digest("base64url");
    const adminForm = new FormData();
    adminForm.set("decision", "allow");
    adminForm.set("client_id", "dcr_multi_device_client");
    adminForm.set("redirect_uri", redirectUri);
    adminForm.set("state", "multi");
    adminForm.set("code_challenge", adminChallenge);
    adminForm.set("code_challenge_method", "S256");
    adminForm.set("resource", cfg1.mcpUrl);
    adminForm.set("device_id", cfg1.deviceId);
    adminForm.set("scope_mode", "all");
    adminForm.set("password", ADMIN_PASSWORD);

    const adminAuthPost = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      body: adminForm,
      redirect: "manual"
    });
    assert.equal(adminAuthPost.status, 302);
    const adminCode = new URL(adminAuthPost.headers.get("location")).searchParams.get("code");
    const adminTokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: adminCode,
        redirect_uri: redirectUri,
        client_id: "dcr_multi_device_client",
        code_verifier: adminVerifier
      })
    });
    assert.equal(adminTokenRes.status, 200);
    const adminTokenJson = await adminTokenRes.json();
    assert.ok(adminTokenJson.access_token.startsWith("gmcp_oauth_"));

    assert.equal(
      (await mcpCall(cfg1.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, adminTokenJson.access_token)).status,
      200
    );
    assert.equal(
      (await mcpCall(cfg2.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, adminTokenJson.access_token)).status,
      200
    );

    console.log("5. Testing WebUI admin password change...");
    const chgPwRes = await fetch(`${BASE_URL}/api/auth/change-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ currentPassword: ADMIN_PASSWORD, newPassword: NEW_ADMIN_PASSWORD })
    });
    assert.equal(chgPwRes.status, 200);
    const oldCookie = cookieHeader;
    cookieHeader = chgPwRes.headers.get("set-cookie").split(";")[0];

    // Old session cookie & admin-scoped OAuth token should be invalidated after password change
    const oldSessionCheck = await fetch(`${BASE_URL}/api/devices`, {
      headers: { Cookie: oldCookie }
    });
    assert.equal(oldSessionCheck.status, 401);
    assert.equal(
      (await mcpCall(cfg1.mcpUrl, "initialize", {}, adminTokenJson.access_token)).status,
      401
    );
    assert.equal(
      (await mcpCall(cfg2.mcpUrl, "initialize", {}, adminTokenJson.access_token)).status,
      401
    );

    const relogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: NEW_ADMIN_PASSWORD })
    });
    assert.equal(relogin.status, 200);

    console.log("6. Registering workspace on Device 1 & testing MCP file/diff tools...");
    const addWsRes = await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ name: "e2e-ws", path: tempWs1, description: "Device 1 WS" })
    });
    assert.equal(addWsRes.status, 201);
    const { workspace } = await addWsRes.json();
    assert.equal(workspace.existsOnClient, true);

    const targetFile = path.join(tempWs1, "hello.ts");
    const writeRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "write_file", arguments: { path: targetFile, content: "export const v = 1;\n" } },
      customDevicePass
    );
    assert.equal(writeRes.body.result.isError, undefined);

    const editRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "edit_file", arguments: { path: targetFile, target: "1", replacement: "2" } },
      customDevicePass
    );
    assert.equal(editRes.body.result.isError, undefined);

    const readRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: targetFile } },
      customDevicePass
    );
    assert.ok(JSON.parse(readRes.body.result.content[0].text).content.includes("v = 2"));

    const grepRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "grep_search", arguments: { path: tempWs1, query: "v = 2" } },
      customDevicePass
    );
    assert.equal(JSON.parse(grepRes.body.result.content[0].text).count, 1);

    const escapeRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: "/etc/passwd" } },
      customDevicePass
    );
    assert.equal(escapeRes.body.result.isError, true);

    console.log("7. Verifying scoped tool surface & disabled shell/delete tools...");
    const toolsRes = await mcpCall(cfg2.mcpUrl, "tools/list", {}, cfg2.gatewayToken);
    const toolNames = toolsRes.body.result.tools.map((t) => t.name);
    for (const expected of [
      "list_dir",
      "find_files",
      "read_file",
      "grep_search",
      "git_readonly",
      "write_file",
      "edit_file",
      "notify_task_done",
      "notify_orca_done"
    ]) {
      assert.ok(toolNames.includes(expected), `Missing expected tool ${expected}`);
    }
    for (const forbidden of ["run_command", "delete_file", "start_background_command", "kill_command"]) {
      assert.equal(toolNames.includes(forbidden), false, `Forbidden tool ${forbidden} must not be exposed`);
      const callRes = await mcpCall(
        cfg2.mcpUrl,
        "tools/call",
        { name: forbidden, arguments: {} },
        cfg2.gatewayToken
      );
      assert.equal(callRes.body.result.isError, true, `Calling ${forbidden} must fail`);
      assert.match(callRes.body.result.content[0].text, /Unknown or disabled MCP tool/i);
    }

    console.log("8. Verifying Node client 3-layer physical boundary (readOnlyRoots vs writableRoots)...");
    const nodeReadOk = await mcpCall(
      cfg2.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: targetFile } },
      cfg2.gatewayToken
    );
    assert.equal(nodeReadOk.body.result.isError, undefined);

    const nodeWriteRoFail = await mcpCall(
      cfg2.mcpUrl,
      "tools/call",
      { name: "write_file", arguments: { path: path.join(tempWs1, "blocked.txt"), content: "nope" } },
      cfg2.gatewayToken
    );
    assert.equal(nodeWriteRoFail.body.result.isError, true);

    const nodeWriteRwOk = await mcpCall(
      cfg2.mcpUrl,
      "tools/call",
      { name: "write_file", arguments: { path: path.join(tempWs2, "scoped.txt"), content: "ok\n" } },
      cfg2.gatewayToken
    );
    assert.equal(nodeWriteRwOk.body.result.isError, undefined);

    const nodeWriteProtectedFail = await mcpCall(
      cfg2.mcpUrl,
      "tools/call",
      { name: "write_file", arguments: { path: path.join(tempWs2, "SOUL.md"), content: "nope" } },
      cfg2.gatewayToken
    );
    assert.equal(nodeWriteProtectedFail.body.result.isError, true);

    const notifyRes = await mcpCall(
      cfg2.mcpUrl,
      "tools/call",
      {
        name: "notify_task_done",
        arguments: { item_or_task_id: "e2e_job_1", summary: "E2E scoped check done", outcome: "succeeded" }
      },
      cfg2.gatewayToken
    );
    assert.equal(notifyRes.body.result.isError, undefined);
    assert.equal(fs.existsSync(path.join(tempJobsDir, "e2e_job_1.done.json")), true);

    console.log("ALL MULTI-DEVICE E2E CHECKS PASSED!");
  } finally {
    killProcessTree(clientProc1);
    killProcessTree(clientProc2);
    killProcessTree(workerProc);
    await sleep(300);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(wranglerPersist, { recursive: true, force: true });
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("E2E TEST FAILED:", err);
    process.exit(1);
  });

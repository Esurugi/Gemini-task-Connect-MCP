/*
 * Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Masked gatewayToken in stdout/daemon.log output and preserved securityPolicy fields on merge.
 */
import os from "node:os";
import WebSocket from "ws";
import type {
  ClientHelloPayload,
  DeviceAssignedPayload,
  SkillsConfig,
  ToolRequestPayload,
  WsServerToClientMessage
} from "@gemini-mcp/shared";
import { loadConfigFile, mergeClientConfig, saveConfigFile, validateClientToken } from "./config.js";
import { killAllBackgroundJobs } from "./jobs.js";
import type { SecurityPolicy } from "./security.js";
import { handleToolRequest } from "./tools.js";

const CLIENT_VERSION = "v0.1.6";
const HEARTBEAT_TIMEOUT_MS = 75_000;

export interface RelayClientOptions {
  url: string;
  token: string;
  deviceId: string;
  name: string;
  configPath: string;
  saveConnectionFields: boolean;
  skillsConfig?: Partial<SkillsConfig>;
  securityPolicy?: SecurityPolicy;
}

export class RelayWsClient {
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private backoffMs = 1000;
  private lastAssigned: DeviceAssignedPayload | null = null;
  private lastMessageAt = 0;

  constructor(private readonly options: RelayClientOptions) {}

  private buildWsUrl(): string {
    const raw = this.options.url.trim().replace(/\/+$/, "");
    let wsBase = raw;
    if (wsBase.startsWith("https://")) {
      wsBase = `wss://${wsBase.slice("https://".length)}`;
    } else if (wsBase.startsWith("http://")) {
      wsBase = `ws://${wsBase.slice("http://".length)}`;
    } else if (!wsBase.startsWith("ws://") && !wsBase.startsWith("wss://")) {
      wsBase = `wss://${wsBase}`;
    }

    const url = wsBase.endsWith("/ws/client") ? new URL(wsBase) : new URL(`${wsBase}/ws/client`);
    url.searchParams.set("deviceId", this.options.deviceId);
    url.searchParams.set("name", this.options.name);
    return url.toString();
  }

  getAssignedCredentials(): DeviceAssignedPayload | null {
    return this.lastAssigned;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, "Client shutdown");
      this.ws = null;
    }
    killAllBackgroundJobs();
  }

  private persistAssignedCredentials(assigned: DeviceAssignedPayload): void {
    const existing = loadConfigFile(this.options.configPath);
    const nextConfig = mergeClientConfig(existing, {
      serverUrl: this.options.saveConnectionFields
        ? this.options.url
        : existing.serverUrl ?? this.options.url,
      clientToken: this.options.saveConnectionFields
        ? this.options.token
        : existing.clientToken ?? this.options.token,
      deviceId: assigned.deviceId,
      deviceName: assigned.deviceName,
      mcpUrl: assigned.mcpUrl,
      gatewayToken: assigned.gatewayToken,
      gatewayHeaderName: assigned.gatewayHeaderName
    });
    saveConfigFile(this.options.configPath, nextConfig);
  }

  private sendSafe(ws: WebSocket, data: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(data);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[gemini-mcp-client] WebSocket send error: ${msg}`);
      return false;
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    const endpoint = this.buildWsUrl();
    const safeToken = validateClientToken(this.options.token);
    console.log(
      `[gemini-mcp-client] Connecting to ${endpoint} (deviceId=${this.options.deviceId}, name="${this.options.name}")...`
    );

    const ws = new WebSocket(endpoint, {
      headers: {
        "X-Client-Token": safeToken,
        "X-Device-Id": this.options.deviceId
      }
    });
    this.ws = ws;

    ws.on("open", () => {
      this.backoffMs = 1000;
      this.lastMessageAt = Date.now();
      console.log("[gemini-mcp-client] WebSocket connected. Performing handshake...");

      const hello: ClientHelloPayload = {
        type: "client_hello",
        deviceId: this.options.deviceId,
        name: this.options.name,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        clientVersion: CLIENT_VERSION,
        pid: process.pid,
        ...(this.options.skillsConfig ? { skillsConfig: this.options.skillsConfig } : {})
      };
      this.sendSafe(ws, JSON.stringify(hello));

      if (this.pingTimer) {
        clearInterval(this.pingTimer);
      }
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          if (Date.now() - this.lastMessageAt > HEARTBEAT_TIMEOUT_MS) {
            console.warn(
              `[gemini-mcp-client] Heartbeat timeout (no response in ${HEARTBEAT_TIMEOUT_MS}ms), reconnecting...`
            );
            ws.terminate();
            return;
          }
          this.sendSafe(ws, "ping");
        }
      }, 30_000);
    });

    ws.on("message", async (data) => {
      try {
        this.lastMessageAt = Date.now();
        const text = data.toString("utf8");
        if (text === "pong") {
          return;
        }

        let parsed: WsServerToClientMessage;
        try {
          parsed = JSON.parse(text) as WsServerToClientMessage;
        } catch {
          return;
        }

        if (parsed.type === "device_assigned") {
          this.lastAssigned = parsed;
          this.persistAssignedCredentials(parsed);
          console.log("\n============================================================");
          console.log("  Gemini MCP Device Registered & Credentials Synced");
          console.log("============================================================");
          console.log(`  Config File : ${this.options.configPath}`);
          console.log(`  Device ID   : ${parsed.deviceId}`);
          console.log(`  Device Name : ${parsed.deviceName}`);
          console.log(`  MCP URL     : ${parsed.mcpUrl}`);
          const maskedPass = parsed.gatewayToken.length <= 16
            ? "********"
            : `${parsed.gatewayToken.slice(0, 8)}********${parsed.gatewayToken.slice(-4)}`;
          console.log(`  Gateway Pass: ${maskedPass} (full token stored in config.json [0600] / WebUI Overview)`);
          console.log(`  Header Name : ${parsed.gatewayHeaderName}`);
          console.log("============================================================\n");
          return;
        }

        if (parsed.type === "tool_request") {
          const req = parsed as ToolRequestPayload;
          console.log(`[gemini-mcp-client] -> ${req.tool} (${req.requestId.slice(0, 8)})`);
          const response = await handleToolRequest(req, this.options.securityPolicy);
          this.sendSafe(ws, JSON.stringify(response));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[gemini-mcp-client] Message handler error: ${msg}`);
      }
    });

    ws.on("close", (code, reason) => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const msg = reason.toString("utf8");
      console.warn(`[gemini-mcp-client] Disconnected (code=${code}${msg ? `, reason=${msg}` : ""}).`);
      this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      console.error(`[gemini-mcp-client] WebSocket error: ${err.message}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const wait = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.round(this.backoffMs * 1.6));
    console.log(`[gemini-mcp-client] Reconnecting in ${wait}ms...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }
}

/*
 * Modified by Esurugi on 2026-12-07 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
 * Changes: Restricted MCP tool schemas to scoped read/write/git/notification/fixed-job tools,
 * added generic notify_task_done with notify_orca_done backward-compatible alias.
 */
export type ExecutionMode = "auto" | "bypass";

export type RiskLevel = "safe" | "moderate" | "high";

export type CommandStatus =
  | "pending_approval"
  | "auto_approved"
  | "user_approved"
  | "bypassed"
  | "rejected"
  | "completed"
  | "failed";

export interface Workspace {
  id: string;
  name: string;
  path: string;
  description: string;
  enabled: boolean;
  createdAt: number;
  lastVerifiedAt: number | null;
  existsOnClient: boolean | null;
  gitBranch: string | null;
}

export interface DiffRecord {
  id: string;
  workspaceId: string | null;
  workspaceName: string | null;
  filePath: string;
  operation: "write" | "edit" | "delete" | "create";
  diffText: string;
  additions: number;
  deletions: number;
  summary: string;
  createdAt: number;
  canRevert?: boolean;
  revertedAt?: number | null;
}

export interface CommandRecord {
  id: string;
  workspaceId: string | null;
  workspaceName: string | null;
  command: string;
  cwd: string;
  mode: ExecutionMode;
  modelRisk: RiskLevel;
  effectiveRisk: RiskLevel;
  riskReason: string;
  status: CommandStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface ActivityRecord {
  id: string;
  type: "tool_call" | "diff" | "command" | "approval" | "client" | "settings" | "workspace";
  title: string;
  detail: string;
  status: "info" | "success" | "warning" | "error";
  createdAt: number;
}

export interface DeviceSummary {
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  clientVersion?: string;
  online: boolean;
  connectedAt: number | null;
  lastSeenAt: number | null;
  createdAt: number;
}

export interface GlobalSettings {
  clientTokenPreview: string;
  clientTokenFull?: string;
  passwordUpdatedAt: number | null;
  deviceCount: number;
}

export interface PublicSettings {
  deviceId: string;
  executionMode: ExecutionMode;
  gatewayHeaderName: string;
  gatewayTokenPreview: string;
  gatewayTokenFull?: string;
  commandTimeoutMs: number;
}

export interface ClientInfo {
  clientId: string;
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  clientVersion?: string;
  pid: number;
  connectedAt: number;
  lastSeenAt: number;
}

export interface SystemStatus {
  deviceId: string;
  mcpPath: string;
  online: boolean;
  client: ClientInfo | null;
  executionMode: ExecutionMode;
  workspaceCount: number;
  enabledWorkspaceCount: number;
  pendingApprovalCount: number;
  diffCount: number;
  commandCount: number;
}

export interface SkillsConfig {
  enabled: boolean;
  autoDiscover: boolean;
  customPaths: string[];
}

export interface SkillSummary {
  name: string;
  description: string;
  source: string;
  rootPath: string;
  skillDir: string;
  skillFile: string;
}

export interface SkillsIndexState {
  skills: SkillSummary[];
  scannedRoots: string[];
  updatedAt: number | null;
}

export interface SkillsState {
  config: SkillsConfig;
  index: SkillsIndexState;
}

export interface ClientHelloPayload {
  type: "client_hello";
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  clientVersion?: string;
  pid: number;
  skillsConfig?: Partial<SkillsConfig>;
}

export interface DeviceAssignedPayload {
  type: "device_assigned";
  deviceId: string;
  deviceName: string;
  mcpUrl: string;
  gatewayToken: string;
  gatewayHeaderName: string;
}

export interface ToolRequestPayload {
  type: "tool_request";
  requestId: string;
  tool: string;
  args: Record<string, unknown>;
  workspaces: Workspace[];
  commandTimeoutMs: number;
}

export interface ToolResponsePayload {
  type: "tool_response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  diff?: Omit<DiffRecord, "id" | "createdAt" | "canRevert" | "revertedAt"> & {
    beforeContent?: string | null;
    existedBefore?: boolean;
  };
  commandResult?: {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    cwd: string;
  };
}

export type WsClientMessage = ClientHelloPayload | ToolResponsePayload;
export type WsServerToClientMessage = ToolRequestPayload | DeviceAssignedPayload;

export type TodoItemStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface TodoItem {
  id: string;
  title: string;
  status: TodoItemStatus;
  note?: string;
}

export interface TodoListState {
  title: string;
  items: TodoItem[];
  updatedAt: number | null;
}

export interface UiEvent {
  type:
    | "snapshot"
    | "status_changed"
    | "diff_created"
    | "diffs_updated"
    | "command_updated"
    | "workspace_updated"
    | "settings_updated"
    | "activity_created"
    | "todo_updated"
    | "skills_updated";
  payload: unknown;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_dir",
    description: "List files and subdirectories inside a readable or writable root.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path inside an allowed root." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        include_hidden: { type: "boolean", description: "Include dotfiles (default false)." }
      },
      required: ["path"]
    }
  },
  {
    name: "find_files",
    description: "Find files matching a glob or substring pattern inside a readable or writable root.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root directory path." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        pattern: { type: "string", description: "Filename pattern or glob (e.g. '*.ts')." },
        max_results: { type: "integer", description: "Max files (default 100, max 500)." }
      },
      required: ["path"]
    }
  },
  {
    name: "read_file",
    description: "Read a non-secret file from a readable or writable root (supports 1-based start_line/end_line).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        start_line: { type: "integer", description: "1-based inclusive start line." },
        end_line: { type: "integer", description: "1-based inclusive end line." }
      },
      required: ["path"]
    }
  },
  {
    name: "grep_search",
    description: "Search non-secret text files for a string or regex inside a readable or writable root.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory or file path." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        query: { type: "string", description: "Search string or regex." },
        is_regex: { type: "boolean", description: "Treat query as regex (default false)." },
        case_sensitive: { type: "boolean", description: "Case-sensitive (default true)." },
        max_results: { type: "integer", description: "Max matches (default 100, max 300)." }
      },
      required: ["path", "query"]
    }
  },
  {
    name: "git_readonly",
    description: "Run read-only git inspection (status, diff, or log) on a readable or writable root.",
    inputSchema: {
      type: "object",
      properties: {
        subcommand: {
          type: "string",
          enum: ["status", "diff", "log"],
          description: "Read-only git subcommand."
        },
        path: { type: "string", description: "Repository directory or file path." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        staged: { type: "boolean", description: "For diff: show --staged changes." },
        limit: { type: "integer", description: "For log: max commits (default 10, max 50)." }
      },
      required: ["subcommand", "path"]
    }
  },
  {
    name: "write_file",
    description: "Create or overwrite a non-protected file ONLY inside writable_roots (sandbox/isolated worktree).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path inside writable_roots." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        content: { type: "string", description: "Full file contents to write." }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "edit_file",
    description: "Apply an exact search-and-replace edit ONLY inside writable_roots (sandbox/isolated worktree).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path inside writable_roots." },
        workspace: { type: "string", description: "Optional workspace name or id." },
        target: { type: "string", description: "Exact existing text block." },
        replacement: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace all occurrences (default false)." }
      },
      required: ["path", "target", "replacement"]
    }
  },
  {
    name: "notify_task_done",
    description: "Notify the local coordinator or configured webhook that Gemini work is complete or paused for user input (ask).",
    inputSchema: {
      type: "object",
      properties: {
        item_or_task_id: { type: "string", description: "Task ID, job ID, or item reference (e.g. 'job-123' or '108')." },
        summary: { type: "string", description: "Concise summary of completed work, findings, or question for ask." },
        artifact_path: { type: "string", description: "Optional path to report/patch file inside allowed roots." },
        outcome: {
          type: "string",
          enum: ["succeeded", "failed", "ask"],
          description: "Outcome status (default succeeded; use 'ask' to pause for human response without revoking worktree lease)."
        }
      },
      required: ["summary"]
    }
  },
  {
    name: "notify_orca_done",
    description: "Backward-compatible alias for notify_task_done: notify the local coordinator or configured webhook that Gemini work is complete or paused for user input (ask).",
    inputSchema: {
      type: "object",
      properties: {
        item_or_task_id: { type: "string", description: "Orca item number (e.g. '108') or task id." },
        summary: { type: "string", description: "Concise summary of completed work, findings, or question for ask." },
        artifact_path: { type: "string", description: "Optional path to report/patch file inside allowed roots." },
        outcome: {
          type: "string",
          enum: ["succeeded", "failed", "ask"],
          description: "Outcome status (default succeeded; use 'ask' to pause for human response without revoking worktree lease)."
        }
      },
      required: ["summary"]
    }
  },
  {
    name: "start_fixed_job",
    description: "Start a pre-approved fixed action (test/lint/omp_run/shipping_gate/commit_push_pr/check_pr_gate/local_hand) inside writable_roots (or leased worktree).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["test", "lint", "omp_run", "shipping_gate", "commit_push_pr", "check_pr_gate", "local_hand"],
          description: "Fixed action key."
        },
        worktree_path: { type: "string", description: "Target directory inside writable_roots or active lease." },
        prompt_file: { type: "string", description: "Optional prompt file path inside allowed roots (for omp_run)." },
        subcommand: {
          type: "string",
          enum: ["review-doc", "gui-verify"],
          description: "Subcommand for local_hand (review-doc or gui-verify only)."
        },
        task_id: {
          type: "string",
          description: "Correlation task ID (^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$)."
        },
        pr_profile: {
          type: "string",
          enum: ["feature", "bugfix", "refactor", "docs-ops"],
          description: "PR profile for commit_push_pr / check_pr_gate."
        },
        pr_number: {
          type: "integer",
          description: "Existing GitHub PR number (>= 1) for commit_push_pr / check_pr_gate."
        },
        anchor_path: {
          type: "string",
          description: "Context anchor JSON path inside allowed roots (for commit_push_pr)."
        },
        fork_snapshot: {
          type: "string",
          description: "Fork snapshot Markdown path inside allowed roots (for commit_push_pr)."
        },
        statechart_image: {
          type: "string",
          description: "Statechart SVG/image path inside allowed roots (for commit_push_pr)."
        },
        statechart_summary: {
          type: "string",
          description: "Statechart summary JSON path inside allowed roots (for commit_push_pr)."
        },
        target_files: {
          type: "array",
          items: { type: "string" },
          description: "Target file paths inside allowed roots."
        },
        screenshots: {
          type: "array",
          items: { type: "string" },
          description: "Screenshot file paths inside allowed roots (for commit_push_pr)."
        },
        commit_message: {
          type: "string",
          description: "Single-line commit message without newlines/control characters (for commit_push_pr)."
        },
        dry_run: {
          type: "boolean",
          description: "Preview action without performing external mutations."
        }
      },
      required: ["action", "worktree_path"]
    }
  },
  {
    name: "get_fixed_job_output",
    description: "Poll status and tail output of a job started by start_fixed_job.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID from start_fixed_job." },
        tail_lines: { type: "integer", description: "Trailing lines to return (default 50)." },
        wait_ms: { type: "integer", description: "Milliseconds to wait before returning (max 10000)." }
      },
      required: ["job_id"]
    }
  }
];

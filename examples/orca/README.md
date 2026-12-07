# Orca Coordinator Integration Example

This directory contains optional helper scripts for integrating `Gemini-task-Connect-MCP` with an external Orca coordinator.

## Usage

`send-gemini-task.mjs` requires `--worktree <selector>` or the `ORCA_WORKTREE` environment variable:

```bash
ORCA_WORKTREE="id:<worktree-id>::/path/to/workspace" \
  node examples/orca/send-gemini-task.mjs --mode task --prompt "Inspect the repository and write a summary."
```

## Environment Overrides for `@gemini-mcp/client`

When running `@gemini-mcp/client` alongside Orca, you can override the default `~/.gemini-mcp` paths and notification flags:

- `ORCA_GEMINI_JOBS_DIR` (or `GEMINI_MCP_JOBS_DIR`): Directory for `.done.json` / `.ask.json` signal files
- `ORCA_GEMINI_FIXED_ACTIONS_SCRIPT` (or `GEMINI_MCP_FIXED_ACTIONS_SCRIPT`): Fixed-actions runner script path
- `--orca-webhook-url <url>` / `--orca-bot <name>`: Backward-compatible aliases for `--webhook-url` / `notify_orca_done`

## Unit Tests

```bash
node examples/orca/test-send-gemini-task.mjs
```

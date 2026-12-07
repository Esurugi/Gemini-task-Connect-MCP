#!/usr/bin/env node
/**
 * test-send-gemini-task.mjs — send-gemini-task.mjs 単体・Able to fail 検証
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureMcpMentionPrompt } from "./send-gemini-task.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEND_SCRIPT = path.join(HERE, "send-gemini-task.mjs");

function runSend(args, envExtra = {}) {
  return spawnSync(process.execPath, [SEND_SCRIPT, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...envExtra },
  });
}

function makeMockOrca(binDir, logFile) {
  const helperJs = path.join(binDir, "mock-orca.mjs");
  fs.writeFileSync(
    helperJs,
    [
      'import fs from "node:fs";',
      `const logFile = ${JSON.stringify(logFile)};`,
      "const args = process.argv.slice(2);",
      'fs.appendFileSync(logFile, JSON.stringify(args) + "\\n", "utf8");',
      'if (args[0] === "tab" && args[1] === "list") {',
      '  const url = process.env.MOCK_TAB_URL || "https://gemini.google.com/app";',
      '  console.log(JSON.stringify({ ok: true, result: { tabs: [{ browserPageId: "page-1", url }] } }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "tab" && args[1] === "create") {',
      '  console.log(JSON.stringify({ ok: true, result: { browserPageId: "page-new-2" } }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "tab" && args[1] === "show") {',
      '  const pIdx = args.indexOf("--page");',
      '  const pid = pIdx >= 0 ? args[pIdx + 1] : "page-1";',
      '  const url = process.env.MOCK_CURRENT_URL || "https://gemini.google.com/app";',
      '  console.log(JSON.stringify({ ok: true, result: { tab: { browserPageId: pid, url } } }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "snapshot") {',
      '  const typed = process.env.MOCK_TYPED_FILE && fs.existsSync(process.env.MOCK_TYPED_FILE) ? fs.readFileSync(process.env.MOCK_TYPED_FILE, "utf8") : "";',
      '  if (typed.includes("@Gemini Mcp") && process.env.MOCK_NO_MENU_ITEM !== "1") {',
      '    console.log("button \\"Task\\" [ref=e8]\\ntextbox \\"Gemini へのプロンプトを入力\\" [ref=e10]\\nmenuitem \\"Gemini Mcp Gateway\\" [ref=e50]\\nbutton \\"プロンプトを送信\\" [ref=e12]");',
      "  } else {",
      '    console.log("button \\"Task\\" [ref=e8]\\ntextbox \\"Gemini へのプロンプトを入力\\" [ref=e10]\\nbutton \\"プロンプトを送信\\" [ref=e12]");',
      "  }",
      "  process.exit(0);",
      "}",
      'if (args[0] === "fill") {',
      '  const val = args.includes("--value-stdin") ? fs.readFileSync(0, "utf8") : (args[args.indexOf("--value") + 1] || "");',
      '  if (process.env.MOCK_EDITOR_FILE) fs.writeFileSync(process.env.MOCK_EDITOR_FILE, val, "utf8");',
      '  if (process.env.MOCK_CHIP_FILE) {',
      '    const ok = process.env.MOCK_FILL_NO_CHIP !== "1" && /@Gemini Mcp Gateway [^\\r\\n]+/.test(val);',
      '    fs.writeFileSync(process.env.MOCK_CHIP_FILE, ok ? "1" : "0", "utf8");',
      "  }",
      '  console.log(JSON.stringify({ ok: true }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "type") {',
      '  const val = args[args.indexOf("--input") + 1] || "";',
      '  if (process.env.MOCK_TYPED_FILE) fs.writeFileSync(process.env.MOCK_TYPED_FILE, val, "utf8");',
      '  console.log(JSON.stringify({ ok: true }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "click") {',
      '  const el = args[args.indexOf("--element") + 1] || "";',
      '  if (el === "e50" && process.env.MOCK_CHIP_FILE) {',
      '    fs.writeFileSync(process.env.MOCK_CHIP_FILE, process.env.MOCK_CLICK_FAIL_CHIP === "1" ? "0" : "1", "utf8");',
      "  }",
      '  console.log(JSON.stringify({ ok: true }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "eval") {',
      '  const expr = args[args.indexOf("--expression") + 1] || "";',
      '  if (expr.includes("aria-pressed")) {',
      '    console.log(JSON.stringify({ ok: true, result: { result: JSON.stringify({ found: true, pressed: process.env.MOCK_TASK_UNPRESSED !== "1" }) } }));',
      "  } else {",
      '    const ed = process.env.MOCK_EDITOR_FILE && fs.existsSync(process.env.MOCK_EDITOR_FILE) ? fs.readFileSync(process.env.MOCK_EDITOR_FILE, "utf8") : "";',
      '    const chip = process.env.MOCK_CHIP_FILE && fs.existsSync(process.env.MOCK_CHIP_FILE) ? fs.readFileSync(process.env.MOCK_CHIP_FILE, "utf8").trim() === "1" : false;',
      '    console.log(JSON.stringify({ ok: true, result: { result: JSON.stringify({ hasTextbox: true, textLen: ed.length, chips: chip ? ["Gemini Mcp Gateway"] : [] }) } }));',
      "  }",
      "  process.exit(0);",
      "}",
      "process.exit(0);",
    ].join("\n"),
    "utf8"
  );
  return helperJs;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "send-gemini-test-"));
try {
  // 1. ensureMcpMentionPrompt unit assertions
  assert.equal(
    ensureMcpMentionPrompt("調査してください"),
    "@Gemini Mcp Gateway を使って以下を実行してください。\n\n調査してください"
  );
  assert.equal(
    ensureMcpMentionPrompt("@Gemini Mcp Gateway\n\n本文"),
    "@Gemini Mcp Gateway を使って以下を実行してください。\n\n本文"
  );
  assert.equal(
    ensureMcpMentionPrompt("@Gemini Mcp Gateway を使って確認\n詳細"),
    "@Gemini Mcp Gateway を使って確認\n詳細"
  );

  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const orcaLog = path.join(tmp, "orca-calls.jsonl");
  const orcaCmd = makeMockOrca(binDir, orcaLog);
  const editorFile = path.join(tmp, "editor.txt");
  const chipFile = path.join(tmp, "chip.txt");
  const typedFile = path.join(tmp, "typed.txt");

  const baseEnv = {
    ORCA_CLI_COMMAND: orcaCmd,
    ORCA_WORKTREE: "test-worktree",
    MOCK_EDITOR_FILE: editorFile,
    MOCK_CHIP_FILE: chipFile,
    MOCK_TYPED_FILE: typedFile,
  };

  // 2. Normal task submission auto-prepends @Gemini Mcp Gateway and verifies chip
  const rOk = runSend(["--mode", "task", "--prompt", "読取テスト"], baseEnv);
  assert.equal(rOk.status, 0, rOk.stderr);
  const jOk = JSON.parse(rOk.stdout);
  assert.equal(jOk.requireMcp, true);
  assert.equal(jOk.mcpChipVerified, true);
  assert.equal(jOk.inputMethod, "fill");

  // 3. Fallback when fill produces 0 chips
  fs.writeFileSync(orcaLog, "", "utf8");
  fs.writeFileSync(chipFile, "0", "utf8");
  fs.writeFileSync(typedFile, "", "utf8");
  const rFb = runSend(["--mode", "task", "--prompt", "長文本文\n2行目"], { ...baseEnv, MOCK_FILL_NO_CHIP: "1" });
  assert.equal(rFb.status, 0, rFb.stderr);
  assert.equal(JSON.parse(rFb.stdout).inputMethod, "autocomplete-fallback");

  // 4. Able to fail: refuse to send when chip cannot be materialized
  fs.writeFileSync(orcaLog, "", "utf8");
  fs.writeFileSync(chipFile, "0", "utf8");
  fs.writeFileSync(typedFile, "", "utf8");
  const rFail = runSend(["--mode", "task", "--prompt", "絶対送らない"], {
    ...baseEnv,
    MOCK_FILL_NO_CHIP: "1",
    MOCK_NO_MENU_ITEM: "1",
  });
  assert.equal(rFail.status, 1);
  const calls = fs.readFileSync(orcaLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(calls.some((a) => a[0] === "click" && a.includes("e12")), false);

  // 5. Able to fail: refuse to send if Task button never activates
  const rTaskFail = runSend(["--mode", "task", "--prompt", "Task切替失敗"], {
    ...baseEnv,
    MOCK_TASK_UNPRESSED: "1",
  });
  assert.equal(rTaskFail.status, 1);

  // 6. Default without --thread-url creates a new tab (prevents stealing concurrent tabs)
  fs.writeFileSync(orcaLog, "", "utf8");
  fs.writeFileSync(chipFile, "0", "utf8");
  const rDefaultNewTab = runSend(["--mode", "task", "--prompt", "既定新規タブ分離テスト"], baseEnv);
  assert.equal(rDefaultNewTab.status, 0, rDefaultNewTab.stderr);
  const jDefaultNewTab = JSON.parse(rDefaultNewTab.stdout);
  assert.equal(jDefaultNewTab.newTab, true);
  assert.equal(jDefaultNewTab.reusedTab, false);
  assert.equal(jDefaultNewTab.pageId, "page-new-2");
  const ntCalls = fs.readFileSync(orcaLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(ntCalls.some((a) => a[0] === "tab" && a[1] === "create"), true);

  // 7. --thread-url with NO exact matching tab creates a new tab instead of hijacking another thread tab
  fs.writeFileSync(orcaLog, "", "utf8");
  fs.writeFileSync(chipFile, "0", "utf8");
  const targetThread = "https://gemini.google.com/app/thread_abc123";
  const rThreadNew = runSend(["--mode", "task", "--thread-url", targetThread, "--prompt", "スレッド新規開設"], {
    ...baseEnv,
    MOCK_TAB_URL: "https://gemini.google.com/app/other_tab_999",
    MOCK_CURRENT_URL: targetThread,
  });
  assert.equal(rThreadNew.status, 0, rThreadNew.stderr);
  const jThreadNew = JSON.parse(rThreadNew.stdout);
  assert.equal(jThreadNew.newTab, true);
  assert.equal(jThreadNew.reusedTab, false);
  assert.equal(jThreadNew.pageId, "page-new-2");
  const tnCalls = fs.readFileSync(orcaLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(tnCalls.some((a) => a[0] === "tab" && a[1] === "create" && a.includes(targetThread)), true);

  // 8. --thread-url WITH exact matching tab reuses that tab without creating a duplicate tab
  fs.writeFileSync(orcaLog, "", "utf8");
  fs.writeFileSync(chipFile, "0", "utf8");
  const rThreadReuse = runSend(["--mode", "task", "--thread-url", targetThread, "--prompt", "スレッド継続"], {
    ...baseEnv,
    MOCK_TAB_URL: targetThread,
    MOCK_CURRENT_URL: targetThread,
  });
  assert.equal(rThreadReuse.status, 0, rThreadReuse.stderr);
  const jThreadReuse = JSON.parse(rThreadReuse.stdout);
  assert.equal(jThreadReuse.newTab, false);
  assert.equal(jThreadReuse.reusedTab, true);
  assert.equal(jThreadReuse.pageId, "page-1");
  const trCalls = fs.readFileSync(orcaLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(trCalls.some((a) => a[0] === "tab" && a[1] === "create"), false);

  // 9. Able to fail: missing --worktree and ORCA_WORKTREE exits with code 2
  const rNoWt = runSend(["--mode", "task", "--prompt", "worktree未指定"], {
    ...baseEnv,
    ORCA_WORKTREE: "",
  });
  assert.equal(rNoWt.status, 2);

  console.log("ALL test-send-gemini-task checks passed!");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

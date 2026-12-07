#!/usr/bin/env node
/**
 * send-gemini-task.mjs — Orca 埋め込みブラウザ経由でサインイン済み Gemini Web (Task/Chat) へプロンプトを投入する往路ランナー
 * ※認証突破・CAPTCHA回避は一切行わない。未ログイン検出時は即停止する。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MCP_CONNECTOR_NAME = process.env.GEMINI_MCP_CONNECTOR_NAME?.trim() || "Gemini Mcp Gateway";
const MCP_MENTION_DEFAULT_LINE = `@${MCP_CONNECTOR_NAME} を使って以下を実行してください。`;
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MCP_CONNECTOR_RE_STR = escapeRegExp(MCP_CONNECTOR_NAME).replace(/\\s+/g, "\\s+");
const CHIP_VERIFY_POLL_INTERVAL_MS = 250;
const CHIP_VERIFY_MAX_ATTEMPTS = 6;
const INSERTTEXT_CHUNK_SIZE = 1200;

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy wait for short deterministic polling
  }
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let k = a.slice(2);
      let v;
      const eqIdx = k.indexOf("=");
      if (eqIdx >= 0) {
        v = k.slice(eqIdx + 1);
        k = k.slice(0, eqIdx);
      }
      if (v !== undefined) {
        flags[k] = v;
      } else if (
        k === "dry-run" ||
        k === "help" ||
        k === "no-mcp" ||
        k === "require-mcp" ||
        k === "new-tab" ||
        k === "no-new-tab" ||
        k === "reuse-tab"
      ) {
        flags[k] = true;
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[k] = next;
          i += 1;
        } else {
          flags[k] = true;
        }
      }
    }
  }
  return flags;
}

function runOrca(args, parseJson = false, stdinInput = undefined) {
  const orcaCmd = process.env.ORCA_CLI_COMMAND || "orca";
  const execOpts = {
    encoding: "utf8",
    windowsHide: true,
    ...(stdinInput !== undefined ? { input: stdinInput } : {}),
  };
  let out;
  if (/\.(?:mjs|cjs|js)$/i.test(orcaCmd)) {
    out = execFileSync(process.execPath, [orcaCmd, ...args], execOpts);
  } else if (process.platform === "win32" && (/\.(?:cmd|bat)$/i.test(orcaCmd) || !path.extname(orcaCmd))) {
    const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
    const cmdLine = [q(orcaCmd), ...args.map(q)].join(" ");
    out = execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
      ...execOpts,
      windowsVerbatimArguments: true,
    });
  } else {
    out = execFileSync(orcaCmd, args, execOpts);
  }
  return parseJson ? JSON.parse(out) : out;
}

/**
 * Gemini Web の入力欄で `@Gemini Mcp Gateway` がメンションチップへ自動変換されるよう正規化する。
 * - 未記載時は先頭に同一行テキスト付きで自動付与する。
 * - 直後が改行または文字列末尾の場合（チップ変換されない実機仕様）は後続文言を補完する。
 */
export function ensureMcpMentionPrompt(rawPrompt) {
  const normalizedNl = String(rawPrompt ?? "").replace(/\r\n/g, "\n").trim();
  if (!normalizedNl) return normalizedNl;
  const mentionRe = new RegExp(`@${MCP_CONNECTOR_RE_STR}`, "i");
  if (!mentionRe.test(normalizedNl)) {
    return `${MCP_MENTION_DEFAULT_LINE}\n\n${normalizedNl}`;
  }
  let out = normalizedNl.replace(new RegExp(`@${MCP_CONNECTOR_RE_STR}`, "gi"), `@${MCP_CONNECTOR_NAME}`);
  out = out.replace(
    new RegExp(`@${escapeRegExp(MCP_CONNECTOR_NAME)}[ \\t]*(?=\\n|$)`, "g"),
    MCP_MENTION_DEFAULT_LINE
  );
  return out;
}

function stripLeadingMcpMention(promptText) {
  const stripped = String(promptText ?? "").replace(
    new RegExp(`^\\s*@${MCP_CONNECTOR_RE_STR}[ \\t]*`, "i"),
    ""
  );
  return stripped || "を使って以下を実行してください。";
}

function findRef(snapshotText, pattern) {
  const lines = snapshotText.split(/\r?\n/);
  for (const line of lines) {
    if (pattern.test(line)) {
      const m = line.match(/\[ref=(e\d+)\]/);
      if (m) return m[1];
    }
  }
  return null;
}

function evalJsonResult(pageId, expression) {
  const res = runOrca(["eval", "--page", pageId, "--expression", expression, "--json"], true);
  const rawVal = res?.result?.result;
  if (typeof rawVal === "string") {
    try {
      return JSON.parse(rawVal);
    } catch {
      return rawVal;
    }
  }
  return rawVal ?? null;
}

function readEditorState(pageId) {
  const expr =
    "(() => { const tb = document.querySelector('[role=textbox]'); const chips = [...document.querySelectorAll('[role=textbox] [data-at-mention-chip]')].map(el => el.getAttribute('data-doc-chip-title') || ''); return JSON.stringify({ hasTextbox: Boolean(tb), textLen: (tb?.innerText || '').trim().length, chips }); })()";
  const parsed = evalJsonResult(pageId, expr);
  if (parsed && typeof parsed === "object") {
    const chips = Array.isArray(parsed.chips) ? parsed.chips : [];
    const hasMcpChip = chips.some((c) => String(c).toLowerCase() === MCP_CONNECTOR_NAME.toLowerCase());
    return {
      hasTextbox: Boolean(parsed.hasTextbox),
      textLen: Number(parsed.textLen || 0),
      chips,
      hasMcpChip,
    };
  }
  return { hasTextbox: false, textLen: 0, chips: [], hasMcpChip: false };
}

function isTaskButtonPressed(pageId) {
  const expr =
    "(() => { const btn = [...document.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === 'Task'); return JSON.stringify({ found: Boolean(btn), pressed: btn?.getAttribute('aria-pressed') === 'true' }); })()";
  const parsed = evalJsonResult(pageId, expr);
  if (parsed && typeof parsed === "object" && parsed.found) {
    return Boolean(parsed.pressed);
  }
  return null;
}

function clearPromptEditor(pageId, inputRef) {
  runOrca(["focus", "--page", pageId, "--element", inputRef], false);
  const selectAllKey = process.platform === "darwin" ? "Meta+a" : "Control+a";
  runOrca(["keypress", "--page", pageId, "--key", selectAllKey], false);
  runOrca(["keypress", "--page", pageId, "--key", "BackSpace"], false);
}

function verifyMcpChipWithPoll(pageId) {
  for (let attempt = 0; attempt < CHIP_VERIFY_MAX_ATTEMPTS; attempt += 1) {
    const state = readEditorState(pageId);
    if (state.hasMcpChip) {
      return true;
    }
    if (attempt + 1 < CHIP_VERIFY_MAX_ATTEMPTS) {
      sleepSync(CHIP_VERIFY_POLL_INTERVAL_MS);
    }
  }
  return false;
}

function insertPromptViaAutocomplete(pageId, inputRef, fullPrompt) {
  clearPromptEditor(pageId, inputRef);
  runOrca(["focus", "--page", pageId, "--element", inputRef], false);
  runOrca(["type", "--page", pageId, "--input", `@${MCP_CONNECTOR_NAME.slice(0, 10)}`], false);
  const menuSnap = runOrca(["snapshot", "--page", pageId], false);
  const menuRef = findRef(menuSnap, new RegExp(`menuitem "${escapeRegExp(MCP_CONNECTOR_NAME)}"`));
  if (!menuRef) {
    throw new Error(
      `Cannot select '@${MCP_CONNECTOR_NAME}' from Gemini Web autocomplete menu. Verify connector installation & OAuth authorization in Gemini Settings.`
    );
  }
  runOrca(["click", "--page", pageId, "--element", menuRef], false);

  if (!verifyMcpChipWithPoll(pageId)) {
    throw new Error(
      `Clicked '@${MCP_CONNECTOR_NAME}' menu item, but mention chip did not materialize in Gemini editor.`
    );
  }

  const remainder = stripLeadingMcpMention(fullPrompt);
  for (let i = 0; i < remainder.length; i += INSERTTEXT_CHUNK_SIZE) {
    const chunk = remainder.slice(i, i + INSERTTEXT_CHUNK_SIZE);
    runOrca(["inserttext", "--page", pageId, "--text", chunk], false);
  }
  if (!verifyMcpChipWithPoll(pageId)) {
    throw new Error(
      `'@${MCP_CONNECTOR_NAME}' mention chip disappeared after inserting prompt body.`
    );
  }
}

function validateThreadUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Invalid --thread-url: URL cannot be empty.");
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid --thread-url: malformed URL '${raw}'.`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com") {
    throw new Error(`Invalid --thread-url: must use https://gemini.google.com/app/<id> (got '${raw}').`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid --thread-url: query strings and hash fragments are not allowed (got '${raw}').`);
  }
  if (!/^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]+\/?$/.test(parsed.pathname)) {
    throw new Error(`Invalid --thread-url: path must match /app/<thread-id> (got '${parsed.pathname}').`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function normalizeUrlBase(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return raw;
  }
}

function printUsage() {
  console.log(
    "Usage: node send-gemini-task.mjs --worktree <selector> (--prompt <text> | --prompt-file <path>) [--mode task|chat] [--thread-url <https://gemini.google.com/app/<id>>] [--new-tab|--no-new-tab] [--no-mcp] [--dry-run] (or set ORCA_WORKTREE)"
  );
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help === true) {
    printUsage();
    return;
  }
  const worktree =
    (typeof flags.worktree === "string" ? flags.worktree.trim() : "") ||
    (process.env.ORCA_WORKTREE ? process.env.ORCA_WORKTREE.trim() : "");
  if (!worktree) {
    console.error("Error: --worktree <selector> or ORCA_WORKTREE environment variable is required.");
    printUsage();
    process.exit(2);
  }
  const mode = flags.mode === "chat" ? "chat" : "task";
  const dryRun = flags["dry-run"] === true;
  const requireMcp = flags["no-mcp"] === true ? false : mode === "task" || flags["require-mcp"] === true;

  let threadUrl = null;
  if (flags["thread-url"] !== undefined) {
    try {
      threadUrl = validateThreadUrl(flags["thread-url"]);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  }

  let prompt = typeof flags.prompt === "string" ? flags.prompt : "";
  if (!prompt && typeof flags["prompt-file"] === "string") {
    prompt = fs.readFileSync(flags["prompt-file"], "utf8").replace(/^\uFEFF/, "").trim();
  }
  if (!prompt) {
    printUsage();
    process.exit(2);
  }

  const effectivePrompt = requireMcp ? ensureMcpMentionPrompt(prompt) : prompt.replace(/\r\n/g, "\n").trim();

  const GEMINI_APP_URL = "https://gemini.google.com/app";
  const targetUrl = threadUrl ?? GEMINI_APP_URL;
  const isLoginWall = (s) => /button "ログイン"|link "ログイン"|Sign in/i.test(s);
  const isCaptchaGate = (s) => /captcha|verify you are human|私はロボットではありません/i.test(s);

  const listRes = runOrca(["tab", "list", "--worktree", worktree, "--json"], true);
  const tabs = listRes?.result?.tabs ?? [];
  const forceNewTab = threadUrl
    ? flags["new-tab"] === true
    : flags["no-new-tab"] !== true && flags["reuse-tab"] !== true;
  const targetTab = forceNewTab
    ? null
    : threadUrl
      ? tabs.find((t) => typeof t.url === "string" && normalizeUrlBase(t.url) === threadUrl)
      : tabs.find((t) => typeof t.url === "string" && t.url.includes("gemini.google.com"));

  let pageId;
  let createdNewTab = false;
  if (targetTab) {
    pageId = targetTab.browserPageId;
  } else {
    const created = runOrca(["tab", "create", "--url", targetUrl, "--worktree", worktree, "--json"], true);
    pageId = created?.result?.browserPageId;
    createdNewTab = true;
  }
  if (!pageId) {
    throw new Error("Failed to resolve or create Gemini browser tab.");
  }
  if (createdNewTab) {
    try {
      runOrca(["wait", "--page", pageId, "--load", "load"], false);
    } catch {
      // ignore wait race; subsequent tab show / snapshot handles readiness
    }
  }

  let tabInfo = runOrca(["tab", "show", "--page", pageId, "--json"], true);
  let currentUrl = tabInfo?.result?.tab?.url ?? "";
  if (currentUrl.includes("accounts.google.com")) {
    throw new Error(`Google login required (${currentUrl}). Please sign in manually inside Orca browser.`);
  }

  let navigatedToNewChat = false;
  let navigatedToThread = false;
  let reloadedOnLoginHint = false;
  const navigateAndWait = (url) => {
    runOrca(["goto", "--page", pageId, "--url", url], false);
    runOrca(["wait", "--page", pageId, "--load", "load"], false);
  };

  if (threadUrl) {
    if (normalizeUrlBase(currentUrl) !== threadUrl) {
      navigateAndWait(threadUrl);
      navigatedToThread = true;
      tabInfo = runOrca(["tab", "show", "--page", pageId, "--json"], true);
      currentUrl = tabInfo?.result?.tab?.url ?? "";
      if (currentUrl.includes("accounts.google.com")) {
        throw new Error(`Google login required (${currentUrl}). Please sign in manually inside Orca browser.`);
      }
    }
  } else {
    // Ensure a fresh conversation if currently on an existing thread URL (e.g. /app/<id>)
    if (currentUrl !== GEMINI_APP_URL && !currentUrl.startsWith(`${GEMINI_APP_URL}?`)) {
      navigateAndWait(GEMINI_APP_URL);
      navigatedToNewChat = true;
      tabInfo = runOrca(["tab", "show", "--page", pageId, "--json"], true);
      currentUrl = tabInfo?.result?.tab?.url ?? "";
      if (currentUrl.includes("accounts.google.com")) {
        throw new Error(`Google login required (${currentUrl}). Please sign in manually inside Orca browser.`);
      }
    }
  }

  let snap = runOrca(["snapshot", "--page", pageId], false);
  if (isLoginWall(snap)) {
    // Retry once by reloading targetUrl in case the tab held a stale pre-login cache
    navigateAndWait(targetUrl);
    reloadedOnLoginHint = true;
    tabInfo = runOrca(["tab", "show", "--page", pageId, "--json"], true);
    currentUrl = tabInfo?.result?.tab?.url ?? "";
    if (currentUrl.includes("accounts.google.com")) {
      throw new Error(`Google login required (${currentUrl}). Please sign in manually inside Orca browser.`);
    }
    snap = runOrca(["snapshot", "--page", pageId], false);
  }

  if (isLoginWall(snap)) {
    throw new Error("Gemini session is not signed in. Please sign in manually inside Orca browser.");
  }
  if (isCaptchaGate(snap)) {
    throw new Error("CAPTCHA / anti-bot gate detected. Stopping without bypass.");
  }

  // Switch to Task or Chat if button is present
  const modePattern = mode === "task" ? /button "Task"/ : /button "Chat"/;
  const modeRef = findRef(snap, modePattern);
  const preInputRef = findRef(snap, /textbox "Gemini へのプロンプトを入力"|textbox "/);
  if (!preInputRef) {
    throw new Error("Could not find Gemini prompt textbox in accessibility snapshot.");
  }

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          pageId,
          newTab: createdNewTab || forceNewTab,
          reusedTab: !createdNewTab,
          mode,
          requireMcp,
          mcpMentionPresent: new RegExp(`@${MCP_CONNECTOR_NAME}`, "i").test(effectivePrompt),
          threadUrl,
          modeRef,
          inputRef: preInputRef,
          url: currentUrl,
          navigatedToNewChat,
          navigatedToThread,
          reloadedOnLoginHint,
        },
        null,
        2
      )
    );
    return;
  }

  if (modeRef) {
    runOrca(["click", "--page", pageId, "--element", modeRef], false);
    if (mode === "task" && isTaskButtonPressed(pageId) === false) {
      // Retry once if the segmented Task button did not activate on first click
      const retrySnap = runOrca(["snapshot", "--page", pageId], false);
      const retryModeRef = findRef(retrySnap, modePattern);
      if (retryModeRef) {
        runOrca(["click", "--page", pageId, "--element", retryModeRef], false);
      }
      if (isTaskButtonPressed(pageId) === false) {
        throw new Error("Failed to switch Gemini Web to Task mode (button Task aria-pressed remained false).");
      }
    }
    snap = runOrca(["snapshot", "--page", pageId], false);
  }

  const inputRef = findRef(snap, /textbox "Gemini へのプロンプトを入力"|textbox "/) ?? preInputRef;

  // Clear any residual draft / broken chip before filling to avoid partial replacement issues
  const initialState = readEditorState(pageId);
  if (initialState.textLen > 0 || initialState.chips.length > 0) {
    clearPromptEditor(pageId, inputRef);
  }

  runOrca(["fill", "--page", pageId, "--element", inputRef, "--value-stdin"], false, effectivePrompt);

  let inputMethod = "fill";
  let mcpChipVerified = false;
  if (requireMcp) {
    mcpChipVerified = verifyMcpChipWithPoll(pageId);
    if (!mcpChipVerified) {
      inputMethod = "autocomplete-fallback";
      insertPromptViaAutocomplete(pageId, inputRef, effectivePrompt);
      mcpChipVerified = true;
    }
  }

  const postFillSnap = runOrca(["snapshot", "--page", pageId], false);
  const sendRef = findRef(postFillSnap, /button "プロンプトを送信"|button "送信"|button "Send"/);
  if (sendRef) {
    runOrca(["click", "--page", pageId, "--element", sendRef], false);
  } else {
    runOrca(["keypress", "--page", pageId, "--key", "Enter"], false);
  }

  let finalUrl = currentUrl;
  try {
    const afterInfo = runOrca(["tab", "show", "--page", pageId, "--json"], true);
    if (afterInfo?.result?.tab?.url) finalUrl = afterInfo.result.tab.url;
  } catch {
    // non-fatal
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        pageId,
        newTab: createdNewTab || forceNewTab,
        reusedTab: !createdNewTab,
        mode,
        requireMcp,
        mcpChipVerified,
        inputMethod,
        threadUrl,
        url: finalUrl,
        inputRef,
        sendRef: sendRef ?? "Enter",
      },
      null,
      2
    )
  );
}

function isCliEntry() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  main();
}

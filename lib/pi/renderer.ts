import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeHtml } from "../core/html.ts";
import { markdownToTelegramHtml } from "../core/markdown.ts";
import { richMarkdownForTables } from "../core/rich-message.ts";
import { heldBackBy } from "../core/telegram-api.ts";
import type { TelegramConfig, TelegramRenderLevel, TelegramTransport, TelegramTurn } from "../core/types.ts";
import type { SecretStore } from "./tui/secrets.ts";
import { RENDER_LEVELS } from "../core/types.ts";
import { log } from "../core/logger.ts";

const renderLog = log.child("renderer");

type AnyMessage = {
  role?: string;
  content?: unknown;
  errorMessage?: string;
  usage?: { cost?: { total?: number }; totalTokens?: number };
  model?: string;
  provider?: string;
};

const EDIT_LIMIT = 3500;
// Telegram gets each reply's final answer whole, nothing while text streams and
// no merged "process" message (thinking, tool calls). Tool failures (brief) and
// tool results (full) are still sent on their own. Telegram's typing action
// shows Pi is working.

/** The text of an assistant message; thinking and tool calls are not shown. */
export function contentToRenderParts(content: unknown): { body: string } {
  if (typeof content === "string") return { body: content };
  if (!Array.isArray(content)) return { body: "" };
  const body: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, any>;
    if (p.type === "text") body.push(String(p.text ?? ""));
  }
  // Multiple text parts (common when a turn interleaves text around tool calls)
  // are separated by a blank line so paragraphs don't run together on mobile.
  return { body: body.filter(Boolean).join("\n\n") };
}

export function contentImages(content: unknown): Array<{ data: string; mimeType?: string }> {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const p = part as Record<string, any>;
    return p.type === "image" && typeof p.data === "string"
      ? [{ data: p.data, mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined }]
      : [];
  });
}

/**
 * Extract renderable text + image parts from a tool result. Tools return
 * `{ content: (TextContent | ImageContent)[], details }`; we surface the
 * actual output text (rendered as markdown) and any images, instead of the
 * truncated JSON blob the previous `full` mode emitted.
 *
 * @internal Exported for tests; not part of the public module API.
 */
export function extractToolResultParts(result: unknown): {
  body: string;
  images: Array<{ data: string; mimeType?: string }>;
} {
  const content = (result as Record<string, any> | null | undefined)?.content;
  const images = contentImages(content);
  const body: string[] = [];
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        body.push(part.text);
      }
    }
  } else if (typeof result === "string") {
    body.push(result);
  }
  return { body: body.filter(Boolean).join("\n\n"), images };
}

function stringifyShort(value: unknown, max = 900): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value, null, 2); }
    catch { text = String(value); }
  }
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

// ── Oversized code block → file attachment (C1) ─────────────────────────────
// A single fenced code block that won't fit in one Telegram message is sent
// as a downloadable document instead of being split across many <pre> chunks
// (which are painful to read on mobile). The fence is replaced in-body by a
// short notice so the assistant's prose still reads coherently.

const OVERSIZED_CODE_BYTES = 4000;

const LANG_EXT: Record<string, string> = {
  ts: ".ts", tsx: ".tsx", js: ".js", jsx: ".jsx", mjs: ".mjs", cjs: ".cjs",
  py: ".py", python: ".py", rb: ".rb", ruby: ".rb", go: ".go", rs: ".rs", rust: ".rs", java: ".java", kt: ".kt", kotlin: ".kt",
  c: ".c", h: ".h", cpp: ".cpp", cc: ".cc", hpp: ".hpp", cs: ".cs", php: ".php",
  swift: ".swift", sh: ".sh", bash: ".sh", zsh: ".sh", fish: ".sh", ps1: ".ps1",
  sql: ".sql", json: ".json", yml: ".yml", yaml: ".yaml", toml: ".toml",
  xml: ".xml", html: ".html", htm: ".html", css: ".css", scss: ".scss",
  md: ".md", markdown: ".md", txt: ".txt", text: ".txt", dockerfile: "Dockerfile",
  makefile: "Makefile", graphql: ".graphql", lua: ".lua", r: ".r", dart: ".dart",
  scala: ".scala", clj: ".clj", ex: ".ex", exs: ".exs", erl: ".erl", vim: ".vim",
};

function langToExt(lang: string): string {
  const key = (lang || "").trim().toLowerCase();
  return LANG_EXT[key] ?? ".txt";
}

/**
 * Pull fenced code blocks > OVERSIZED_CODE_BYTES out of the markdown body,
 * replacing each with a one-line notice. Returns the trimmed body and the
 * extracted blocks (lang + raw content) for file attachment.
 *
 * @internal Exported for tests; not part of the public module API.
 */
export function extractOversizedCodeBlocks(body: string): {
  body: string;
  blocks: Array<{ lang: string; content: string; fileName: string }>;
} {
  const blocks: Array<{ lang: string; content: string; fileName: string }> = [];
  const stripped = body.replace(/```([^\n]*)\n([\s\S]*?)\n```/g, (m, langRaw, content) => {
    const lang = String(langRaw || "").trim();
    const code = String(content);
    if (Buffer.byteLength(code, "utf8") <= OVERSIZED_CODE_BYTES) return m;
    const idx = blocks.length + 1;
    const fileName = `code-${idx}${langToExt(lang)}`;
    blocks.push({ lang, content: code, fileName });
    const lines = code.split("\n").length;
    return `\n\n📎 \`${lang || "code"} block (${lines} lines) — attached: ${fileName}\`\n\n`;
  });
  return { body: stripped, blocks };
}

async function writeTempCodeFile(fileName: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-tg-code-"));
  const filePath = join(dir, fileName);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

function renderLevel(config: TelegramConfig, key: "tool" | "thinking"): TelegramRenderLevel {
  const value = config[key];
  return (RENDER_LEVELS as readonly string[]).includes(value ?? "") ? value! : "brief";
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
}

function shortenSummary(text: string, max: number): string {
  if (!text || text === "{}") return "";
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function summarizeToolArgs(toolName: string, args: unknown, max = 96): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  let text = "";

  if (toolName === "edit" && typeof a.path === "string") text = a.path;
  else if (toolName === "read" && typeof a.path === "string") {
    text = a.path;
    const offset = typeof a.offset === "number" ? a.offset : undefined;
    const limit = typeof a.limit === "number" ? a.limit : undefined;
    if (offset !== undefined || limit !== undefined) {
      const start = offset ?? 1;
      const end = limit !== undefined ? start + limit - 1 : "";
      text += `:${start}${end ? `-${end}` : ""}`;
    }
  } else if (toolName === "bash" && typeof a.command === "string") text = firstLine(a.command);
  else if (typeof a.path === "string") text = a.path;
  else if (typeof a.url === "string") text = a.url;
  else if (Array.isArray(a.paths)) text = a.paths.map(String).join(", ");
  else if (typeof a.file === "string") text = a.file;
  else if (typeof a.query === "string") text = a.query;
  else text = stringifyShort(args, max);

  return shortenSummary(text, max);
}

function summarizeFailureText(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (lines.length === 0) return "";
  const diagnostic = [...lines].reverse().find((line) => /\b(aborted|cancelled|canceled|failed|error)\b/i.test(line));
  return diagnostic ?? lines[0];
}

function summarizeToolResult(result: unknown, max = 96): string {
  if (typeof result === "string") return shortenSummary(summarizeFailureText(result.trim()), max);
  if (!result || typeof result !== "object") return stringifyShort(result, max);
  const r = result as Record<string, unknown>;
  const candidates = [r.errorMessage, r.message, r.error, r.stderr, r.stdout, r.text, r.output, r.result];
  const found = candidates.find((value) => typeof value === "string" && value.trim());
  if (typeof found === "string") return shortenSummary(summarizeFailureText(found), max);

  const parts = extractToolResultParts(result);
  if (parts.body.trim()) return shortenSummary(summarizeFailureText(parts.body), max);

  return shortenSummary(stringifyShort(result, max), max);
}

export function formatToolFailureBrief(toolName: string, result: unknown, args?: unknown): string {
  const argSummary = summarizeToolArgs(toolName, args, 72);
  const resultSummary = summarizeToolResult(result, 72);
  const summary = argSummary && resultSummary
    ? `${argSummary} — ${resultSummary}`
    : argSummary || resultSummary;
  return summary ? `❌ ${toolName}: ${summary}` : `❌ ${toolName}`;
}

export function registerTelegramRenderer(
  pi: ExtensionAPI,
  deps: {
    getConfig: () => TelegramConfig;
    transport: TelegramTransport;
    getActiveTurn: (chatId?: number, messageThreadId?: number) => TelegramTurn | undefined;
    hasActiveTurns?: () => boolean;
    /** Capture output ownership across queued streaming edits and route changes. */
    getSendLease?: () => unknown;
    getSession?: () => { isStreaming: boolean; extensionRunner: { createCommandContext(): unknown } } | undefined;
    /** Shared secret store, so assistant replies are redacted too (§4.7.4). */
    secrets?: SecretStore;
    /** The gateway: sends a final answer later that Telegram cannot take now. `isHolding`: some still wait there. */
    outbox?: { readonly isHolding: boolean; giveAnswer(markdown: string): void };
  },
): void {
  const toolArgs = new Map<string, unknown>();
  /** Send lease of each target's current reply, taken when its text first streams. */
  const replyLeases = new Map<string, unknown>();

  /** §4.7.4: replace this chat's tracked secrets before any escaping happens. */
  const redactFor = (turn: TelegramTurn | undefined, text: string): string => {
    if (!turn || !deps.secrets) return text;
    return deps.secrets.redact(`${turn.chatId}:${turn.messageThreadId ?? "main"}`, text);
  };

  // ── Workflow / subagent rendering filter ────────────────────────────────
  // The TUI never shows subagent turns as part of the main conversation —
  // workflow progress lives in its own panel. Mirror that in Telegram:
  // while an agent-spawning tool (subagent/workflow/…) executes, and while
  // background agents keep the session streaming with the main loop idle,
  // suppress their events. The main turn's own messages before/after the
  // workflow window render normally. "full" restores the legacy behavior.
  const AGENT_SPAWNING_TOOLS = new Set([
    "subagent",
    "workflow",
    "workflow_control",
    "subagent_wait",
    "subagent_supervisor",
    "intercom",
  ]);
  let spawningToolDepth = 0;
  let workflowNoticeSent = false;

  const isBackgroundAgentActivity = (): boolean => {
    if (spawningToolDepth > 0) return true;
    const session = deps.getSession?.();
    if (!session || !session.isStreaming) return false;
    try {
      const ctx = session.extensionRunner.createCommandContext();
      const idleFn = typeof (ctx as any).isIdle === "function" ? (ctx as any).isIdle : undefined;
      return idleFn ? idleFn.call(ctx) === true : false;
    } catch {
      return false;
    }
  };

  const maybeSendWorkflowNotice = async () => {
    if (workflowNoticeSent) return;
    workflowNoticeSent = true;
    // A persistent line per workflow window.
    await sendNewToEventTarget("🤖 <b>Workflow running…</b>");
  };

  const onSpawningWindowClosed = () => {
    workflowNoticeSent = false;
  };

  const defaultChats = () => {
    if (deps.hasActiveTurns?.()) return [];
    const cfg = deps.getConfig();
    return cfg.botToken && cfg.activeChatId !== undefined ? [cfg.activeChatId] : [];
  };

  const eventChatIds = () => {
    const turn = deps.getActiveTurn();
    return turn ? [turn.chatId] : defaultChats();
  };

  const eventTargetKey = () => {
    const turn = deps.getActiveTurn();
    if (turn) return `chat:${turn.chatId}:${turn.messageThreadId ?? "main"}`;
    const chatIds = defaultChats();
    return chatIds.length === 0 ? undefined : `default:${chatIds.join(",")}`;
  };

  const sendDefault = async (html: string, richMarkdown?: string) => {
    const chatIds = defaultChats();
    if (chatIds.length === 0) return [];
    return [await deps.transport.sendText(chatIds[0], html, undefined, undefined, richMarkdown)];
  };

  const sendNewToEventTarget = async (html: string) => {
    const turn = deps.getActiveTurn();
    if (turn) return [await deps.transport.sendText(turn.chatId, html, turn.messageThreadId, turn.sourceMessageId)];
    return sendDefault(html);
  };

  const sendToTurn = async (html: string, options: { final?: boolean; richMarkdown?: string } = {}) => {
    const richMarkdown = options.richMarkdown;
    const turn = deps.getActiveTurn();
    if (!turn) {
      await sendDefault(html, richMarkdown);
      return;
    }
    if (turn.replaceMessageId === undefined) {
      await deps.transport.sendText(turn.chatId, html, turn.messageThreadId, turn.sourceMessageId, richMarkdown);
      return;
    }
    // The placeholder cannot hold an HTML answer that large, but one Rich
    // Message can (up to ~30k), so a table answer still lands in place.
    if (options.final && !richMarkdown && Buffer.byteLength(html, "utf8") > EDIT_LIMIT) {
      await deps.transport.editText(turn.chatId, turn.replaceMessageId, "🤖 <b>Assistant</b>\n\nFinal answer follows in separate message(s).").catch(renderLog.swallow("warn", "editText final-answer pointer failed", { chatId: turn.chatId, messageId: turn.replaceMessageId }));
      turn.replaceMessageId = undefined;
      await deps.transport.sendText(turn.chatId, html, turn.messageThreadId, turn.sourceMessageId, richMarkdown);
      return;
    }
    try {
      await deps.transport.editText(turn.chatId, turn.replaceMessageId, html, richMarkdown);
    } catch (err) {
      // Edit failed (message deleted / too many edits). Fall back to a new message.
      renderLog.debug("editText failed; falling back to sendText", { chatId: turn.chatId, messageId: turn.replaceMessageId, err });
      turn.replaceMessageId = undefined;
      await deps.transport.sendText(turn.chatId, html, turn.messageThreadId, turn.sourceMessageId, richMarkdown);
    }
  };

  pi.on("agent_start", async () => {
    try {
    toolArgs.clear();
    workflowNoticeSent = false;
    const turn = deps.getActiveTurn();
    if (!turn) return;
    if (turn.replaceMessageId !== undefined) await deps.transport.editText(turn.chatId, turn.replaceMessageId, "🤖 <b>Working…</b>");
    } catch (err) { renderLog.warn("render status-clear handler failed", { err }); }
  });

  pi.on("tool_execution_start", async (event) => {
    try {
    // Agent-spawning tools: their execution window belongs to subagent
    // activity, not to the main conversation. Suppress the call itself and
    // everything nested inside it (TUI parity: workflow lives in its panel).
    if (AGENT_SPAWNING_TOOLS.has(event.toolName)) {
      spawningToolDepth += 1;
      workflowNoticeSent = false;
      await maybeSendWorkflowNotice();
      return;
    }
    if (isBackgroundAgentActivity()) {
      await maybeSendWorkflowNotice();
      return;
    }
    // Remembered for the failure/result message at tool_execution_end.
    if (renderLevel(deps.getConfig(), "tool") === "hidden") return;
    toolArgs.set(event.toolCallId, event.args);
    } catch (err) { renderLog.warn("render tool_execution_start handler failed", { err }); }
  });

  pi.on("tool_execution_end", async (event) => {
    try {
    if (AGENT_SPAWNING_TOOLS.has(event.toolName)) {
      spawningToolDepth = Math.max(0, spawningToolDepth - 1);
      if (spawningToolDepth === 0) onSpawningWindowClosed();
      return;
    }
    if (isBackgroundAgentActivity()) {
      await maybeSendWorkflowNotice();
      return;
    }
    const level = renderLevel(deps.getConfig(), "tool");
    const args = toolArgs.get(event.toolCallId);
    toolArgs.delete(event.toolCallId);
    if (level === "hidden") return;
    const status = event.isError ? "❌ Tool failed" : "✅ Tool finished";
    if (level === "brief") {
      if (!event.isError) return;
      // Failures remain visible as a standalone message.
      const failure = redactFor(deps.getActiveTurn(), formatToolFailureBrief(event.toolName, event.result, args));
      await sendNewToEventTarget(escapeHtml(failure));
      return;
    }
    // full mode: render the tool's actual output (text + images) as a
    // persistent new message, so users who opt into `full` see complete
    // content instead of a truncated JSON blob. Tool results are excluded
    // from the "never fold" rule, so long ones use an expandable blockquote.
    const parts = extractToolResultParts(event.result);
    const header = `${event.isError ? "❌" : "✅"} <b>${escapeHtml(event.toolName)}</b>`;
    if (parts.body.trim()) {
      const rendered = markdownToTelegramHtml(redactFor(deps.getActiveTurn(), parts.body));
      const expandable = rendered.length > 600 || rendered.split("\n").length > 8;
      const tag = expandable ? "<blockquote expandable>" : "<blockquote>";
      await sendNewToEventTarget(`${tag}${header}\n${rendered}</blockquote>`);
    } else {
      await sendNewToEventTarget(escapeHtml(redactFor(deps.getActiveTurn(), `${status}: ${event.toolName}`)));
    }
    const eventTurn = deps.getActiveTurn();
    for (const image of parts.images) {
      for (const chatId of eventChatIds()) {
        await deps.transport.sendChatAction(chatId, "upload_photo", eventTurn?.messageThreadId);
        await deps.transport.sendPhoto(chatId, image.data, "image", false, undefined, eventTurn?.messageThreadId, eventTurn?.sourceMessageId).catch(renderLog.swallow("warn", "sendPhoto failed", { chatId }));
      }
    }
    } catch (err) { renderLog.warn("tool-result image upload failed", { err }); }
  });

  // A reply is pinned to the send lease current when it starts, so a session
  // switch cannot move its final answer, even one with no streamed text.
  pi.on("message_start", event => {
    if (event.message.role !== "assistant" || isBackgroundAgentActivity()) return;
    const key = eventTargetKey();
    if (!key) return;
    replyLeases.delete(key);
    const chatId = deps.getActiveTurn()?.chatId ?? defaultChats()[0];
    const lease = deps.getSendLease?.();
    if (chatId !== undefined && (!deps.getSendLease || lease !== undefined)) replyLeases.set(key, lease);
  });

  // Nothing is sent while text streams. If no lease was available at the start,
  // the first streamed text pins it instead.
  pi.on("message_update", (event) => {
    if (event.message.role !== "assistant" || isBackgroundAgentActivity()) return;
    const key = eventTargetKey();
    const chatId = deps.getActiveTurn()?.chatId ?? defaultChats()[0];
    if (!key || chatId === undefined || replyLeases.has(key)) return;
    const lease = deps.getSendLease?.();
    if (deps.getSendLease && lease === undefined) return;
    if (!contentToRenderParts(event.message.content).body.trim()) return;
    replyLeases.set(key, lease);
  });

  pi.on("message_end", async (event) => {
    try {
    const message = event.message as AnyMessage;
    if (message.role !== "assistant") return;
    // Subagent turns emit assistant messages in the same session stream.
    // The TUI never shows them as conversation — suppress them while agent
    // activity is in flight and the main loop is idle.
    if (isBackgroundAgentActivity()) {
      await maybeSendWorkflowNotice();
      return;
    }
    const leaseKey = eventTargetKey();
    const pinned = leaseKey !== undefined && replyLeases.has(leaseKey);
    const lease = pinned ? replyLeases.get(leaseKey) : undefined;
    if (leaseKey) replyLeases.delete(leaseKey);
    if (pinned && deps.getSendLease && lease !== deps.getSendLease()) return;
    // A reply that also calls tools is an intermediate step, not an answer.
    const isProcessStep = Array.isArray(message.content)
      && message.content.some((p) => (p as { type?: string } | null)?.type === "toolCall");
    if (isProcessStep) return;
    const rendered = contentToRenderParts(message.content);
    // Redact the whole reply (prose *and* the oversized code blocks pulled out
    // of it below) before it is converted to HTML or sent as Markdown (§4.7.4).
    const rawBody = redactFor(deps.getActiveTurn(), rendered.body || message.errorMessage || "");
    // Pull oversized code blocks out of the body before rendering: they'd
    // otherwise be split across many <pre> messages (painful on mobile). They
    // are sent as downloadable files after the body.
    const { body, blocks: codeFiles } = extractOversizedCodeBlocks(rawBody);
    const images = contentImages(message.content);

    const hasBody = body.trim().length > 0;
    if (hasBody) {
      // A Markdown table cannot be expressed in Telegram's HTML mode, so the
      // renderer would have to fake one (card / box-drawing / transposed). When
      // the answer contains a real GFM table, prefer a Rich Message: Telegram
      // renders it as a native bordered table. Non-qualifying answers — and any
      // server without Rich Message support — keep the HTML path untouched.
      const richMarkdown = richMarkdownForTables(body);
      const html = markdownToTelegramHtml(body);
      let isLater = deps.outbox?.isHolding === true; // behind those, to keep the topic's order
      if (!isLater) await sendToTurn(html, { final: true, richMarkdown }).catch(err => {
        if (!deps.outbox || !heldBackBy(err)) throw err;
        renderLog.info("the gateway sends this answer later", { err });
        isLater = true;
      });
      if (isLater) {
        deps.outbox!.giveAnswer(rawBody);
        codeFiles.length = 0; // in there
      }
    }

    const turn = deps.getActiveTurn();
    if (codeFiles.length > 0) {
      const chatIds = turn ? [turn.chatId] : defaultChats();
      for (const chatId of chatIds) {
        for (const block of codeFiles) {
          const filePath = await writeTempCodeFile(block.fileName, block.content).catch(renderLog.swallow("warn", "writeTempCodeFile failed", { fileName: block.fileName }));
          if (!filePath) continue;
          await deps.transport.sendChatAction(chatId, "upload_document", turn?.messageThreadId);
          const lines = block.content.split("\n").length;
          const caption = `📎 ${block.lang || "code"} block (${lines} lines)`;
          await deps.transport.sendDocument(chatId, filePath, caption, undefined, turn?.messageThreadId, turn?.sourceMessageId).catch(renderLog.swallow("warn", "sendDocument code block failed", { chatId, fileName: block.fileName }));
          await rm(filePath, { force: true }).catch(renderLog.swallow("debug", "rm temp code file failed", { filePath }));
        }
      }
    }
    for (const image of images) {
      const chatIds = turn ? [turn.chatId] : defaultChats();
      for (const chatId of chatIds) {
        await deps.transport.sendChatAction(chatId, "upload_photo", turn?.messageThreadId);
        await deps.transport.sendPhoto(chatId, image.data, "image", false, undefined, turn?.messageThreadId, turn?.sourceMessageId).catch(() => deps.transport.sendText(chatId, "[image output could not be sent]", turn?.messageThreadId, turn?.sourceMessageId));
      }
    }
    if (!hasBody && turn?.replaceMessageId !== undefined && images.length > 0) {
      const noun = `${images.length} image${images.length === 1 ? "" : "s"}`;
      await deps.transport.editText(turn.chatId, turn.replaceMessageId, `✅ <b>Output sent.</b>\n${noun}`);
      turn.replaceMessageId = undefined;
    }
    } catch (err) { renderLog.warn("render assistant_message handler failed", { err }); }
  });

}

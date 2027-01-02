import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { DIALOG_CALLBACK_PREFIX, MENU_ALL_CALLBACK_PREFIX, decodeDialogCallback, decodeMoreCallback, decodeRunCallback, decodeUiCallback, encodeMoreCallback, encodeRunCallback } from "../core/callback-protocol.ts";
import { parseLeadingCommand, normalizeLeadingCommand } from "../core/command-parser.ts";
import type {
  TelegramButton,
  TelegramCallbackQuery,
  TelegramConfig,
  TelegramDocument,
  TelegramMessage,
  TelegramPhotoSize,
  TelegramTransport,
  TelegramTurn,
} from "../core/types.ts";
import type { CapturedAgentSession } from "./captured-session.ts";
import type { TelegramUiRuntime } from "./telegram-ui.ts";
import type { TuiBridgeAdapter } from "./tui-bridge.ts";
import { tuiBridge as defaultTuiBridge, hostOwnsPrompts } from "./tui-bridge.ts";
import { escapeHtml } from "../core/html.ts";
import { recordCommandUsage } from "../core/command-usage.ts";
import { getTelegramMenuOverflow, piBuiltinCommand, COMMAND_MENU_BUTTON, TELEGRAM_BLOCKED_COMMANDS } from "./menu-commands.ts";
import { log } from "../core/logger.ts";
import { commandErrorMessage, getRunnerMode, restoreRunnerUiContext, setRunnerUiContext, TELEGRAM_EXTENSION_MODE } from "./pi-compat.ts";
import { getSessionGap as readSessionGap, isOmpHost } from "./session-capture.ts";
import { getCurrentTelegramTurn, runWithTelegramTurn } from "../core/turn-context.ts";
import { OriginTracker } from "./tui/origin.ts";
import { FocusTracker } from "./tui/focus.ts";
import { OutputCapture } from "./tui/output.ts";
import { CommandGateway } from "./tui/gateway.ts";
import { DialogBroker } from "./tui/broker.ts";
import { forumCommandPolicy, isCredentialDialog } from "./forum-policy.ts";
import { SecretStore } from "./tui/secrets.ts";
import { readEditorText as readHostEditorText, writeEditorText as writeHostEditorText } from "./tui/host.ts";
import type { DialogSession } from "./tui/model.ts";

const ctrlLog = log.child("controller");

/** Callbacks from the removed screen-mirror keyboards: answered as expired and
 * never injected (§0.1 #4). Exported so the regression test shares one source. */
export const EXPIRED_TUI_CALLBACK_PREFIX = "tgplus:tui:";

export type TelegramController = {
  handleMessage(message: TelegramMessage): Promise<void>;
  handleCallbackQuery(query: TelegramCallbackQuery): Promise<void>;
  /** Dispatch a named command from an inline menu (e.g. /tg → Commands). */
  runCommand(name: string, args: string, chatId: number, messageThreadId?: number, sourceMessageId?: number): Promise<void>;
  dispose(): void;
};

/**
 * The notice for a message that arrived while a terminal dialog owns the keyboard
 * (§4.2, decision 54): the `!` shell route and plain text must say the same thing, so the
 * wording lives here once - with the dialog's title when the model has one.
 */
function dialogBusyNotice(session: DialogSession): string {
  const model = session.model;
  const title = "title" in model ? model.title : undefined;
  return `A dialog is waiting in the terminal${title ? ` (${title})` : ""}. Answer it with the buttons, or send /stop to cancel.`;
}

function getIncomingDocumentName(document?: TelegramDocument): string {
  if (!document) return "file";
  return document.file_name || `${document.file_id}`;
}

type IncomingMediaSummaryEntry = {
  type: string;
  fileId: string;
  fileName?: string;
};

function extractTelegramMediaEntries(message: TelegramMessage): IncomingMediaSummaryEntry[] {
  const entries: IncomingMediaSummaryEntry[] = [];
  if (message.photo && message.photo.length > 0) {
    const bestPhoto = [...message.photo].reduce<TelegramPhotoSize>((best, current) => {
      const bestSize = best.file_size ?? -1;
      const currentSize = current.file_size ?? -1;
      return currentSize > bestSize ? current : best;
    }, message.photo[0]);
    entries.push({ type: "photo", fileId: bestPhoto.file_id, fileName: undefined });
  }

  const documentAttachments: Array<{ type: string; document?: TelegramDocument }> = [];
  if (message.document) documentAttachments.push({ type: "document", document: message.document });
  if (message.video) documentAttachments.push({ type: "video", document: message.video });
  if (message.audio) documentAttachments.push({ type: "audio", document: message.audio });
  if (message.voice) documentAttachments.push({ type: "voice", document: message.voice });
  if (message.animation) documentAttachments.push({ type: "animation", document: message.animation });
  if (message.sticker) documentAttachments.push({ type: "sticker", document: message.sticker });
  for (const attachment of documentAttachments) {
    if (!attachment.document) continue;
    entries.push({
      type: attachment.type,
      fileId: attachment.document.file_id,
      fileName: attachment.document.file_name,
    });
  }

  return entries;
}

function buildTelegramIncomingMediaSummary(message: TelegramMessage, title = "[telegram attachment]"): string {
  const parts: string[] = [];
  if (message.photo && message.photo.length > 0) {
    parts.push("- photo");
  }
  const entries: Array<{ type: string; document?: TelegramDocument }> = [];
  if (message.document) entries.push({ type: "document", document: message.document });
  if (message.video) entries.push({ type: "video", document: message.video });
  if (message.audio) entries.push({ type: "audio", document: message.audio });
  if (message.voice) entries.push({ type: "voice", document: message.voice });
  if (message.animation) entries.push({ type: "animation", document: message.animation });
  if (message.sticker) entries.push({ type: "sticker", document: message.sticker });
  for (const attachment of entries) {
    if (!attachment.document) continue;
    parts.push(`- ${attachment.type}: ${getIncomingDocumentName(attachment.document)}`);
  }
  return parts.length ? `${title}\n${parts.join("\n")}` : "";
}

const QUOTED_TEXT_LIMIT = 1800;

function truncateQuotedText(text: string, max = QUOTED_TEXT_LIMIT): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function formatTelegramSender(from: TelegramMessage["from"]): string | undefined {
  if (!from) return undefined;
  const parts: string[] = [];
  if (from.username) parts.push(`@${from.username}`);
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  if (displayName) parts.push(displayName);
  if (from.id !== undefined) parts.push(`id:${from.id}`);
  if (from.is_bot) parts.push("bot");
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function buildTelegramQuotedMessageBlock(message: TelegramMessage | undefined): string {
  if (!message) return "";
  const lines = ["[telegram quoted message]", `message_id: ${message.message_id}`];
  const sender = formatTelegramSender(message.from);
  if (sender) lines.push(`from: ${sender}`);
  const text = message.text ?? message.caption;
  if (text?.trim()) {
    lines.push(message.caption !== undefined ? "caption:" : "text:");
    lines.push(truncateQuotedText(text.trim()));
  }
  const media = buildTelegramIncomingMediaSummary(message, "[telegram quoted attachment]");
  if (media) lines.push(media);
  if (lines.length === 2) lines.push("content: unavailable from Telegram update");
  return lines.join("\n");
}

function buildTelegramTextQuoteBlock(message: TelegramMessage): string {
  const quote = message.quote ?? message.text_quote ?? message.external_reply?.quote;
  if (!quote) return "";
  const text = quote.text?.trim();
  if (!text) return "";
  const lines = ["[telegram quoted text]", "text:", truncateQuotedText(text)];
  if (quote.position !== undefined) lines.push(`position: ${quote.position}`);
  if (quote.is_manual !== undefined) lines.push(`manual: ${quote.is_manual}`);
  return lines.join("\n");
}

function buildTelegramExternalReplyBlock(message: TelegramMessage): string {
  const external = message.external_reply;
  if (!external) return "";
  const lines = ["[telegram external reply]"];
  if (external.message_id !== undefined) lines.push(`message_id: ${external.message_id}`);
  if (external.chat) {
    const chat = external.chat;
    const chatParts = [
      chat.username ? `@${chat.username}` : undefined,
      chat.title,
      chat.type,
      chat.id !== undefined ? `id:${chat.id}` : undefined,
    ].filter(Boolean);
    if (chatParts.length > 0) lines.push(`chat: ${chatParts.join(" ")}`);
  }
  if (external.origin !== undefined) {
    try { lines.push(`origin: ${JSON.stringify(external.origin)}`); }
    catch { lines.push(`origin: ${String(external.origin)}`); }
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

// Bot notices that carried an older version's input-area command keyboard. In groups the client
// auto-replies to such a message when a stale button is tapped, so that reply is not a user quote.
function isKeyboardNoticeReply(reply: TelegramMessage | undefined): boolean {
  if (!reply?.from?.is_bot) return false;
  const text = reply.text ?? "";
  return /^— 会话 \S+ 已接入 —/.test(text) || text.startsWith("命令按钮已更新");
}

function buildTelegramReplyContextBlock(message: TelegramMessage): string {
  // In forum topics Telegram sets reply_to_message to the topic-creation message
  // (id === message_thread_id) on every plain message; that is not a user quote.
  const reply = message.reply_to_message;
  const implicitTopicReply = reply !== undefined && message.message_thread_id !== undefined
    && reply.message_id === message.message_thread_id;
  return [
    buildTelegramQuotedMessageBlock(implicitTopicReply || isKeyboardNoticeReply(reply) ? undefined : reply),
    buildTelegramTextQuoteBlock(message),
    buildTelegramExternalReplyBlock(message),
  ].filter(Boolean).join("\n\n");
}

function logTelegramReplyContext(message: TelegramMessage): void {
  const quote = message.quote ?? message.text_quote ?? message.external_reply?.quote;
  ctrlLog.debug("incoming telegram reply context", {
    messageId: message.message_id,
    hasReplyToMessage: !!message.reply_to_message,
    replyToMessageId: message.reply_to_message?.message_id,
    replyHasText: !!message.reply_to_message?.text,
    replyHasCaption: !!message.reply_to_message?.caption,
    replyHasMedia: !!buildTelegramIncomingMediaSummary(message.reply_to_message ?? ({} as TelegramMessage)),
    hasQuote: !!quote,
    quoteTextLength: quote?.text?.length ?? 0,
    hasExternalReply: !!message.external_reply,
  });
}

// One line per attachment for the model: only the local path, plus the original
// file name when the sanitized saved name may have lost it. No Telegram file IDs.
function formatSavedIncomingAttachmentLine(kind: string, fileName: string | undefined, path: string): string {
  return fileName ? `- ${kind}: ${fileName} => ${path}` : `- ${kind}: ${path}`;
}

function formatIncomingAttachmentErrorLine(kind: string, fileName: string | undefined, reason: string): string {
  return `- ${kind}${fileName ? `: ${fileName}` : ""}: 保存失败（${reason}）`;
}

/** Only failures are reported back to Telegram; a successful save needs no receipt. */
function formatIncomingAttachmentFailureNotice(lines: string[]): string {
  return lines.length === 0 ? "" : `⚠️ 附件未保存：\n${lines.join("\n")}`;
}


export type TelegramCommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;


type TelegramUiStackEntry = {
  turn: TelegramTurn;
  ui: ExtensionUIContext;
  routedUi: ExtensionUIContext;
};

type TelegramUiStackState = {
  baseUi: unknown;
  baseMode: string;
  entries: TelegramUiStackEntry[];
  /** Single installed UI that dispatches per Telegram turn (see createDispatchTelegramUi). */
  dispatchUi?: ExtensionUIContext;
};

const telegramUiStacks = new WeakMap<object, TelegramUiStackState>();

function isSameTelegramTurnTarget(currentTurn: TelegramTurn | undefined, turn: TelegramTurn): boolean {
  return currentTurn?.chatId === turn.chatId
    && currentTurn.messageThreadId === turn.messageThreadId
    && currentTurn.sourceMessageId === turn.sourceMessageId;
}

function createRoutedTelegramUi(baseUi: unknown, telegramUi: ExtensionUIContext, turn: TelegramTurn): ExtensionUIContext {
  const getTarget = () => {
    const currentTurn = getCurrentTelegramTurn();
    return (isSameTelegramTurnTarget(currentTurn, turn) ? telegramUi : baseUi) as object | undefined;
  };
  return new Proxy({}, {
    get(_target, prop, receiver) {
      if (prop === "__piTelegramPlusRoutedUi") return true;
      // Lets the focus tracker reach the host context underneath: entry hooks must
      // land on the real object even while a Telegram swap is installed.
      if (prop === "__piTelegramPlusRoutedBaseUi") return baseUi;
      const target = getTarget();
      const value = Reflect.get(target ?? {}, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(_target, prop, value, receiver) {
      const target = getTarget();
      return Reflect.set(target ?? {}, prop, value, receiver);
    },
    has(_target, prop) {
      const target = getTarget();
      return prop in (target ?? {});
    },
    // Support object spread ({ ...ui }) without dropping dynamically routed properties.
    ownKeys(_target) {
      const target = getTarget();
      return Reflect.ownKeys(target ?? {});
    },
    getOwnPropertyDescriptor(_target, prop) {
      const target = getTarget();
      const desc = Reflect.getOwnPropertyDescriptor(target ?? {}, prop);
      if (!desc) return undefined;
      return {
        ...desc,
        configurable: true,
      };
    },
  }) as ExtensionUIContext;
}

/**
 * The single UI installed on the runner while any Telegram command is live.
 * Every member access resolves the caller's Telegram turn from AsyncLocalStorage
 * and forwards to that turn's routed UI; calls with no Telegram turn (a local
 * terminal turn, a timer outside any command) go to the host's original UI.
 * The routed-UI unwrap contract is kept so the focus tracker still reaches the
 * real host context underneath.
 */
function createDispatchTelegramUi(state: TelegramUiStackState): ExtensionUIContext {
  const getTarget = (): object => {
    const turn = getCurrentTelegramTurn();
    return ((turn && routedUiByTurn.get(turn)) ?? state.baseUi) as object;
  };
  return new Proxy({}, {
    get(_target, prop, receiver) {
      if (prop === "__piTelegramPlusRoutedUi") return true;
      if (prop === "__piTelegramPlusRoutedBaseUi") return state.baseUi;
      const target = getTarget();
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(_target, prop, value, receiver) {
      return Reflect.set(getTarget(), prop, value, receiver);
    },
    has(_target, prop) {
      return prop in getTarget();
    },
    ownKeys() {
      return Reflect.ownKeys(getTarget());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(getTarget(), prop);
      if (!desc) return undefined;
      return { ...desc, configurable: true };
    },
  }) as ExtensionUIContext;
}

/**
 * Replace `ui` on an already-created context object. Interactive modals must
 * not mutate stateful getters, so the property is redefined in place instead of
 * spreading the context (some hosts expose `model` and friends as getters).
 */
function withUiContext<T extends object>(ctx: T, ui: ExtensionUIContext): T {
  try {
    return Object.defineProperty(ctx, "ui", {
      value: ui,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  } catch {
    // Some hosts hand out a context whose `ui` cannot be redefined. A read-through
    // proxy overrides just that member and leaves every other getter on the
    // original object intact.
    return new Proxy(ctx, {
      get: (target, property, receiver) =>
        property === "ui" ? ui : Reflect.get(target, property, receiver),
      has: (target, property) => property === "ui" || Reflect.has(target, property),
    }) as T;
  }
}

// Runners whose getUIContext()/createContext() consult the per-turn routed UIs.
// The patch is permanent per runner and falls back to the host UI when no
// Telegram turn is active, so it needs no uninstall.
const routedRunnerUiPatched = new WeakSet<object>();

/**
 * Route agent-, tool-, and hook-raised dialogs on hosts without a UI-context
 * setter (OMP). `getUIContext()` backs tool approvals and session-level
 * selects; `createContext()` backs extension hooks and extension tools.
 * Both read the private UI context directly, so overriding the instance
 * methods is the only public seam. Each call resolves the routed UI of the
 * CURRENT Telegram turn (AsyncLocalStorage), never the newest stack entry, so
 * a command that is still running keeps its own chat while another one is on
 * top; calls outside any Telegram turn fall through to the host UI, keeping
 * local TUI turns untouched.
 */
function installRoutedRunnerUi(runner: CapturedAgentSession["extensionRunner"]): void {
  if (routedRunnerUiPatched.has(runner)) return;
  routedRunnerUiPatched.add(runner);
  const originalGetUIContext = runner.getUIContext.bind(runner);
  const originalCreateContext = runner.createContext.bind(runner);
  const routedUiForCurrentTurn = (): ExtensionUIContext | undefined => {
    const turn = getCurrentTelegramTurn();
    return turn ? routedUiByTurn.get(turn) : undefined;
  };

  runner.getUIContext = () => routedUiForCurrentTurn() ?? originalGetUIContext();
  runner.createContext = (...args: Parameters<typeof originalCreateContext>) => {
    const ctx = originalCreateContext(...args);
    const routed = routedUiForCurrentTurn();
    return routed ? withUiContext(ctx, routed) : ctx;
  };
}

// Turn -> routed UI. Built-in tools get their context outside the runner
// methods, so the AsyncLocalStorage turn is the key that reaches them.
const routedUiByTurn = new WeakMap<TelegramTurn, ExtensionUIContext>();
const toolExecutePatched = new WeakSet<object>();
const toolSessionPatched = new WeakSet<object>();

/**
 * Built-in tools receive `ui` from OMP's private ToolContextStore, which is not
 * reachable from AgentSession. Wrap the two places it surfaces:
 * - the `ask` tool's execute context (agent loop -> ToolContextStore)
 * - ToolSession.getToolContext (eval preludes such as computer control)
 * While a Telegram turn is active the context's `ui` is replaced with the
 * routed UI; otherwise the original context is passed through untouched.
 */
function readAgentTools(session: CapturedAgentSession): readonly unknown[] {
  if (!("agent" in session)) return [];
  const agent = session.agent;
  if (!agent || typeof agent !== "object" || !("state" in agent)) return [];
  const state = agent.state;
  if (!state || typeof state !== "object" || !("tools" in state)) return [];
  return Array.isArray(state.tools) ? state.tools : [];
}

function installToolUiRouting(session: CapturedAgentSession): void {
  for (const raw of readAgentTools(session)) {
    if (!raw || typeof raw !== "object") continue;
    const name = "name" in raw ? raw.name : undefined;
    const execute = "execute" in raw ? raw.execute : undefined;
    if (name === "ask" && typeof execute === "function" && !toolExecutePatched.has(raw)) {
      const originalExecute = execute.bind(raw) as (...args: unknown[]) => unknown;
      try {
        Object.defineProperty(raw, "execute", {
          configurable: true,
          writable: true,
          value: (...args: unknown[]) => {
            const turn = getCurrentTelegramTurn();
            const routed = turn ? routedUiByTurn.get(turn) : undefined;
            if (!routed) return originalExecute(...args);
            // Hosts disagree on where the tool context sits in the execute
            // signature (pi: second argument; OMP's ask: fifth), so route every
            // argument that carries a UI context.
            const routedArgs = args.map((arg) => {
              if (!arg || typeof arg !== "object" || !("ui" in (arg as object))) return arg;
              try {
                return withUiContext(arg as Record<string, unknown>, routed);
              } catch {
                return arg;
              }
            });
            return originalExecute(...routedArgs);
          },
        });
        toolExecutePatched.add(raw);
      } catch {
        // Frozen/proxied tools keep the host UI.
      }
    }
    const toolSession = "session" in raw ? raw.session : undefined;
    if (!toolSession || typeof toolSession !== "object" || toolSessionPatched.has(toolSession)) continue;
    const getToolContext = "getToolContext" in toolSession ? toolSession.getToolContext : undefined;
    if (typeof getToolContext !== "function") continue;
    const originalGetToolContext = getToolContext.bind(toolSession) as () => unknown;
    try {
      Object.defineProperty(toolSession, "getToolContext", {
        configurable: true,
        writable: true,
        value: () => {
          const ctx = originalGetToolContext();
          const turn = getCurrentTelegramTurn();
          const routed = turn ? routedUiByTurn.get(turn) : undefined;
          return routed && ctx && typeof ctx === "object" ? withUiContext(ctx, routed) : ctx;
        },
      });
      toolSessionPatched.add(toolSession);
    } catch {
      // Non-writable ToolSession keeps eval preludes on the host UI.
    }
  }
}

/**
 * §4.9 host-prompt UI. Instead of answering prompts itself, it delegates every
 * call to the host UI (so the terminal draws the dialog) and keeps the plugin's
 * notify and plugin-only affordances pointed at this chat. Answers travel back
 * through the DialogBroker, which owns the keys once it can attribute the
 * dialog to a chat.
 */
function createHostPromptUi(baseUi: unknown, telegramUi: ExtensionUIContext): ExtensionUIContext {
  // Whether the UI underneath already delivers notifications to the Telegram chat.
  const baseReachesChat = (baseUi as Record<string, unknown> | undefined)?.__piTelegramPlusRoutedUi === true;
  return new Proxy({}, {
    get(_target, prop, receiver) {
      if (prop === "__piTelegramPlusRoutedUi") return true;
      if (prop === "__piTelegramPlusRoutedBaseUi") return baseUi;
      const target = baseUi ?? {};
      const value = Reflect.get(target as object, prop, receiver);
      if (typeof value !== "function") {
        // A plugin-only affordance - the nested `menu` keyboard the management screens
        // walk - has no host twin, so the plugin's own implementation keeps serving it
        // even while the host owns the prompts.
        const own = (telegramUi as unknown as Record<string, unknown>)[String(prop)];
        return typeof own === "function" ? own.bind(telegramUi) : value;
      }
      const name = String(prop);
      if (name === "notify") {
        // Notifications are not prompts: the terminal still prints them, and the chat keeps
        // receiving what it used to. When the base UI is already the plugin's routed context -
        // which is exactly what pi hands a command context - its own notify reaches this chat,
        // so copying it here would send the same line two or three times.
        if (baseReachesChat) return value.bind(target);
        return (...args: unknown[]) => {
          let result: unknown;
          try {
            result = (value as (...notifyArgs: unknown[]) => unknown).apply(target, args);
          } catch {
            // Host notification failures must not block the chat copy.
          }
          try {
            const chatNotify = (telegramUi as unknown as Record<string, unknown>).notify;
            if (typeof chatNotify === "function") (chatNotify as (...a: unknown[]) => unknown).apply(telegramUi, args);
          } catch {
            // Chat notification is best-effort.
          }
          return result;
        };
      }
      return value.bind(target);
    },
    has(_target, prop) {
      const target = baseUi ?? {};
      return prop === "__piTelegramPlusRoutedUi" || prop in (target as object);
    },
    ownKeys() {
      return Reflect.ownKeys((baseUi ?? {}) as object);
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor((baseUi ?? {}) as object, prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  }) as ExtensionUIContext;
}

function pushTelegramUiContext(
  runner: CapturedAgentSession["extensionRunner"],
  ui: ExtensionUIContext,
  turn: TelegramTurn,
  makeRouted: (baseUi: unknown, telegramUi: ExtensionUIContext, turn: TelegramTurn) => ExtensionUIContext = createRoutedTelegramUi,
): () => void {
  if (typeof runner.setUIContext !== "function") installRoutedRunnerUi(runner);
  let state = telegramUiStacks.get(runner as object);
  if (!state) {
    state = { baseUi: runner.getUIContext(), baseMode: getRunnerMode(runner as any), entries: [] };
    telegramUiStacks.set(runner as object, state);
  }
  // Every command's routed UI sits directly on the host UI. Chaining it onto
  // the previous entry's routed UI let a host-prompt UI fall through to ANOTHER
  // chat's routed UI (its notify reached chat A while B's command ran).
  const entry: TelegramUiStackEntry = {
    turn,
    ui,
    routedUi: makeRouted(state.baseUi, ui, turn),
  };
  state.entries.push(entry);
  routedUiByTurn.set(turn, entry.routedUi);
  // Install the dispatching UI once per stack, not once per command: it reads
  // the current Telegram turn on every property access and forwards to that
  // turn's routed UI (or the host UI when no turn is active). Re-setting the
  // runner UI on every push/pop is what sent A's still-running calls to B's UI.
  if (state.entries.length === 1) {
    state.dispatchUi = createDispatchTelegramUi(state);
    setRunnerUiContext(runner as any, state.dispatchUi, TELEGRAM_EXTENSION_MODE);
  }

  return () => {
    const current = telegramUiStacks.get(runner as object);
    if (!current) return;
    const idx = current.entries.indexOf(entry);
    if (idx === -1) return;
    current.entries.splice(idx, 1);
    if (routedUiByTurn.get(turn) === entry.routedUi) {
      const remaining = current.entries.findLast((candidate) => candidate.turn === turn);
      if (remaining) routedUiByTurn.set(turn, remaining.routedUi);
      else routedUiByTurn.delete(turn);
    }
    if (current.entries.length === 0) {
      restoreRunnerUiContext(runner as any, current.baseUi, current.baseMode);
      telegramUiStacks.delete(runner as object);
    }
  };
}

async function runWithTelegramUi<T>(deps: {
  session: CapturedAgentSession;
  ui: ExtensionUIContext;
  turn: TelegramTurn;
  run: () => Promise<T>;
  /**
   * Who answers the prompts raised inside `run` (§4.2.6 item 2):
   * - `"host"`: the host UI draws them, so the terminal can answer and the
   *   DialogBroker presents them here. Used whenever the broker is live, which
   *   is what keeps both ends able to answer one dialog.
   * - `"telegram-native"` (default): the plugin answers them in Telegram, which
   *   is what the plugin's own flows need.
   */
  uiMode?: "telegram-native" | "host";
}): Promise<T> {
  // Tool contexts (ask / eval preludes) resolve `ui` from a private store that
  // does not follow the runner's setUIContext on every host, so install the
  // routing wrappers regardless; they pass straight through when no Telegram
  // turn is active.
  installToolUiRouting(deps.session);
  const hostPrompts = deps.uiMode === "host";
  const restore = pushTelegramUiContext(
    deps.session.extensionRunner,
    deps.ui,
    deps.turn,
    hostPrompts ? (baseUi) => createHostPromptUi(baseUi, deps.ui) : undefined,
  );
  try {
    return await deps.run();
  } finally {
    restore();
  }
}

/** One quiet window before a command scope releases the UI swap; longer than
 * pi-goal's 50ms CONTINUATION_IDLE_RETRY_MS so a scheduled continuation gets a
 * chance to start before the chain is judged drained. */
const ENQUEUE_HOLD_WINDOW_MS = 120;

/**
 * Hold the Telegram UI swap across a command's enqueued agent turns (§4.2.6).
 *
 * pi-goal-style commands enqueue the turn and return immediately; the extension
 * schedules continuation turns 50ms after a turn ends. After each idle we wait
 * one window longer than that retry interval: a chain that is still running
 * keeps the swap (so its `ctx.ui.select/confirm/input` dialogs and their output
 * stay attributed to the chat), a drained chain hands the terminal back.
 *
 * Only holds when the agent was idle before the command arrived, so a locally
 * streamed turn is never hijacked. Shared by the native command handler and the
 * CommandGateway.
 */
async function holdThroughEnqueuedTurns(ctx: unknown, wasIdle: boolean): Promise<void> {
  if (!wasIdle) return;
  const runner = ctx as { isIdle?(): boolean; waitForIdle?(): Promise<unknown> } | undefined;
  if (!runner || typeof runner.isIdle !== "function" || typeof runner.waitForIdle !== "function") return;
  const idle = () => runner.isIdle!();
  const wait = () => runner.waitForIdle!();
  try {
    for (;;) {
      await wait();
      await new Promise((r) => setTimeout(r, ENQUEUE_HOLD_WINDOW_MS));
      if (idle()) break;
    }
  } catch (err) {
    // Session disposed / torn down during the wait — nothing to do but log.
    ctrlLog.debug("waitForIdle during enqueued turn interrupted", { err });
  }
}

// Host-control and terminal-only mappings (§9 decisions 21/22, §4.8): these run the
// plugin's native handler instead of submitting to the host editor - editor
// submission reloads the extension runtime outside pi's withSession sequencing.
// copy/hotkeys/quit/exit are terminal-only mappings (stage 4 revisits them).
const NATIVE_HANDLER_COMMANDS: Record<string, true> = {
  new: true, reload: true, import: true,
  copy: true, hotkeys: true,
};

/** Commands that replace or read the session through its object; Pi's official extension API has no call for them. */
const SESSION_OBJECT_COMMANDS: Record<string, true> = { new: true, reload: true, cd: true, copy: true };

/** Pi built-ins that open a menu in the terminal: useless from Telegram when menus cannot be mirrored. */
const PI_MENU_COMMANDS: Record<string, true> = {
  model: true, thinking: true, settings: true, "scoped-models": true, resume: true,
  tree: true, fork: true, trust: true, share: true, bug: true,
};

/** Plugin-owned bot-management commands: reachable even when the host bridge is down (v6 decision 48). */
const PLUGIN_LOCAL_COMMANDS: Record<string, true> = {
  tg: true, stop: true, cwd: true, cd: true, status: true, pair: true, more: true, restart: true,
};

// /more overflow keyboard: 30 command buttons per page, three per row.
const MORE_PAGE_SIZE = 30;
const MORE_ROW_SIZE = 3;

type BashAbort = () => unknown;

function readBashAbort(session: CapturedAgentSession): BashAbort | undefined {
  const candidate = (session as unknown as Record<string, unknown>).abortBash;
  return typeof candidate === "function" ? candidate as BashAbort : undefined;
}

function isBashRunning(session: CapturedAgentSession): boolean {
  return (session as unknown as Record<string, unknown>).isBashRunning === true;
}

export function createTelegramController(deps: {
  getSession: () => CapturedAgentSession | undefined;
  transport: TelegramTransport;
  ui: TelegramUiRuntime;
  authorizeUser(userId: number | undefined): Promise<boolean>;
  setActiveChatId(chatId: number): Promise<void>;
  getBotUsername(): string | undefined;
  telegramCommands: Map<string, TelegramCommandHandler>;
  getActiveTurn(chatId: number, messageThreadId?: number): TelegramTurn | undefined;
  /** Active turns oldest first, for dialog ownership (§4.3 rule 2). */
  getActiveTurns?(): TelegramTurn[];
  beginTelegramTurn(chatId: number, replaceMessageId?: number, messageThreadId?: number, sourceMessageId?: number): TelegramTurn | undefined;
  endTelegramTurn(chatId: number, turn: TelegramTurn): void;
  saveIncomingTelegramAttachment?: (fileId: string, fileName: string | undefined, kind: string, interrupted: AbortSignal) => Promise<string>;
  getConfig?: () => TelegramConfig;
  tuiBridge?: TuiBridgeAdapter;
  /** Host-family probe; overridable for tests. Defaults to the live module check. */
  isOmpHost?: () => boolean;
  /** Why only Pi's official extension API reaches the session; overridable for tests. */
  getSessionGap?: () => string | undefined;
  isTelegramActive?: () => boolean;
  /** Fences async work after a session/config/runtime replacement. */
  isCurrent?: () => boolean;
  /** Forum-only fallback for non-sensitive terminal-originated dialogs. */
  getLocalDialogOrigin?: () => { chatId: number; messageThreadId?: number } | undefined;
  /** Host control API for /new; overridable for tests. */
  newSession?: (origin: { chatId: number; messageThreadId?: number; sourceMessageId?: number }) => Promise<{ cancelled?: boolean } | void>;
  /** Shared secret store (§4.7.4); a private one is created when absent (tests). */
  secrets?: SecretStore;
}): TelegramController {
  let disposed = false;
  const isCurrent = () => !disposed && deps.isCurrent?.() !== false;
  const safePrompt = (session: CapturedAgentSession, ...args: Parameters<CapturedAgentSession["prompt"]>) => {
    if (!isCurrent() || deps.getSession() !== session) return Promise.resolve();
    return session.prompt(...args);
  };
  const targetKey = (chatId: number, messageThreadId?: number) => `${chatId}:${messageThreadId ?? "main"}`;
  const bridge = deps.tuiBridge ?? defaultTuiBridge;
  // §0.1: when the startup version gate refused the host (OMP), the outage notice
  // names the version problem instead of the generic "run interactively" hint.
  const bridgeOutageNotice = (): string => {
    const reason = bridge.getUnsupportedReason?.();
    if (reason !== undefined) return `${reason.replace(/\.$/, "")}. The plugin has stopped.`;
    return `The host bridge is unavailable (${bridge.getHost()}), so the plugin cannot work. Run pi/OMP interactively in a terminal.`;
  };
  const hostIsOmp = deps.isOmpHost ?? isOmpHost;
  const sessionGap = deps.getSessionGap ?? readSessionGap;
  /** Chat needs no terminal on Pi: the session takes it. OMP and a one-shot Pi (`-p`) keep the outage notice. */
  const chatNeedsBridge = (): boolean => {
    if (hostIsOmp() || bridge.getUnsupportedReason?.() !== undefined) return true;
    const mode = getRunnerMode(deps.getSession()?.extensionRunner as any);
    return mode === "print" || mode === "json";
  };
  /** The reply to a command this Pi cannot run from Telegram: what is missing and what still works. */
  const gapNotice = (name: string, gap: string): string =>
    `无法执行 /${escapeHtml(name)}：${escapeHtml(gap)}。请在终端里执行；聊天、/stop、/status 不受影响。`;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const focusTracker = new FocusTracker();
  const originTracker = new OriginTracker({
    isEditorFocused: () => {
      const current = focusTracker.current();
      return current.kind === "unknown" ? bridge.isEditorFocused() : focusTracker.isEditor();
    },
    readDraft: () => {
      const reader = bridge.readEditorText;
      return reader ? reader.call(bridge) : readHostEditorText();
    },
    writeDraft: (text) => {
      if (!isCurrent()) return false;
      const writer = bridge.writeEditorText;
      return writer ? writer.call(bridge, text) : writeHostEditorText(text);
    },
    // F2: keep a "!" scope alive while the host's bash component is still
    // running, so its final output is pushed after the command finishes.
    // `outputCapture` is built below; the closure resolves it by call time.
    holdOpen: (): boolean => outputCapture.hasRunningBash(),
  });
  const secretStore = deps.secrets ?? new SecretStore();
  const outputCapture = new OutputCapture(deps.transport, originTracker, secretStore);
  const commandGateway = new CommandGateway({
    bridge,
    origin: originTracker,
    output: outputCapture,
    focus: focusTracker,
    isEnabled: isCurrent,
    readDraft: () => {
      const reader = bridge.readEditorText;
      return reader ? reader.call(bridge) : readHostEditorText();
    },
    writeDraft: (text) => {
      if (!isCurrent()) return false;
      const writer = bridge.writeEditorText;
      return writer ? writer.call(bridge, text) : writeHostEditorText(text);
    },
    newSession: deps.newSession ?? (async (origin) => {
      const session = deps.getSession();
      if (!session) return { cancelled: true };
      const ctx = session.extensionRunner.createCommandContext();
      const create = (ctx as unknown as { newSession?: (options?: unknown) => Promise<{ cancelled?: boolean }> } | undefined)?.newSession;
      if (!create) return { cancelled: true };
      const telegramUi = deps.ui.create(origin.chatId, origin.messageThreadId, origin.sourceMessageId);
      const turn = deps.getActiveTurn(origin.chatId, origin.messageThreadId)
        ?? { chatId: origin.chatId, messageThreadId: origin.messageThreadId, sourceMessageId: origin.sourceMessageId, queuedAttachments: [] };
      return runWithTelegramTurn(turn, () => runWithTelegramUi({
        session,
        ui: telegramUi,
        turn,
        run: async () => await create.call(ctx, { withSession: async () => undefined }),
      }));
    }),
  });
  commandGateway.start();

  const dialogBroker = new DialogBroker({
    transport: deps.transport,
    focus: focusTracker,
    origin: originTracker,
    secrets: secretStore,
    activeChatId: () => deps.getConfig?.().activeChatId,
    activeTurns: () => deps.getActiveTurns?.() ?? [],
    localOrigin: () => deps.getLocalDialogOrigin?.(),
    // A forum group is visible to its members: never mirror a credential dialog there.
    allowDialog: (model, component, entry) => !isCredentialDialog(model, component, entry),
    writeText: (text) => bridge.write(text),
    // One switch for both (§9 decision 27): the broker may only track a host whose
    // dialogs it can actually read. A host without a usable bridge has no focus to
    // track anyway, and OMP's components render in an overlay without focus, so
    // there it must stay completely inert - see hostOwnsPrompts.
    enabled: () => hostOwnsPrompts(bridge),
  });
  dialogBroker.start();

  /**
   * §4.2.6 item 2: while the DialogBroker is live, prompts raised by work this
   * chat started belong to the host UI - a terminal user can answer them and
   * the Broker presents them here, so neither end is locked out. Everywhere
   * else - and on hosts whose dialogs the broker cannot read yet - the plugin
   * keeps answering them in Telegram. See hostOwnsPrompts for the full condition.
   */
  const promptUiMode = (): "telegram-native" | "host" =>
    (hostOwnsPrompts(bridge) ? "host" : "telegram-native");

  // Telegram is a forum group (others can read it): no shell entry. The model's own
  // Bash tool is unaffected and follows Pi's usual tool rules.
  const runTelegramBash = async (
    _command: string,
    _excludeFromContext: boolean,
    chatId: number,
    messageThreadId: number | undefined,
    sourceMessageId: number | undefined,
  ): Promise<void> => {
    await deps.transport.sendText(chatId, "Telegram 中不提供 Shell 入口（!、!!）；请在 SSH 中执行。", messageThreadId, sourceMessageId);
  };

  const unsubscribeLocalTui = bridge.onLocalSubmit((text) => {
    if (!isCurrent() || deps.isTelegramActive?.() === false) return;
    // Never screen-scrape local login/maintenance: a frame can contain keys or OAuth codes.
    const command = parseLeadingCommand(text.trim());
    const origin = deps.getLocalDialogOrigin?.();
    if (origin && command && forumCommandPolicy(command.name) !== "ssh") {
      void deps.transport.sendText(origin.chatId, `<b>⌨️ 本地命令</b> /${escapeHtml(command.name)}`,
        origin.messageThreadId).catch(ctrlLog.swallow("warn", "send local forum command notice failed"));
    }
  });

  // Per chat/thread prompt queues: each Telegram topic chains independently.
  const promptTails = new Map<string, Promise<void>>();
  // What stop aborts per chat/thread: the pending queue items, and the downloads they wait for.
  const interruptsByTarget = new Map<string, AbortController>();

  const getOrCreateTail = (key: string): Promise<void> => promptTails.get(key) ?? Promise.resolve();
  const setTail = (key: string, tail: Promise<void>) => promptTails.set(key, tail);
  const getInterruptSignal = (key: string): AbortSignal => {
    const interrupt = interruptsByTarget.get(key) ?? new AbortController();
    interruptsByTarget.set(key, interrupt);
    return interrupt.signal;
  };
  const interruptPending = (key: string): void => {
    interruptsByTarget.get(key)?.abort();
    interruptsByTarget.delete(key);
  };

  const fastInterrupt = async (chatId: number, messageThreadId?: number, sourceMessageId?: number) => {
    const session = deps.getSession();
    if (!session) {
      await deps.transport.sendText(chatId, "π session is not ready yet.", messageThreadId, sourceMessageId);
      return;
    }

    interruptPending(targetKey(chatId, messageThreadId));
    await deps.transport.sendText(chatId, "⏹️ Interrupt requested.", messageThreadId, sourceMessageId);
    if (!isCurrent() || deps.getSession() !== session) return;
    const abortResult = (session as any).abort?.();
    void abortResult?.catch?.(() => undefined);
  };

  const reportPromptFailure = async (label: string, chatId: number, messageThreadId: number | undefined, sourceMessageId: number | undefined, err: unknown): Promise<void> => {
    ctrlLog.error(`${label} prompt task failed`, { chatId, messageThreadId, sourceMessageId, err });
    await deps.transport.sendText(chatId, "⚠️ Your message could not be delivered to π. Please retry.", messageThreadId, sourceMessageId)
      .catch(ctrlLog.swallow("warn", "sendText prompt-failure notice failed", { chatId, messageThreadId, sourceMessageId }));
  };

  // Main-mode delivery: wait until the main loop is idle, then submit a plain
  // prompt (no streamingBehavior) so core starts a fresh main-thread turn.
  // While background workflow agents run, session.isStreaming stays true and
  // core rejects plain prompts; steer/followUp would drain into a workflow
  // agent's turn instead (repo issue #10).
  const deliverToMainThread = async (text: string, chatId: number, messageThreadId: number | undefined, sourceMessageId: number | undefined): Promise<void> => {
    const session = deps.getSession();
    if (!session) return;
    const ctx = session.extensionRunner.createCommandContext();
    const idleFn = typeof (ctx as any).isIdle === "function" ? (ctx as any).isIdle : undefined;
    const waitFn = typeof (ctx as any).waitForIdle === "function" ? (ctx as any).waitForIdle : undefined;

    let heldNoticeSent = false;
    const sendHeldNotice = async (): Promise<void> => {
      if (heldNoticeSent) return;
      heldNoticeSent = true;
      await deps.transport.sendText(
        chatId,
        "⏳ π is busy — holding your message until the main thread is idle.",
        messageThreadId,
        sourceMessageId,
      ).catch(ctrlLog.swallow("warn", "sendText held-notice failed", { chatId, messageThreadId, sourceMessageId }));
    };

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    const maxDeliveryAttempts = 20;
    for (let attempt = 0; attempt < maxDeliveryAttempts; attempt += 1) {
      if (!isCurrent() || deps.getSession() !== session) return;
      if (session.isStreaming) {
        await sendHeldNotice();
        if (waitFn) {
          try {
            await waitFn.call(ctx);
          } catch (err) {
            // Session disposed / torn down during the wait — nothing to deliver to.
            ctrlLog.debug("waitForIdle during main-delivery hold interrupted", { chatId, messageThreadId, err });
            return;
          }
        } else {
          await sleep(500);
        }
        // Settle window: pi-goal schedules continuation turns via
        // setTimeout(0 / 50ms) after a turn ends. Yield one macrotask window
        // so the loop only proceeds when the stream stays idle.
        await sleep(120);
        // A main turn (e.g. a goal continuation) started while we waited —
        // behave like the terminal and steer into it instead of holding.
        if (idleFn && !idleFn.call(ctx)) {
          await safePrompt(session, text, { source: "interactive", streamingBehavior: "steer" as const });
          return;
        }
        continue;
      }
      try {
        await safePrompt(session, text, { source: "interactive" });
        return;
      } catch (err) {
        // A goal continuation or workflow step may have started between our
        // idle check and prompt dispatch. Loop and wait again.
        ctrlLog.debug("main-delivery prompt raced with a new turn; waiting again", { chatId, messageThreadId, attempt, err });
        await sleep(120);
      }
    }
    await reportPromptFailure("main-delivery", chatId, messageThreadId, sourceMessageId, new Error("main-mode delivery attempts exhausted"));
  };

  // Hold-and-deliver path shared by "main" and idle-"tui": wait until the
  // main loop is idle, then submit a plain prompt so the message always
  // starts a fresh main-thread turn.
  const runMainDelivery = async (text: string, chatId: number, replaceMessageId: number | undefined, messageThreadId: number | undefined, sourceMessageId: number | undefined) => {
    const turn = deps.beginTelegramTurn(chatId, replaceMessageId, messageThreadId, sourceMessageId);
    if (!turn) {
      // Target already has an active turn — reject with a busy message.
      if (replaceMessageId !== undefined) await deps.transport.editText(chatId, replaceMessageId, "⏳ π is busy. Try again shortly.");
      else await deps.transport.sendText(chatId, "⏳ π is busy. Try again shortly.", messageThreadId, sourceMessageId);
      return;
    }
    const session = deps.getSession();
    if (!session) return;
    const telegramUi = deps.ui.create(chatId, messageThreadId, sourceMessageId);
    try {
      await runWithTelegramTurn(turn, () => runWithTelegramUi({
        session,
        ui: telegramUi,
        turn,
        uiMode: promptUiMode(),
        run: () => deliverToMainThread(text, chatId, messageThreadId, sourceMessageId),
      }));
    } finally {
      deps.endTelegramTurn(chatId, turn);
    }
  };

  const runPrompt = async (text: string, chatId: number, replaceMessageId?: number, messageThreadId?: number, sourceMessageId?: number) => {
    const session = deps.getSession();
    if (!session) {
      if (replaceMessageId !== undefined) await deps.transport.editText(chatId, replaceMessageId, "π session is not ready yet.");
      else await deps.transport.sendText(chatId, "π session is not ready yet.", messageThreadId, sourceMessageId);
      return;
    }

    // TUI parity: a message behaves exactly like typing in the terminal.
    // While the main loop runs its own turn, steer into it; while background
    // agents run with the main loop idle, hold and deliver a plain prompt once
    // the main loop settles. ctx.isIdle() distinguishes the two —
    // session.isStreaming alone cannot (it stays true for background runs).
    let mainBusy = session.isStreaming;
    try {
      const probeCtx = session.extensionRunner.createCommandContext();
      const idleFn = typeof (probeCtx as any).isIdle === "function" ? (probeCtx as any).isIdle : undefined;
      mainBusy = idleFn ? !idleFn.call(probeCtx) : session.isStreaming;
    } catch {
      mainBusy = session.isStreaming;
    }
    const isSteer = mainBusy;

    // While the main loop is idle, hold the message until it settles, then
    // submit a plain prompt so the message always starts a fresh main-thread
    // turn; it is never steered or queued into a background workflow agent's
    // turn.
    if (!mainBusy) {
      await runMainDelivery(text, chatId, replaceMessageId, messageThreadId, sourceMessageId);
      return;
    }

    // In steer mode, reuse the existing active turn for this chat/thread.
    // Steer messages inject into a running stream — they must not acquire a
    // new turn (which would fail since the target is already busy).
    if (isSteer) {
      const existingTurn = deps.getActiveTurn(chatId, messageThreadId);
      if (!existingTurn) {
        // No active turn to steer into — fall back to a new prompt.
        const turn = deps.beginTelegramTurn(chatId, undefined, messageThreadId, sourceMessageId);
        if (!turn) {
          await deps.transport.sendText(chatId, "⏳ π is busy. Try again shortly.", messageThreadId, sourceMessageId);
          return;
        }
        const telegramUi = deps.ui.create(chatId, messageThreadId, sourceMessageId);
        try {
          await runWithTelegramTurn(turn, () => runWithTelegramUi({
            session,
            ui: telegramUi,
            turn,
            uiMode: promptUiMode(),
            run: async () => {
              // Goal auto-continuations can be streaming without owning an
              // active TelegramTurn. Keep the delivery behavior tied to the
              // configured mode rather than to our renderer bookkeeping.
              await safePrompt(session, text, { source: "interactive", streamingBehavior: "steer" });
            },
          }));
        } finally {
          deps.endTelegramTurn(chatId, turn);
        }
        return;
      }
      const telegramUi = deps.ui.create(chatId, messageThreadId, sourceMessageId);
      await runWithTelegramTurn(existingTurn, () => runWithTelegramUi({
        session,
        ui: telegramUi,
        turn: existingTurn,
        uiMode: promptUiMode(),
        run: () => safePrompt(session, text, { source: "interactive", streamingBehavior: "steer" as const }),
      }));
      return;
    }
  };

  const submitText = async (text: string | Promise<string>, chatId: number, replaceMessageId?: number, messageThreadId?: number, sourceMessageId?: number) => {
    // Chain behind the previous prompt for this chat/thread so multiple
    // messages are delivered to the main thread in order.
    const key = targetKey(chatId, messageThreadId);
    const interrupted = getInterruptSignal(key);
    const task = getOrCreateTail(key)
      .then(() => text)
      .then((prompt) => {
        if (!isCurrent() || interrupted.aborted) return;
        return runPrompt(prompt, chatId, replaceMessageId, messageThreadId, sourceMessageId);
      })
      .catch((err) => reportPromptFailure("prompt-delivery", chatId, messageThreadId, sourceMessageId, err));
    setTail(key, task);
  };

  /** Saves the files of a message and says in Telegram which could not be saved; returns what the model is told about them. */
  const saveIncomingMedia = async (message: TelegramMessage, chatId: number, messageThreadId?: number, sourceMessageId?: number): Promise<string> => {
    const save = deps.saveIncomingTelegramAttachment;
    const incomingMedia = extractTelegramMediaEntries(message);
    if (!save || incomingMedia.length === 0) return buildTelegramIncomingMediaSummary(message);
    const interrupted = getInterruptSignal(targetKey(chatId, messageThreadId));
    const results = await Promise.allSettled(incomingMedia.map((media) => save(media.fileId, media.fileName, media.type, interrupted)));
    const savedLines: string[] = [];
    const failedLines: string[] = [];
    results.forEach((result, i) => {
      const media = incomingMedia[i];
      if (result.status === "fulfilled") savedLines.push(formatSavedIncomingAttachmentLine(media.type, media.fileName, result.value));
      else failedLines.push(formatIncomingAttachmentErrorLine(media.type, media.fileName,
        result.reason instanceof Error ? result.reason.message : String(result.reason)));
    });
    if (failedLines.length > 0 && isCurrent() && !interrupted.aborted) {
      await deps.transport.sendText(chatId, formatIncomingAttachmentFailureNotice(failedLines), messageThreadId, sourceMessageId).catch(ctrlLog.swallow("warn", "sendText media failure notice failed", { chatId, messageThreadId }));
    }
    return `[telegram attachment]\n${[...savedLines, ...failedLines].join("\n")}`;
  };

  // §4.5 rule 6: a command arriving while a dialog is still waiting is the remote user
  // abandoning it - the host queues every later command behind an open dialog, so press Esc
  // for them and say so, otherwise the chat only ever sees a timeout. A question belonging to
  // another chat, or to the terminal, is not this chat's to discard: report it as a blocker
  // and "blocked" so the caller answers the user instead of submitting a command that would
  // only queue behind it for 30 seconds.
  const settleOpenDialog = (chatId: number, messageThreadId?: number, sourceMessageId?: number): "proceed" | "blocked" => {
    const abandoned = dialogBroker.abandonFor(chatId, messageThreadId);
    if (abandoned.kind === "blocked") {
      void deps.transport
        .sendText(chatId, "The terminal has an unanswered dialog. Answer it there first, or send /stop.", messageThreadId, sourceMessageId)
        .catch(ctrlLog.swallow("debug", "sendText blocked-dialog notice failed", { chatId }));
      return "blocked";
    }
    if (abandoned.kind === "closed" && abandoned.title !== undefined) {
      void deps.transport
        .sendText(chatId, `⚠️ Closed the unanswered dialog: <b>${escapeHtml(abandoned.title)}</b>`, messageThreadId, sourceMessageId)
        .catch(ctrlLog.swallow("debug", "sendText abandoned-dialog notice failed", { chatId }));
    }
    return "proceed";
  };

  const runCommandHandler = (handler: TelegramCommandHandler, args: string, session: CapturedAgentSession, chatId: number, messageThreadId?: number, sourceMessageId?: number, label = "command") => {
    // Commands run immediately — they do not acquire a turn and are never
    // blocked by an active agent prompt.  Fast config / status commands
    // briefly borrow the UI context; the rendering pipeline still finds the
    // existing prompt turn via getActiveTurn() and stream output normally.
    //
    // Do not await command handlers here: some commands open interactive
    // prompts (e.g. /new confirmation), and awaiting them would stall the
    // polling loop and block callback processing for that update.
    const telegramUi = deps.ui.create(chatId, messageThreadId, sourceMessageId);
    const ctx = session.extensionRunner.createCommandContext();
    // Whether the host - rather than the plugin - answers prompts raised by this
    // command's own work (§4.2.6 item 2).
    const hostPrompts = promptUiMode() === "host";
    // §4.3 rule 1: while a Telegram-issued command runs, the dialogs it opens
    // belong to this chat. Without a scope the broker tracks them silently
    // (§4.3 rule 3) and the chat is left with a raw key mirror - no typed
    // input, no secret handling, no keyboard withdrawal when it closes.
    const scope = hostPrompts
      ? originTracker.begin({ chatId, messageThreadId, sourceMessageId }, label, "", "")
      : undefined;
    // Settle this chat's own open dialog before the handler runs; when the question belongs
    // elsewhere the command is not submitted and the scope ends as failed.
    if (scope && settleOpenDialog(chatId, messageThreadId, sourceMessageId) === "blocked") {
      originTracker.end(scope, "error");
      return;
    }
    // In telegram-native mode the command's own prompts (e.g. /new's confirm) are pinned
    // to the Telegram UI, and a host with no UI-context setter needs the same treatment
    // because there is no routed proxy to lean on. In host mode the host answers, and its
    // context still exposes the plugin's `menu` affordance (see createHostPromptUi).
    //
    // Host mode still has to hand the command context a *routed* ui: the context's own `ui`
    // is the host's raw one, whose `notify` only prints in the terminal, so a command that
    // just reports something (`/changelog`, `/copy`, `/debug`) left the chat with nothing at
    // all. The routed proxy keeps every prompt with the host and copies notifications to the
    // chat, which is the whole point of running the command here.
    const hostCommandUi = (ctx as { ui?: unknown }).ui;
    const commandCtx = hostPrompts && hostCommandUi
      ? withUiContext(ctx, createHostPromptUi(hostCommandUi, telegramUi))
      : typeof session.extensionRunner.setUIContext === "function" || hostPrompts
        ? ctx
        : withUiContext(ctx, telegramUi);
    // Capture idleness BEFORE the handler runs. Commands like /sisyphus and
    // /goals enqueue the agent turn fire-and-forget via pi.sendUserMessage and
    // return immediately; the actual turn (and any goal_question /
    // propose_goal_draft / goal_questionnaire dialogs it raises) runs AFTER the
    // handler resolves. If we let runWithTelegramUi restore the TUI UI at that
    // point, those dialogs render to the local TUI and Telegram gets nothing.
    // Only hold the swap when the agent was idle when the command arrived: if a
    // local turn was already streaming, holding the swap would hijack the local
    // user's TUI (modals would route to Telegram, editor would no-op).
    const wasIdle = typeof (ctx as any).isIdle === "function" ? (ctx as any).isIdle.call(ctx) : false;
    const commandTurn = deps.getActiveTurn(chatId, messageThreadId) ?? { chatId, messageThreadId, sourceMessageId, queuedAttachments: [] };
    void runWithTelegramTurn(commandTurn, () => runWithTelegramUi({
      session,
      ui: telegramUi,
      turn: commandTurn,
      // With the broker live the host owns the prompt: a command's own dialog
      // (an extension's `ui.select`, a `/goals` confirmation) renders in the
      // terminal, so the terminal user can answer it too. The scope above makes
      // the broker attribute it to this chat, and the broker's keyboard is the
      // one the chat sees - no screen mirror, which could not take typed text,
      // hide a secret answer, or withdraw itself once the terminal answered.
      uiMode: promptUiMode(),
      run: async () => {
        try {
          if (!isCurrent() || deps.getSession() !== session) return;
          await handler(args, commandCtx);
          await holdThroughEnqueuedTurns(ctx, wasIdle);
        } finally {
          // The scope deliberately outlives the handler: a dialog answered a
          // moment later still belongs to this chat, and the tracker ends the
          // scope only once focus is back in the editor and output went quiet.
          if (scope) originTracker.markSubmitDone(scope);
        }
      },
    })).catch(async (err) => {
      ctrlLog.warn("telegram command handler failed", { chatId, messageThreadId, err });
      await deps.transport.sendText(chatId, `⚠️ Command failed:\n${commandErrorMessage(err)}`, messageThreadId, sourceMessageId)
        .catch(ctrlLog.swallow("warn", "sendText command-failure notice failed", { chatId, messageThreadId }));
    });
  };

  const menuOverflow = (): Array<{ command: string; description: string }> => {
    const config = deps.getConfig?.();
    return getTelegramMenuOverflow(config?.botToken, config?.apiBase);
  };

  const moreKeyboard = (page: number): { text: string; rows: TelegramButton[][] } => {
    const overflow = menuOverflow();
    const pageCount = Math.max(1, Math.ceil(overflow.length / MORE_PAGE_SIZE));
    const safePage = Math.min(Math.max(page, 0), pageCount - 1);
    const slice = overflow.slice(safePage * MORE_PAGE_SIZE, (safePage + 1) * MORE_PAGE_SIZE);
    const rows: TelegramButton[][] = [];
    for (let i = 0; i < slice.length; i += MORE_ROW_SIZE) {
      rows.push(slice.slice(i, i + MORE_ROW_SIZE).map((entry) => ({
        text: `/${entry.command}`,
        value: encodeRunCallback(entry.command),
      })));
    }
    if (pageCount > 1) {
      const nav: TelegramButton[] = [];
      if (safePage > 0) nav.push({ text: "◀️", value: encodeMoreCallback(safePage - 1) });
      nav.push({ text: `${safePage + 1} / ${pageCount}`, value: encodeMoreCallback(safePage) });
      if (safePage < pageCount - 1) nav.push({ text: "▶️", value: encodeMoreCallback(safePage + 1) });
      rows.push(nav);
    }
    return { text: `More commands (${overflow.length} beyond the BotMenu) — tap one to run it.`, rows };
  };

  const dispatchNamedCommand = async (
    name: string,
    args: string,
    session: CapturedAgentSession,
    chatId: number,
    messageThreadId?: number,
    sourceMessageId?: number,
    confirmed = false,
  ): Promise<boolean> => {
    if (!isCurrent() || deps.getSession() !== session) return true;
    const refuseCommand = async (text: string): Promise<true> => {
      await deps.transport.sendText(chatId, text, messageThreadId, sourceMessageId)
        .catch(ctrlLog.swallow("warn", "sendText command refusal failed", { chatId, name }));
      return true;
    };
    // Quitting is terminal-only: never forward /quit or /exit to the host or the model.
    if (TELEGRAM_BLOCKED_COMMANDS.has(name.toLowerCase())) {
      await deps.transport.sendText(chatId, "Telegram 中不提供 /quit、/exit。重启请用 /restart；退出请在 SSH 中操作。", messageThreadId, sourceMessageId)
        .catch(ctrlLog.swallow("warn", "sendText blocked-command notice failed", { chatId }));
      return true;
    }
    {
      const policy = forumCommandPolicy(name);
      if (policy === "ssh") {
        await deps.transport.sendText(chatId, "登录、密钥和话题初始化/恢复请在手机 SSH 中完成，不在群内接收凭据。", messageThreadId, sourceMessageId);
        return true;
      }
      if (policy === "confirm" && !confirmed) {
        void (async () => {
          const accepted = await deps.ui.create(chatId, messageThreadId, sourceMessageId).confirm(
            `确认 /${name}？`, name === "share" ? "此操作会上传/共享当前会话内容。是否继续？" : "此操作会退出当前 Pi 实例，本话题将离线。是否继续？");
          if (accepted && isCurrent() && deps.getSession() === session) {
            await dispatchNamedCommand(name, args, session, chatId, messageThreadId, sourceMessageId, true);
          }
        })().catch(ctrlLog.swallow("warn", "forum command confirmation failed"));
        return true;
      }
    }
    // v6 (decision 48): no bridge, no path to the host. Host-facing commands answer
    // with the fixed outage notice instead of silently falling back; plugin-owned
    // bot management stays available.
    if (!bridge.isAvailable() && !PLUGIN_LOCAL_COMMANDS[name]) {
      const gap = bridge.getGap?.("commands");
      return refuseCommand(gap === undefined ? bridgeOutageNotice() : gapNotice(name, gap));
    }
    const noSessionObject = SESSION_OBJECT_COMMANDS[name] ? sessionGap() : undefined;
    if (noSessionObject !== undefined) return refuseCommand(gapNotice(name, noSessionObject));

    // The flat /tg-* commands were removed; /tg is the only management entry.
    // Telegram rewrites '-' to '_' in command names, so both prefixes are the
    // same command. Answer unknown tg commands here instead of forwarding them
    // to the host as prompt text. A plugin handler or host-served command that
    // still owns a tg- name wins over the notice.
    if ((name.startsWith("tg-") || name.startsWith("tg_")) && !deps.telegramCommands.has(name)) {
      const candidates = new Set([name, name.replace(/_/g, "-"), name.replace(/-/g, "_")]);
      const catalog = await bridge.getCommands().catch(() => []);
      const served = catalog.some((command) => candidates.has(command.name)
        || (command.aliases ?? []).some((alias) => candidates.has(alias)));
      const external = session.extensionRunner.getCommand(name)
        ?? session.extensionRunner.getCommand(name.replace(/_/g, "-"))
        ?? session.extensionRunner.getCommand(name.replace(/-/g, "_"));
      if (!served && !external) {
        await deps.transport.sendText(chatId, "Unknown command. Use /tg.", messageThreadId, sourceMessageId)
          .catch(ctrlLog.swallow("warn", "sendText unknown-command notice failed", { chatId }));
        return true;
      }
    }

    // /more opens the overflow keyboard for this bot's menu. Only claimed when
    // an overflow exists, so a user-registered /more keeps working otherwise.
    if (name === "more" && menuOverflow().length > 0) {
      const { text, rows } = moreKeyboard(0);
      await deps.transport.sendButtons(chatId, text, rows, messageThreadId, sourceMessageId);
      return true;
    }

    const handler =
      deps.telegramCommands.get(name)
      ?? deps.telegramCommands.get(name.replace(/_/g, "-"))
      ?? deps.telegramCommands.get(name.replace(/-/g, "_"));
    const externalCommand =
      session.extensionRunner.getCommand(name)
      ?? session.extensionRunner.getCommand(name.replace(/_/g, "-"))
      ?? session.extensionRunner.getCommand(name.replace(/-/g, "_"));

    // Plugin-owned commands stay plugin-local even when the host catalog also
    // lists the name (v6 decision 48).
    if (PLUGIN_LOCAL_COMMANDS[name] && handler) {
      ctrlLog.debug("command route", { name, route: "plugin-local" });
      recordCommandUsage(name);
      await runCommandHandler(handler, args, session, chatId, messageThreadId, sourceMessageId, name);
      return true;
    }

    // Host control and terminal-only mappings (§9 decisions 21/22, §4.8). pi's /new
    // is the exception the gateway still owns: it calls the host's
    // ctx.newSession() control API (runNewSession) instead of editor submission.
    if (NATIVE_HANDLER_COMMANDS[name] && handler) {
      if (name === "new" && !hostIsOmp()) {
        // §4.5 rule 6: the gateway submits to the host editor, which queues behind any open
        // dialog - settle this chat's dialog first, and never submit behind another's.
        if (settleOpenDialog(chatId, messageThreadId, sourceMessageId) === "blocked") {
          ctrlLog.debug("command route", { name, route: "blocked-by-dialog" });
          return true;
        }
        const handled = await commandGateway.run({
          name,
          args,
          origin: { chatId, messageThreadId, sourceMessageId },
          transport: deps.transport,
        });
        if (handled) {
          ctrlLog.debug("command route", { name, route: "gateway-new" });
          recordCommandUsage(name);
          return true;
        }
      }
      ctrlLog.debug("command route", { name, route: "telegram-handler" });
      recordCommandUsage(name);
      await runCommandHandler(handler, args, session, chatId, messageThreadId, sourceMessageId, name);
      return true;
    }

    // Extensions can describe fixed argument choices through Pi's completion API.
    // On Telegram, an empty invocation becomes a real choice menu; an explicit
    // argument keeps the normal direct path. This is intentionally limited to
    // commands that publish their own completions, so arbitrary third-party text
    // arguments are never guessed.
    if (!args.trim() && externalCommand?.getArgumentCompletions) {
      let completions: Array<{ value: string; label: string; description?: string }> | null = null;
      try {
        completions = await externalCommand.getArgumentCompletions("");
      } catch (error) {
        ctrlLog.debug("argument completions failed; using normal command path", { name, err: error });
      }
      if (completions && completions.length > 0) {
        const labels = completions.map((item) => item.description ? `${item.label} — ${item.description}` : item.label);
        void (async () => {
          const selected = await deps.ui.create(chatId, messageThreadId, sourceMessageId)
            .select(`/${name}：请选择参数`, labels);
          if (!selected || !isCurrent() || deps.getSession() !== session) return;
          const index = labels.indexOf(selected);
          const item = index >= 0 ? completions![index] : undefined;
          if (!item) return;
          await dispatchNamedCommand(name, item.value, session, chatId, messageThreadId, sourceMessageId, confirmed);
        })().catch(ctrlLog.swallow("warn", "command argument menu failed", { name, chatId, messageThreadId }));
        return true;
      }
    }

    if (externalCommand) {
      ctrlLog.debug("command route", { name, route: "extension-command" });
      recordCommandUsage(name);
      await runCommandHandler(externalCommand.handler, args, session, chatId, messageThreadId, sourceMessageId, name);
      return true;
    }

    // Every other command the host serves goes to the gateway (§0.1 #4): the
    // host executes it, OutputCapture returns the output and the Broker owns
    // any dialog it raises.
    const candidates = new Set([name, name.replace(/_/g, "-"), name.replace(/-/g, "_")]);
    const catalog = await bridge.getCommands().catch(() => []);
    // A Pi whose command list cannot be read: its built-ins must not reach the model as text.
    const builtin = catalog.length === 0 && bridge.getHost() === "pi" ? piBuiltinCommand(name) : undefined;
    const known = builtin !== undefined || catalog.some((command) => candidates.has(command.name)
      || (command.aliases ?? []).some((alias) => candidates.has(alias)));
    if (!isCurrent() || deps.getSession() !== session) return true;
    if (known) {
      const canonical = builtin ?? catalog.find(command => command.name === name)?.name
        ?? catalog.find(command => candidates.has(command.name)
          || (command.aliases ?? []).some(alias => candidates.has(alias)))?.name;
      if (canonical && canonical !== name && forumCommandPolicy(canonical)) {
        return dispatchNamedCommand(canonical, args, session, chatId, messageThreadId, sourceMessageId, confirmed);
      }
      const gap = bridge.getGap?.("commands")
        ?? (PI_MENU_COMMANDS[(canonical ?? name).replace(/_/g, "-")] ? bridge.getGap?.("dialogs") : undefined);
      if (gap !== undefined) return refuseCommand(gapNotice(name, gap));
      // §4.5 rule 6: same as the /new gateway path above.
      if (settleOpenDialog(chatId, messageThreadId, sourceMessageId) === "blocked") {
        ctrlLog.debug("command route", { name, route: "blocked-by-dialog" });
        return true;
      }
      const handled = await commandGateway.run({
        // Telegram's menu turned "-" into "_"; the host knows the command only by its own name.
        name: canonical ?? name,
        args,
        origin: { chatId, messageThreadId, sourceMessageId },
        transport: deps.transport,
      });
      if (handled) {
        ctrlLog.debug("command route", { name, route: "gateway" });
        recordCommandUsage(name);
        return true;
      }
    }
    return false;
  };

  const tryHandleSlashCommand = async (text: string, chatId: number, messageThreadId?: number, sourceMessageId?: number): Promise<boolean> => {
    const parsed = parseLeadingCommand(text);
    if (!parsed) return false;
    const session = deps.getSession();
    if (!session) {
      await deps.transport.sendText(chatId, "π session is not ready yet.", messageThreadId, sourceMessageId);
      return true;
    }
    return await dispatchNamedCommand(parsed.name.toLowerCase(), parsed.args, session, chatId, messageThreadId, sourceMessageId);
  };

  return {
    async handleCallbackQuery(query) {
      if (!isCurrent()) return;
      const chatId = query.message?.chat?.id;
      if (typeof chatId !== "number") return;
      const messageThreadId = query.message?.message_thread_id;
      const sourceMessageId = query.message?.message_id;
      if (!(await deps.authorizeUser(query.from?.id)) || !isCurrent()) return;
      await deps.setActiveChatId(chatId);
      if (!isCurrent()) return;

      const data = query.data ?? "";
      // Dialog buttons are answered here and nowhere else (§4.5 rule 3). This
      // branch runs before the generic acknowledgement because the toast has to
      // travel inside the same answerCallbackQuery call. Anything carrying the
      // dialog prefix belongs to a dialog - even a payload that no longer
      // decodes, because submitted as text it would run as a prompt.
      if (data.startsWith(DIALOG_CALLBACK_PREFIX)) {
        const dialogCallback = decodeDialogCallback(data);
        const result = dialogCallback === undefined
          ? { handled: true, toast: "This menu has expired", clear: true }
          : dialogBroker.handleCallback(chatId, messageThreadId, dialogCallback);
        await deps.transport.answerCallbackQuery(query.id, result.toast)
          .catch(ctrlLog.swallow("debug", "answerCallbackQuery failed", { queryId: query.id }));
        const pageMessageId = query.message?.message_id;
        if (result.clear && pageMessageId !== undefined) {
          await deps.transport.removeInlineKeyboard(chatId, pageMessageId)
            .catch(ctrlLog.swallow("debug", "removeInlineKeyboard dialog keyboard failed", { chatId }));
        }
        return;
      }
      // The old screen mirror is gone (§0.1 #4): a stale mirror keyboard must
      // never inject keys - the button only gets the expiry notice.
      if (data.startsWith(EXPIRED_TUI_CALLBACK_PREFIX)) {
        await deps.transport.answerCallbackQuery(query.id, "This button has expired")
          .catch(ctrlLog.swallow("debug", "answerCallbackQuery expired-tui failed", { queryId: query.id }));
        const expiredMessageId = query.message?.message_id;
        if (expiredMessageId !== undefined) {
          await deps.transport.removeInlineKeyboard(chatId, expiredMessageId)
            .catch(ctrlLog.swallow("debug", "removeInlineKeyboard expired-tui failed", { chatId }));
        }
        return;
      }

      await deps.transport.answerCallbackQuery(query.id).catch(ctrlLog.swallow("debug", "answerCallbackQuery failed", { queryId: query.id }));
      if (!isCurrent()) return;
      const uiValue = decodeUiCallback(data);
      if (uiValue !== undefined) {
        const result = deps.ui.resolveInput(chatId, uiValue, query.message?.message_id, true, messageThreadId);
        if (!result.handled) {
          await deps.transport.sendText(chatId, "This prompt is no longer active.", messageThreadId, sourceMessageId);
        }
        // Keyboard cleanup is OWNED by each UI flow (confirm/input/select and the
        // custom-dialog bridge): each calls removeInlineKeyboard on its own prompt
        // message right before resolving a terminal value (yes/no/cancel/submit/...).
        // The controller must NOT speculatively strip keyboards here. Doing so races
        // with continuation flows (multi-question tab navigation, single-question
        // option toggles, select pagination) that edit the SAME message in place:
        // removeInlineKeyboard and editButtons hit Telegram concurrently on one
        // message, and when the strip lands last the message is left with no
        // buttons — the "answered Q1 but Q2 never appeared" bug. Terminal flows
        // clean up themselves, so no controller-side strip is needed.
        return;
      }

      const morePage = decodeMoreCallback(data);
      if (morePage !== undefined) {
        const pageMessageId = query.message?.message_id;
        if (pageMessageId !== undefined) {
          const { text, rows } = moreKeyboard(Number.parseInt(morePage, 10) || 0);
          await deps.transport.editButtons(chatId, pageMessageId, text, rows).catch(ctrlLog.swallow("debug", "editButtons /more page failed", { chatId }));
        }
        return;
      }

      // Pages of the removed "📋 命令" list may still sit in a topic; they no longer page.
      if (data.startsWith(MENU_ALL_CALLBACK_PREFIX)) {
        await deps.transport.sendText(chatId, "这个命令列表已过期，请点输入框旁的键盘图标查看全部命令。", messageThreadId, sourceMessageId);
        return;
      }

      const runName = decodeRunCallback(data);
      if (runName !== undefined) {
        const session = deps.getSession();
        if (!session) {
          await deps.transport.sendText(chatId, "π session is not ready yet.", messageThreadId, sourceMessageId);
          return;
        }
        const dispatched = await dispatchNamedCommand(runName.toLowerCase(), "", session, chatId, messageThreadId, sourceMessageId);
        if (!dispatched) {
          await deps.transport.sendText(chatId, `/${escapeHtml(runName)} is no longer available.`, messageThreadId, sourceMessageId);
        }
        return;
      }

      if (data) {
        const messageId = query.message?.message_id;
        await submitText(data, chatId, messageId, messageThreadId, sourceMessageId);
      }
    },

    async handleMessage(message) {
      if (!isCurrent()) return;
      const chatId = message.chat?.id;
      if (typeof chatId !== "number") return;
      const messageThreadId = message.message_thread_id;
      const sourceMessageId = message.message_id;
      const rawText = message.text ?? message.caption ?? "";
      ctrlLog.debug("incoming telegram message shape", {
        messageId: message.message_id,
        keys: Object.keys(message),
        hasReplyToMessage: !!message.reply_to_message,
        hasQuote: !!message.quote,
        hasTextQuote: !!message.text_quote,
        hasExternalReply: !!message.external_reply,
      });
      if (!(await deps.authorizeUser(message.from?.id)) || !isCurrent()) return;
      await deps.setActiveChatId(chatId);
      if (!isCurrent()) return;

      const text = normalizeLeadingCommand(rawText, deps.getBotUsername());
      const trimmed = text.trim();
      if (trimmed === COMMAND_MENU_BUTTON) {
        // A stale keyboard from an older version: take it away instead of prompting the model.
        await deps.transport.sendText(chatId, "命令按钮已移除：请直接输入 /，或用 /tg 菜单。", messageThreadId, sourceMessageId,
          undefined, { removeKeyboard: true });
        return;
      }
      const replyToInput = message.reply_to_message?.message_id;
      if (trimmed.startsWith("!")) {
        const excludeFromContext = trimmed.startsWith("!!");
        const command = trimmed.slice(excludeFromContext ? 2 : 1).trim();
        const busySession = dialogBroker.sessionFor(chatId, messageThreadId);
        if (busySession !== undefined) {
          // §4.2: the dialog owns the keyboard, so the shell command has nowhere
          // to land; say so instead of queueing it behind the dialog.
          await deps.transport.sendText(chatId, dialogBusyNotice(busySession), messageThreadId, sourceMessageId)
            .catch(ctrlLog.swallow("warn", "sendText dialog busy notice failed", { chatId }));
          return;
        }

        void runTelegramBash(
          command,
          excludeFromContext,
          chatId,
          messageThreadId,
          sourceMessageId,
        ).catch(async (err) => {
          ctrlLog.error("telegram bash failed", { err, chatId, userId: message.from?.id });
          await deps.transport.sendText(
            chatId,
            `Shell command failed: ${escapeHtml(commandErrorMessage(err))}`,
            messageThreadId,
            sourceMessageId,
          ).catch(ctrlLog.swallow("warn", "sendText bash failure failed", { chatId }));
        });
        return;
      }
      if (message.reply_to_message || message.quote || message.text_quote || message.external_reply) logTelegramReplyContext(message);
      if (trimmed === "/stop") {
        // §4.5 rule 6: the dialog gets the Esc first, then the normal /stop path
        // runs (pending input, bash abort, turn interrupt).
        dialogBroker.cancelFor(chatId, messageThreadId);

        // /stop cancellation priority: first try canceling a reply-targeted
        // pending input, then any pending input, then abort the agent turn.
        const cancelResult = deps.ui.resolveInput(chatId, undefined, replyToInput, false, messageThreadId);
        const cancelAnyResult = !cancelResult.handled ? deps.ui.resolveInput(chatId, undefined, undefined, false, messageThreadId) : cancelResult;
        if (cancelAnyResult.handled) {
          if (cancelAnyResult.promptMessageId) void deps.transport.removeInlineKeyboard(chatId, cancelAnyResult.promptMessageId);
          await deps.transport.sendText(chatId, "Cancelled.", messageThreadId, sourceMessageId);
          return;
        }
        const stopSession = deps.getSession();
        if (stopSession && isBashRunning(stopSession)) {
          const abort = readBashAbort(stopSession);
          await Promise.resolve(abort?.()).catch(ctrlLog.swallow("debug", "abortBash from /stop failed"));
          await deps.transport.sendText(chatId, "⏹️ Bash stopped.", messageThreadId, sourceMessageId);
          return;
        }
        await fastInterrupt(chatId, messageThreadId, sourceMessageId);
        return;
      }

      const hasMediaInput = buildTelegramIncomingMediaSummary(message).length > 0;
      const hasTextInput = message.text !== undefined || message.caption !== undefined;
      if (hasTextInput) {
        const wasSensitive = deps.ui.isSensitiveInput(chatId, replyToInput, messageThreadId);
        const inputResult = deps.ui.resolveInput(chatId, rawText, replyToInput, false, messageThreadId);
        if (inputResult.handled) {
          if (wasSensitive) await deps.transport.deleteMessage(chatId, message.message_id);
          return;
        }
      }
      // A command is for Pi, whatever is open. A path (`/srv/x`) only looks like one: it goes on below.
      if (trimmed && await tryHandleSlashCommand(text, chatId, messageThreadId, sourceMessageId)) return;
      // Only now does a mirrored host dialog get the text (§4.5.1): in the terminal this
      // same message would be a search term or a typed answer. A prompt the plugin raised
      // in this chat is answered above - it waits on a Telegram keyboard *here*, while the
      // mirror only borrows the chat. Without that order a terminal dialog nobody asked
      // about in this chat (an unadapted snapshot, say) swallows the answer the user is
      // typing for the prompt, and the prompt then eats the next message instead.
      const dialogSession = dialogBroker.sessionFor(chatId, messageThreadId);
      ctrlLog.debug("dialog text routing", {
        chatId,
        session: dialogSession !== undefined,
        purpose: dialogSession?.pendingInput?.purpose ?? null,
        modelKind: (dialogSession?.model as { kind?: string } | undefined)?.kind ?? null,
      });
      if (dialogSession !== undefined && message.text !== undefined) {
        const result = dialogBroker.handleText(dialogSession, rawText, message.message_id);
        if (result.handled) {
          if (result.toast !== undefined) {
            await deps.transport.sendText(chatId, result.toast, messageThreadId, sourceMessageId)
              .catch(ctrlLog.swallow("warn", "sendText dialog hint failed", { chatId }));
          }
          return;
        }
        // `handled: false` has two readings: this dialog simply does not take text
        // (a plain list without search, a confirm, a read-only panel), or the broker
        // retired the session because the dialog already left the screen - and then
        // the text is an ordinary prompt again. Ask which one it was. While a dialog
        // still holds the focus, the same message typed in the terminal could not
        // reach the prompt either (decision 54), so queueing a prompt behind it would only
        // bury the next six messages under a dialog nobody answered.
        if (dialogBroker.sessionFor(chatId, messageThreadId) !== undefined) {
          await deps.transport.sendText(chatId, dialogBusyNotice(dialogSession), messageThreadId, sourceMessageId)
            .catch(ctrlLog.swallow("warn", "sendText dialog busy notice failed", { chatId }));
          return;
        }
      }
      if (!hasTextInput && !hasMediaInput) return;
      if (!bridge.isAvailable() && chatNeedsBridge()) {
        await deps.transport.sendText(chatId, bridgeOutageNotice(), messageThreadId, sourceMessageId)
          .catch(ctrlLog.swallow("warn", "sendText bridge outage notice failed", { chatId }));
        return;
      }
      // The text goes to Pi as typed: `/srv/my_data` is a path. Only the name of a template gets its "-" back,
      // for one picked from Telegram's menu while Pi's command list (used above) cannot be read.
      const command = parseLeadingCommand(text);
      const template = command && deps.getSession()?.promptTemplates?.find(({ name }) => name === command.name.replace(/_/g, "-"));
      const basePrompt = template ? `/${template.name}${trimmed.slice(command.name.length + 1)}` : trimmed;
      const quotedBlock = buildTelegramReplyContextBlock(message);
      const finalPrompt = (mediaBlock: string): string => {
        const promptText = `${basePrompt}${mediaBlock}`.trim();
        return quotedBlock ? `${quotedBlock}\n\n[telegram message]\n${promptText}`.trim() : promptText;
      };
      if (!hasMediaInput) return submitText(finalPrompt(""), chatId, undefined, messageThreadId, sourceMessageId);
      // Files take a while to download. Their message takes its place in the queue before that, so that
      // a text sent after it is not handled first.
      const prompt = saveIncomingMedia(message, chatId, messageThreadId, sourceMessageId).then((block) => finalPrompt(`\n\n${block}`));
      await submitText(prompt, chatId, undefined, messageThreadId, sourceMessageId);
      await prompt;
    },

    async runCommand(name, args, chatId, messageThreadId, sourceMessageId) {
      const session = deps.getSession();
      if (!session) {
        await deps.transport.sendText(chatId, "π session is not ready yet.", messageThreadId, sourceMessageId);
        return;
      }
      await dispatchNamedCommand(name.toLowerCase(), args, session, chatId, messageThreadId, sourceMessageId);
    },

    dispose() {
      disposed = true;
      dialogBroker.stop();
      unsubscribeLocalTui();
      commandGateway.dispose();
    },
  };
}

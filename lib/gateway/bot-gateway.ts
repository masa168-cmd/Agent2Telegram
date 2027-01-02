import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { forumBotId, forumTopicKey, forumTopicName } from "../core/forum-binding.ts";
import { escapeHtml } from "../core/html.ts";
import { markdownToTelegramHtml } from "../core/markdown.ts";
import { richMarkdownForTables } from "../core/rich-message.ts";
import { heldBackBy, isServerFailure } from "../core/telegram-api.ts";
import type { TelegramConfig, TelegramMessage, TelegramTransport, TelegramUpdate } from "../core/types.ts";
import { runtimeDir } from "./paths.ts";
import type { RestartJob } from "./restart-helper.ts";

/** What a session receives from the gateway when it polls. */
export type GatewayEvent =
  | { type: "prompt"; text: string }
  | { type: "abort" }
  | { type: "command"; name: ClaudeMenuCommand }
  | { type: "usage" }
  | { type: "restart" }
  | { type: "log"; text: string }
  /** Rich clients (Pi) get the raw update of their topic and handle it themselves. */
  | { type: "update"; update: TelegramUpdate };

/** Claude Code commands the mod runs itself. */
export type ClaudeMenuCommand = "compact" | "clear" | "status" | "model" | "effort" | "commands";
const SESSION_COMMANDS = new Set<string>(["compact", "clear", "status", "model", "effort", "commands"]);

/** What a waiter on an approval or a question gets back. */
export type PendingResult = { answer: string } | { cancelled: true } | { pending: true };

export type OpenRequest = {
  /** The mod's own id for this connection (new on every module load). */
  connId: string;
  cwd: string;
  /** Claude Code's session id: the one /restart resumes. */
  claudeSessionId?: string;
  /**
   * The agent's process, and its tmux pane when it runs in one. Pi leaves the pid
   * out when it means nothing on this side (a container, A2T_PID_UNAVAILABLE).
   */
  pid?: number;
  pane?: string;
  modDir?: string;
  /** A topic the session already knew (Pi's per-session record): adopted when the directory has none. */
  legacyThreadId?: number;
  /** How many events the connection before this one took (Claude Code loaded the plugin again). */
  taken?: number;
};

/**
 * `quiet`: the directory is simply not enabled; the session stays idle without a notice.
 * `handover`: close() takes back messages for the session that follows (Pi).
 */
export type OpenResult = { ok: true; threadId?: number; notices: string[]; handover?: true } | { ok: false; reason: string; quiet?: true };

export type MenuCommand = { command: string; description: string };

/** Commands shown in the group's "/" menu (Claude Code). */
export const MENU_COMMANDS: readonly MenuCommand[] = [
  { command: "stop", description: "中断当前回合" },
  { command: "status", description: "模型、上下文、用量一览" },
  { command: "model", description: "切换模型（同时设为默认）" },
  { command: "effort", description: "调整思考强度（同时设为默认）" },
  { command: "commands", description: "执行你的技能和插件命令" },
  { command: "compact", description: "压缩上下文" },
  { command: "clear", description: "清空对话" },
  { command: "usage", description: "查看用量" },
  { command: "restart", description: "重启 Claude Code（仅 tmux）" },
];

export type GatewayDeps = {
  dataDir: string;
  /**
   * `thin`: the gateway reads the topic for the client (Claude Code: prompts,
   * commands, buttons). `rich`: it hands the client the raw updates of its topic
   * and the client answers Telegram itself (Pi).
   */
  mode?: "thin" | "rich";
  /** Shown in notices: "Claude Code", "Pi". */
  agentLabel?: string;
  /** Where the directory → topic map lives (default `<dataDir>/runtime/topics.json`). */
  topicsPath?: string;
  getConfig: () => TelegramConfig;
  api: <T>(method: string, body: Record<string, unknown>) => Promise<T>;
  transport: Pick<TelegramTransport, "sendText" | "sendChatAction" | "sendButtons" | "editText" | "answerCallbackQuery">;
  /** Start the detached helper that types the resume command into the pane. */
  startRestart?: (job: Omit<RestartJob, "logPath">) => void;
  /** The old process's argv, so its flags survive a restart. */
  readArgv?: (pid: number) => string[] | undefined;
  isPidAlive?: (pid: number) => boolean;
  /** Thin mode: the "/" menu, and the only commands accepted (default MENU_COMMANDS). */
  commands?: readonly MenuCommand[];
  /** Only enabled directories get a topic (`a2t enable claude`); all when left out. */
  isEnabled?: (cwd: string) => boolean;
  /**
   * Thin mode: download a photo or file for the session in `cwd`, returning its
   * local path (`fileName`: a file's own name). `signal` aborts after
   * DOWNLOAD_TIMEOUT_MS. Left out: both get a notice.
   */
  saveFile?: (cwd: string, fileId: string, fileName: string | undefined, signal: AbortSignal) => Promise<string>;
  /** How long an album waits for its next item (default ALBUM_WAIT_MS). */
  albumWaitMs?: number;
  now?: () => number;
  typingIntervalMs?: number;
  /**
   * After a restart of the gateway its sessions register again by themselves: until this time (ms since the
   * epoch), a message for the topic of one that is not back yet waits for it. Left out: nothing waits.
   */
  sessionsBackBy?: number;
  /** How often answers that are held back are tried again (default OUTBOX_RETRY_MS). */
  outboxRetryMs?: number;
  log?: (text: string) => void;
};

/** Media a thin client cannot take yet, by the field Telegram sets. */
const MEDIA_LABELS: ReadonlyArray<[keyof TelegramMessage, string]> = [
  ["photo", "图片"], ["document", "文件"], ["video", "视频"], ["audio", "音频"],
  ["voice", "语音"], ["animation", "动图"], ["sticker", "贴纸"],
];

function mediaOf(message: TelegramMessage): keyof TelegramMessage | undefined {
  return MEDIA_LABELS.find(([field]) => message[field] !== undefined)?.[0];
}

/**
 * Telegram never says how many items an album has: wait this long after each
 * item for the next, unless the album is already at Telegram's limit.
 */
const ALBUM_WAIT_MS = 5_000;
const ALBUM_MAX_ITEMS = 10;
/** The Bot API's limit on what a bot can download. */
const DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
/** Until a download ends, the Bot's other topics get nothing: a hanging one is given up. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** `fileId`: a photo or file the client can take; `fileName` and `size` for a file. */
type MediaItem = { media: keyof TelegramMessage; fileId?: string; fileName?: string; size?: number };
type MediaBatch = { cwd: string; chatId: number; threadId: number; captions: string[]; items: MediaItem[] };

/** Pi's older store may hold `threadId: null` for a create whose result was unknown: read as absent. */
type TopicStore = { version: 1; topics: Record<string, { threadId: number | null; cwd: string; updatedAt: string; state?: string }> };

type Session = OpenRequest & {
  cwd: string;
  threadId?: number;
  queue: GatewayEvent[];
  waiter?: (events: GatewayEvent[]) => void;
  /** What its last poll was answered with: surely received only once it polls again. */
  handed: GatewayEvent[];
  /** How many events its polls were answered with in all. */
  given: number;
  lastSeenAt: number;
  /** When it was replaced, or its poll connection broke without an answer (only for a rich session without a pid). */
  lostAt?: number;
  /** Pi goes on with another session: this one's topic and queue wait for it. */
  replaced?: boolean;
  typing?: ReturnType<typeof setInterval>;
  /** Rich clients report the button messages they sent, for callbacks that come without a thread. */
  messageIds: Set<number>;
};

type Pending = {
  connId: string;
  messageId: number;
  title: string;
  /** Button labels; the callback carries the index. */
  labels: string[];
  /** The label that asks for a typed answer instead of a tap. */
  textLabel?: string;
  /** Tapped `textLabel`: the next text in the topic is the answer. */
  awaitingText?: boolean;
  answer?: string;
  done?: boolean;
  waiters: Array<(result: PendingResult) => void>;
};

const TYPING_INTERVAL_MS = 4_500;
/** A session that has not polled for this long is gone (it polls every ≤ 20 s). */
export const SESSION_STALE_MS = 60_000;
/**
 * A session without a pid whose poll connection broke: gone unless it is back within this time
 * (it retries after 3 s). A replaced session waits as long for the next one.
 */
export const SESSION_LOST_MS = 10_000;
const RESTART_NEEDS_TMUX_TEXT = "只有在 tmux 里运行 claude 时才能用 /restart。Claude Code 没有退出。";
const PRIVATE_CHAT_TEXT = "请在论坛群里对应目录的话题中和我对话。";
const NOT_ENABLED_TEXT = "此目录未开启 Telegram（在该目录运行 a2t enable pi、claude 或 codex）。";
const NO_USER_TEXT = "还没有设置你的 Telegram 用户 ID：在终端运行 a2t setup（pi、claude 或 codex），然后 a2t gateway restart。";

/** Same key as the Pi adapter: `telegram:<bot id>`, else a token hash. */
export const botKey = forumBotId;

/**
 * Final answers that could not reach Telegram because the network or Telegram
 * was down, or its rate limit outlasted every try: kept in memory (a gateway
 * restart drops them), at most this many, oldest dropped first, and tried again
 * every OUTBOX_RETRY_MS until they go through.
 */
const OUTBOX_LIMIT = 50;
const OUTBOX_RETRY_MS = 5_000;
/** Telegram's server can also fail on one message alone: that one is given up after this time, as the others wait behind it. */
const SERVER_FAILURE_LIMIT_MS = 60 * 60_000;
/**
 * `rich`: the same answer as a Rich Message, when it has a table (the transport falls back to `html`).
 * `failingSince`: when Telegram's server began to fail on it, every time since.
 */
type HeldAnswer = { chatId: number; threadId: number; html: string; rich?: string; at: number; failingSince?: number };

/** Said above an answer that comes late: why, and how old it is. */
function lateNote(why: string, ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  return `（${why}，补发${minutes < 1 ? "不到 1 分钟" : ` ${minutes} 分钟`}前的回复）`;
}

function isThreadGone(error: unknown): boolean {
  return /thread not found|TOPIC_DELETED|TOPIC_CLOSED/i.test(error instanceof Error ? error.message : String(error));
}

/** `~/main` inside home, else the absolute path (as Codex shows it). */
function shownDir(cwd: string): string {
  const home = homedir();
  return cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
}

function defaultPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * The only Telegram poller for one Bot. Each agent session connects, gets the
 * forum topic of its launch directory, and polls for what Telegram sent there.
 */
export class BotGateway {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();
  /** Albums still collecting, by topic and media group. */
  private readonly albums = new Map<string, MediaBatch & { timer?: ReturnType<typeof setTimeout> }>();
  /** Claude sessions that asked for /restart: say "restarted" when they open again. */
  private readonly restarting = new Set<string>();
  /** The Claude session last announced in each directory's topic: its reconnects stay quiet. */
  private readonly announced = new Map<string, string>();
  /** Answers held back (`why`: see heldBackBy), oldest first. */
  private readonly outbox: Array<HeldAnswer & { why: string }> = [];
  private outboxTimer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  /** The last task of each queue (see inTurn). */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: GatewayDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private get rich(): boolean { return this.deps.mode === "rich"; }
  private get label(): string { return this.deps.agentLabel ?? "Claude Code"; }
  private get commands(): readonly MenuCommand[] { return this.deps.commands ?? MENU_COMMANDS; }
  private alive(pid: number): boolean { return (this.deps.isPidAlive ?? defaultPidAlive)(pid); }

  /** Tasks of the same queue run one after another, also when the one before failed. */
  private inTurn<T>(queue: string, task: () => Promise<T>): Promise<T> {
    const turn = (this.queues.get(queue) ?? Promise.resolve()).then(task, task);
    this.queues.set(queue, turn);
    const done = () => { if (this.queues.get(queue) === turn) this.queues.delete(queue); };
    turn.then(done, done);
    return turn;
  }

  /**
   * What the gateway itself says while it handles an update: Telegram's rate
   * limit can hold it back for a minute, and every topic of the Bot would wait.
   */
  private inBackground(sending: Promise<unknown>): void {
    void sending.catch(error => this.deps.log?.(`notice not sent: ${String(error)}`));
  }

  // ── Topics: one per launch directory, kept across restarts ──────────────

  private get topicsPath(): string { return this.deps.topicsPath ?? join(runtimeDir(this.deps.dataDir), "topics.json"); }

  private async readTopics(): Promise<TopicStore> {
    try {
      const parsed = JSON.parse(await readFile(this.topicsPath, "utf8")) as TopicStore;
      if (parsed?.version === 1 && parsed.topics && typeof parsed.topics === "object") return parsed;
    } catch { /* missing or corrupt: start empty */ }
    return { version: 1, topics: {} };
  }

  private async writeTopics(store: TopicStore): Promise<void> {
    await mkdir(join(this.topicsPath, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.topicsPath}.tmp`;
    await writeFile(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, this.topicsPath);
  }

  /** Read, change and write in one turn: sessions register at the same moment, and would undo each other's change. */
  private changeTopics(change: (topics: TopicStore["topics"]) => void): Promise<void> {
    return this.inTurn("topics", async () => {
      const store = await this.readTopics();
      change(store.topics);
      await this.writeTopics(store);
    });
  }

  /** Undefined without a forum group or a paired user: there are no topics then. */
  private topicKey(cwd: string): string | undefined {
    const config = this.deps.getConfig();
    if (!config.botToken || config.forumChatId === undefined || config.allowedUserId === undefined) return undefined;
    return forumTopicKey(botKey(config.botToken), config.forumChatId, cwd);
  }

  private async recordedTopic(key: string | undefined): Promise<number | undefined> {
    const threadId = key === undefined ? undefined : (await this.readTopics()).topics[key]?.threadId;
    return typeof threadId === "number" ? threadId : undefined;
  }

  /** Find or create the directory's topic. */
  private async ensureTopic(session: Session): Promise<number | undefined> {
    const config = this.deps.getConfig();
    const key = this.topicKey(session.cwd);
    if (key === undefined) return undefined;
    const record = (threadId: number) => this.changeTopics(topics => {
      topics[key] = { threadId, cwd: session.cwd, updatedAt: new Date(this.now()).toISOString() };
    });
    const known = await this.recordedTopic(key);
    const legacy = session.legacyThreadId !== undefined && Number.isSafeInteger(session.legacyThreadId)
      && session.legacyThreadId > 0 ? session.legacyThreadId : undefined;
    const candidate = known ?? legacy;
    if (candidate !== undefined && await this.topicExists(config.forumChatId!, candidate)) {
      if (known !== candidate) await record(candidate);
      return (session.threadId ??= candidate); // an answer may have moved it to a new topic meanwhile
    }
    // In turn: who comes while the topic is being made (the client registered again, an answer found the
    // old one deleted) takes the new one instead of making another.
    return this.inTurn(key, async () => {
      const made = await this.recordedTopic(key);
      if (made !== undefined && made !== candidate) return (session.threadId = made);
      const name = forumTopicName(session.cwd);
      const created = await this.deps.api<{ message_thread_id: number }>("createForumTopic", { chat_id: config.forumChatId, name });
      await record(created.message_thread_id);
      this.push(session, { type: "log", text: `Telegram 话题已创建：${name}` });
      return (session.threadId = created.message_thread_id);
    });
  }

  /**
   * Reopen the topic (a closed one opens again; an open one answers TOPIC_NOT_MODIFIED).
   * False only when Telegram says it was deleted; other errors keep the topic.
   */
  private async topicExists(chatId: number, threadId: number): Promise<boolean> {
    try {
      await this.deps.api("reopenForumTopic", { chat_id: chatId, message_thread_id: threadId });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/TOPIC_ID_INVALID|MESSAGE_THREAD_INVALID|thread not found|TOPIC_DELETED/i.test(text)) return false;
    }
    return true;
  }

  /** Telegram says the topic `threadId` is gone; the check at registering may have made a new one by now. */
  private async forgetTopic(session: Session, threadId: number): Promise<void> {
    const key = this.topicKey(session.cwd);
    if (session.threadId === threadId) session.threadId = undefined;
    if (key === undefined) return;
    await this.changeTopics(topics => { if (topics[key]?.threadId === threadId) delete topics[key]; });
  }

  private async topicCwd(threadId: number): Promise<string | undefined> {
    const store = await this.readTopics();
    return Object.values(store.topics).find(t => t.threadId === threadId)?.cwd;
  }

  // ── Sessions ────────────────────────────────────────────────────────────

  async open(request: OpenRequest): Promise<OpenResult> {
    const cwd = resolve(request.cwd);
    if (this.deps.isEnabled && !this.deps.isEnabled(cwd)) {
      return { ok: false, quiet: true, reason: NOT_ENABLED_TEXT };
    }
    const previous = this.sessions.get(request.connId);
    const queue = previous?.queue ?? [];
    let threadId = previous?.threadId;
    for (const other of [...this.sessions.values()]) {
      if (other === previous) continue;
      const replaces = other.replaced && other.pid === request.pid;
      if (other.cwd !== cwd) {
        // Pi went on in another directory (/cd): nobody follows in the old one. Without a pid it may be another Pi.
        if (replaces && request.pid !== undefined) this.drop(other);
        continue;
      }
      const sameClaude = !!request.claudeSessionId && other.claudeSessionId === request.claudeSessionId;
      // The session this one replaces leaves it the topic and what came in meanwhile. So does its own
      // earlier connection from the same process (Claude Code loaded the plugin again).
      if (replaces || (sameClaude && request.pid !== undefined && other.pid === request.pid)) {
        if (request.taken !== undefined) { // it goes on with those; the rest never reached it
          const missing = other.given - request.taken;
          queue.push(...other.handed.slice(other.handed.length - missing));
          other.handed = [];
        }
        queue.push(...other.queue.splice(0));
        threadId = other.threadId;
      }
      if (replaces || sameClaude || this.isGone(other)) { this.drop(other); continue; }
      return { ok: false, reason: `此目录已有另一个 ${this.label} 会话接入 Telegram；同一目录只接一个会话。` };
    }
    const session: Session = { ...request, cwd, threadId, queue, handed: [], given: 0, lastSeenAt: this.now(),
      messageIds: previous?.messageIds ?? new Set() };
    if (previous) this.drop(previous, false);
    this.sessions.set(request.connId, session);

    const notices: string[] = [];
    if (this.deps.getConfig().allowedUserId === undefined) notices.push(NO_USER_TEXT);
    // From here on it is served in the recorded topic. Whether that one still exists, Telegram can take a while
    // to say: after a gateway restart it answers the checks of many sessions a few at a time. Claude Code goes
    // on meanwhile; Pi and Codex use the topic as soon as this returns, so they wait.
    session.threadId ??= await this.recordedTopic(this.topicKey(cwd));
    const waits = this.rich || !request.claudeSessionId || session.threadId === undefined;
    const checked = this.ensureTopic(session).catch(error => {
      session.threadId = undefined;
      this.announced.delete(cwd);
      const text = `Telegram 话题创建失败：${String(error)}`;
      if (waits) notices.push(text);
      else this.push(session, { type: "log", text });
    });
    if (waits) await checked;
    let notice = "";
    if (request.claudeSessionId && this.restarting.delete(request.claudeSessionId)) notice = "Claude Code 已重启，对话已接上。";
    else if (!this.rich && request.claudeSessionId && this.announced.get(cwd) !== request.claudeSessionId) {
      // Pi (rich) posts its own divider; Codex says it in codex.ts.
      notice = `${this.label} 会话已接入。本话题对应目录 ${shownDir(cwd)}`;
    }
    // Not awaited: Telegram's rate limit can hold it longer than Claude Code waits for this reply (30 s).
    if (notice) void checked.then(() => this.noticeTo(session, notice)).catch(() => undefined);
    if (!this.rich && request.claudeSessionId && session.threadId !== undefined) this.announced.set(cwd, request.claudeSessionId);
    return { ok: true, ...(session.threadId === undefined ? {} : { threadId: session.threadId }), notices,
      ...(this.rich ? { handover: true } : {}) };
  }

  /**
   * Long-poll: queued events at once, else wait up to `timeoutMs`. A rich client
   * also reports the ids of button messages it sent since its last poll. `left`
   * aborts when the client goes away before this poll was answered.
   */
  poll(connId: string, timeoutMs: number, messageIds: readonly number[] = [], left?: AbortSignal,
  ): Promise<{ events: GatewayEvent[] } | { unknown: true }> {
    const session = this.sessions.get(connId);
    if (!session || session.replaced) return Promise.resolve({ unknown: true });
    session.handed = [];
    if (this.disabledNow(session)) return Promise.resolve({ unknown: true });
    session.lastSeenAt = this.now();
    session.lostAt = undefined;
    for (const id of messageIds) if (Number.isSafeInteger(id) && id > 0) session.messageIds.add(id);
    while (session.messageIds.size > 256) session.messageIds.delete(session.messageIds.values().next().value!);
    session.waiter?.([]);
    const hand = (events: GatewayEvent[]) => {
      session.handed = events;
      session.given += events.length;
      return { events };
    };
    if (session.queue.length > 0) return Promise.resolve(hand(session.queue.splice(0)));
    return new Promise(done => {
      const timer = setTimeout(() => finish([]), timeoutMs);
      const finish = (events: GatewayEvent[]) => {
        clearTimeout(timer);
        if (session.waiter === finish) session.waiter = undefined;
        session.lastSeenAt = this.now();
        done(hand(events));
      };
      session.waiter = finish;
      // The client is gone: what comes in now waits in the queue, for its next poll or for `drop` to report.
      // For a rich one without a pid this is also the first sign that the session itself is gone.
      left?.addEventListener("abort", () => {
        if (session.waiter !== finish) return;
        finish([]);
        if (this.rich && session.pid === undefined) session.lostAt = this.now();
      }, { once: true });
    });
  }

  /**
   * The session says goodbye, with the updates it got but did not handle. `replaced`: Pi goes on
   * with another one (/new, /reload …), which takes over the topic and the messages meant for it.
   */
  close(connId: string, replaced = false, unhandled: readonly TelegramUpdate[] = []): void {
    const session = this.sessions.get(connId);
    if (!session) return;
    session.waiter?.([]);
    const order = (event: GatewayEvent) => event.type === "update" ? event.update.update_id : 0;
    session.queue = [...unhandled.map(update => ({ type: "update" as const, update })), ...session.queue]
      .sort((a, b) => order(a) - order(b));
    if (!replaced) return this.drop(session);
    session.handed = []; // it hands those back itself
    session.replaced = true;
    session.lostAt = this.now();
  }

  /**
   * `a2t disable` took the directory off: drop its session now and say so in the
   * topic. The client then registers again and is refused until `a2t enable`.
   */
  private disabledNow(session: Session): boolean {
    if (!this.deps.isEnabled || this.deps.isEnabled(session.cwd)) return false;
    this.drop(session);
    const chatId = this.deps.getConfig().forumChatId;
    if (session.threadId !== undefined && chatId !== undefined) {
      void this.deps.transport.sendText(chatId, escapeHtml(`此目录已关闭 Telegram（a2t disable），${this.label} 会话不再接收消息。`),
        session.threadId).catch(() => undefined);
    }
    return true;
  }

  /** Its process ended, or its connection broke (without a pid) or it was replaced, and nobody came back in time. */
  private isGone(session: Session): boolean {
    if (session.pid !== undefined && !this.alive(session.pid)) return true;
    return session.lostAt !== undefined && this.now() - session.lostAt >= SESSION_LOST_MS;
  }

  /** Drop sessions whose agent is gone, that stopped polling (killed without a goodbye), or whose directory was disabled. */
  reap(): void {
    for (const session of [...this.sessions.values()]) {
      if (this.disabledNow(session)) continue;
      if (this.isGone(session) || (!session.waiter && this.now() - session.lastSeenAt > SESSION_STALE_MS)) this.drop(session);
    }
  }

  get sessionCount(): number { return this.sessions.size; }

  /** Online sessions with their topics (Pi's "online sessions" menu). */
  listSessions(): Array<{ cwd: string; threadId?: number; sessionId?: string; pid?: number }> {
    return [...this.sessions.values()].map(s => ({ cwd: s.cwd,
      ...(s.threadId === undefined ? {} : { threadId: s.threadId }),
      ...(s.claudeSessionId === undefined ? {} : { sessionId: s.claudeSessionId }),
      ...(s.pid === undefined ? {} : { pid: s.pid }) }));
  }

  /** A notice for every connected session's own transcript (e.g. a polling conflict). */
  broadcastLog(text: string): void {
    for (const session of this.sessions.values()) this.push(session, { type: "log", text });
  }

  private drop(session: Session, removeFromMap = true): void {
    this.stopTyping(session);
    session.waiter?.([]);
    if (!removeFromMap) return;
    if (this.sessions.get(session.connId) === session) this.sessions.delete(session.connId);
    // Messages it did not take any more: nobody handled them, so say so.
    const unread = [...session.handed, ...session.queue]
      .filter(e => e.type === "update" ? e.update.message : e.type !== "log").length;
    if (unread > 0) {
      void this.noticeTo(session, `${this.label} 会话已断开，有 ${unread} 条消息没有处理，请重新发送。`).catch(() => undefined);
    }
    for (const [id, entry] of this.pending) {
      if (entry.connId === session.connId) this.resolveElsewhere(id);
    }
  }

  private push(session: Session, event: GatewayEvent): void {
    session.queue.push(event);
    if (session.waiter) session.waiter(session.queue.splice(0));
  }

  private sessionForThread(threadId: number | undefined): Session | undefined {
    if (threadId === undefined) return undefined;
    return [...this.sessions.values()].find(s => s.threadId === threadId);
  }

  /**
   * The session an update of this topic is for, which may have to register again first. The updates after it
   * wait too: that keeps their order, and the next gateway gets them all again should this one stop meanwhile.
   */
  private async awaitedSession(threadId: number): Promise<Session | undefined> {
    while (!this.sessionForThread(threadId) && this.now() < (this.deps.sessionsBackBy ?? 0) && await this.topicCwd(threadId)) {
      await new Promise(done => setTimeout(done, 100));
    }
    return this.sessionForThread(threadId);
  }

  // ── Telegram → sessions ─────────────────────────────────────────────────

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (this.rich && await this.handleRichUpdate(update)) return;
    if (update.callback_query) {
      await this.handleCallback(update.callback_query);
      return;
    }
    const message = update.message;
    if (!message?.chat?.id) return;
    const config = this.deps.getConfig();
    const userId = message.from?.id;
    const chatId = message.chat.id;

    if (message.chat.type === "private") {
      // Only the configured user gets a pointer to the group; others are ignored.
      if (userId !== undefined && userId === config.allowedUserId) this.inBackground(this.deps.transport.sendText(chatId, PRIVATE_CHAT_TEXT));
      return;
    }

    if (chatId !== config.forumChatId || userId === undefined || userId !== config.allowedUserId) return;
    const threadId = message.message_thread_id;
    const media = mediaOf(message);
    const text = (message.text ?? message.caption)?.trim() ?? "";
    if (threadId === undefined || (!text && !media)) return;
    const session = await this.awaitedSession(threadId);
    if (!session) {
      await this.sayOffline(chatId, threadId);
      return;
    }
    if (media) {
      await this.promptWithMedia(session, chatId, threadId, message, media, text);
      return;
    }
    for (const [id, entry] of this.pending) {
      if (entry.connId === session.connId && entry.awaitingText && !entry.done && !text.startsWith("/")) {
        this.settle(id, entry, text);
        return;
      }
    }
    const command = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s|$)/)?.[1];
    if (command !== undefined && !this.commands.some(c => c.command === command)) {
      this.inBackground(this.deps.transport.sendText(chatId, `暂不支持这个命令。可用：${this.commands.map(c => `/${c.command}`).join(" ")}`, threadId));
    } else if (command === "stop") this.push(session, { type: "abort" });
    else if (SESSION_COMMANDS.has(command ?? "")) this.push(session, { type: "command", name: command as ClaudeMenuCommand });
    else if (command === "usage") this.push(session, { type: "usage" });
    else if (command === "restart") {
      if (session.pane && session.pid !== undefined) this.push(session, { type: "restart" });
      else this.inBackground(this.deps.transport.sendText(chatId, RESTART_NEEDS_TMUX_TEXT, threadId));
    } else this.push(session, { type: "prompt", text });
  }

  /** Nobody serves this topic: say so, when it is the topic of a directory. */
  private async sayOffline(chatId: number, threadId: number): Promise<void> {
    const cwd = await this.topicCwd(threadId);
    if (cwd) this.inBackground(this.deps.transport.sendText(chatId, escapeHtml(`目录 ${cwd} 现在没有在线的 ${this.label} 会话，本条未处理。`), threadId));
  }

  /** One message, or one item of an album: an album is collected first and handled as one message. */
  private async promptWithMedia(session: Session, chatId: number, threadId: number, message: TelegramMessage,
    media: keyof TelegramMessage, caption: string): Promise<void> {
    const photo = message.photo?.reduce((best, current) => (current.file_size ?? -1) > (best.file_size ?? -1) ? current : best);
    const doc = message.document;
    const item: MediaItem = media === "photo" && photo ? { media, fileId: photo.file_id }
      : media === "document" && doc ? { media, fileId: doc.file_id, fileName: doc.file_name, size: doc.file_size }
      : { media };
    const group = message.media_group_id;
    if (group === undefined) {
      await this.deliverMedia({ cwd: session.cwd, chatId, threadId, captions: [caption], items: [item] });
      return;
    }
    const key = `${threadId}\n${group}`;
    const album = this.albums.get(key) ?? { cwd: session.cwd, chatId, threadId, captions: [], items: [] };
    this.albums.set(key, album);
    album.captions.push(caption);
    album.items.push(item);
    clearTimeout(album.timer);
    const flush = () => { this.albums.delete(key); return this.deliverMedia(album); };
    if (album.items.length >= ALBUM_MAX_ITEMS) await flush();
    else album.timer = setTimeout(() => void flush().catch(() => undefined), this.deps.albumWaitMs ?? ALBUM_WAIT_MS);
  }

  /** Photos and files become one prompt naming their local copies (with the captions); other media only get a notice. */
  private async deliverMedia({ cwd, chatId, threadId, captions, items }: MediaBatch): Promise<void> {
    const save = this.deps.saveFile;
    const files = save ? items.filter(item => item.fileId !== undefined) : [];
    const skipped = [...new Set(items.filter(item => !files.includes(item))
      .map(item => MEDIA_LABELS.find(([field]) => field === item.media)?.[1] ?? "这类消息"))];
    const notices: string[] = [];
    if (skipped.length > 0) notices.push(`${this.label} 暂不支持${skipped.join("、")}，${files.length > 0 ? "已跳过" : "本条未处理"}。`);
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new Error("1 分钟内没有下载完")), DOWNLOAD_TIMEOUT_MS);
    const saved = await Promise.allSettled(files.map(file => (file.size ?? 0) > DOWNLOAD_LIMIT_BYTES
      ? Promise.reject(new Error(`文件太大（${(file.size! / 1024 / 1024).toFixed(1)} MB），Telegram 只允许机器人下载 20 MB 以内的文件`))
      : save!(cwd, file.fileId!, file.fileName, limit.signal)));
    clearTimeout(timer);
    const lines: string[] = [];
    saved.forEach((result, index) => {
      const file = files[index]!;
      const kind = file.media === "photo" ? "图片" : "文件";
      const which = files.length > 1 ? ` ${index + 1}/${files.length}` : "";
      if (result.status === "fulfilled") lines.push(`[Telegram ${kind}${which}] ${file.fileName ? `${file.fileName} → ` : ""}${result.value}`);
      else {
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        const unit = file.media === "photo" ? "张" : "个";
        notices.push(files.length > 1 ? `第${which} ${unit}${kind}下载失败：${reason}` : `${kind}下载失败，本条未处理：${reason}`);
      }
    });
    if (lines.length > 0) {
      // Collecting and downloading took a while: it goes to whoever serves the topic now.
      const session = this.sessionForThread(threadId);
      if (session) this.push(session, { type: "prompt", text: [...captions, ...lines].filter(Boolean).join("\n") });
      else await this.sayOffline(chatId, threadId);
    }
    if (notices.length > 0) this.inBackground(this.deps.transport.sendText(chatId, escapeHtml(notices.join("\n")), threadId));
  }

  /**
   * Rich mode: hand an authorized update from a session's topic to that session
   * untouched. Returns false for what the shared path still handles (private
   * chats: one shared reply for every agent).
   */
  private async handleRichUpdate(update: TelegramUpdate): Promise<boolean> {
    const query = update.callback_query;
    const message = query?.message ?? update.message;
    if (!message?.chat || message.chat.type === "private") return false;
    const config = this.deps.getConfig();
    const from = query?.from ?? update.message?.from;
    if (message.chat.id !== config.forumChatId || from?.id === undefined || from.id !== config.allowedUserId) return true;
    const threadId = message.message_thread_id;
    const session = threadId !== undefined ? await this.awaitedSession(threadId)
      : query ? [...this.sessions.values()].find(s => s.messageIds.has(message.message_id)) : undefined;
    if (!session) {
      const cwd = threadId === undefined ? undefined : await this.topicCwd(threadId);
      const text = `目录 ${cwd} 现在没有在线的 ${this.label} 会话，本条未处理。`;
      if (query) this.inBackground(this.deps.transport.answerCallbackQuery(query.id, cwd ? text.slice(0, 180) : "已过期"));
      else if (cwd) this.inBackground(this.deps.transport.sendText(config.forumChatId!, escapeHtml(text), threadId));
      return true;
    }
    // Telegram can omit the thread on callbacks: restore it from the session's own message.
    const routed = query && threadId === undefined
      ? { ...update, callback_query: { ...query, message: { ...message, message_thread_id: session.threadId } } }
      : update;
    this.push(session, { type: "update", update: routed });
    return true;
  }

  /** Register the "/" menu for the forum group only. */
  async registerCommands(): Promise<void> {
    const config = this.deps.getConfig();
    if (config.forumChatId === undefined) return;
    await this.deps.api("setMyCommands", { commands: this.commands, scope: { type: "chat", chat_id: config.forumChatId } });
  }

  // ── Sessions → Telegram ─────────────────────────────────────────────────

  private async noticeTo(session: Session, text: string): Promise<void> {
    const config = this.deps.getConfig();
    if (session.threadId === undefined || config.forumChatId === undefined) return;
    await this.deps.transport.sendText(config.forumChatId, escapeHtml(text), session.threadId);
  }

  /** Plain text to the session's topic (command results, usage). */
  async notice(connId: string, text: string): Promise<void> {
    const session = this.sessions.get(connId);
    if (session) await this.noticeTo(session, text);
  }

  turnStarted(connId: string): void {
    const session = this.sessions.get(connId);
    const config = this.deps.getConfig();
    if (!session || session.threadId === undefined || config.forumChatId === undefined || session.typing) return;
    const chatId = config.forumChatId;
    const send = () => { void this.deps.transport.sendChatAction(chatId, "typing", session.threadId); };
    send();
    session.typing = setInterval(send, this.deps.typingIntervalMs ?? TYPING_INTERVAL_MS);
    session.typing.unref?.();
  }

  private stopTyping(session: Session): void {
    if (session.typing) clearInterval(session.typing);
    session.typing = undefined;
  }

  /**
   * `/turn-complete`: take a finished answer over from Claude Code, or from Pi when that could not send it itself.
   * They keep it and bring it again after the next registration only when told `unknown`. So the reply comes
   * within `timeoutMs`, also while Telegram holds the message back, and for a refused answer too: another try
   * would be refused as well. `held`: answers still wait here, so Pi brings the next ones too, for their order.
   */
  async takeAnswer(connId: string, answer: string, isAborted: boolean, ageMs: number, timeoutMs: number,
  ): Promise<{ unknown?: true; held?: true }> {
    if (!this.sessions.has(connId)) return { unknown: true };
    let isHeld = true;
    const sending = this.turnCompleted(connId, answer, isAborted, ageMs)
      .catch(error => this.deps.log?.(`answer not sent: ${String(error)}`))
      .then(() => { isHeld = this.outbox.length > 0; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([sending, new Promise(done => { timer = setTimeout(done, timeoutMs); })]);
    clearTimeout(timer);
    return isHeld ? { held: true } : {};
  }

  /** `ageMs`: how long ago the turn ended, when its answer had to wait for the gateway. */
  async turnCompleted(connId: string, answer: string, isAborted: boolean, ageMs = 0): Promise<void> {
    const session = this.sessions.get(connId);
    if (!session) return;
    this.stopTyping(session);
    const text = answer.trim() || (isAborted ? "（已中断）" : "（本回合没有文字回复）");
    // In turn: of two answers that Telegram's rate limit holds back, either could go first.
    await this.inTurn(`answers ${connId}`, () => this.deliver(session, text, ageMs));
  }

  private async deliver(session: Session, text: string, ageMs: number): Promise<void> {
    const config = this.deps.getConfig();
    if (session.threadId === undefined || config.forumChatId === undefined) return;
    const html = markdownToTelegramHtml(text);
    const rich = richMarkdownForTables(text);
    const held: HeldAnswer = { chatId: config.forumChatId, threadId: session.threadId, html, rich, at: this.now() - ageMs };
    const note = ageMs < 60_000 ? undefined : lateNote("网关中断", ageMs);
    // Answers still waiting go first, so the topic keeps their order.
    if (this.outbox.length > 0) {
      this.hold(held, this.outbox.at(-1)!.why);
      await this.flushOutbox();
      return;
    }
    try {
      await this.send(held, note);
    } catch (error) {
      const why = heldBackBy(error);
      if (why) { this.hold(held, why); return; }
      if (!isThreadGone(error) || this.rich) throw error; // Pi would go on in the old topic
      // The topic was deleted in Telegram: make a new one and send there once.
      await this.forgetTopic(session, held.threadId);
      const threadId = session.threadId ?? await this.ensureTopic(session);
      if (threadId !== undefined) await this.send({ ...held, threadId }, note);
    }
  }

  private send({ chatId, threadId, html, rich }: HeldAnswer, note?: string): Promise<unknown> {
    return this.deps.transport.sendText(chatId, note ? `${escapeHtml(note)}\n${html}` : html, threadId, undefined,
      note && rich ? `${note}\n\n${rich}` : rich);
  }

  private hold(answer: HeldAnswer, why: string): void {
    this.outbox.push({ ...answer, why });
    if (this.outbox.length > OUTBOX_LIMIT) {
      this.outbox.splice(0, this.outbox.length - OUTBOX_LIMIT);
      this.deps.log?.(`outbox full: dropped the oldest held answer`);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.outboxTimer || this.outbox.length === 0) return;
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = undefined;
      void this.flushOutbox();
    }, this.deps.outboxRetryMs ?? OUTBOX_RETRY_MS);
    this.outboxTimer.unref?.();
  }

  /** Answers held back (count). */
  get heldAnswers(): number { return this.outbox.length; }

  /** Send the held answers in order; stops at the next one that is held back again, and tries again later. */
  flushOutbox(): Promise<void> {
    this.flushing ??= this.sendHeld().finally(() => { this.flushing = undefined; this.scheduleFlush(); });
    return this.flushing;
  }

  private async sendHeld(): Promise<void> {
    let sent = 0;
    while (this.outbox.length > 0) {
      const answer = this.outbox[0]!;
      try {
        await this.send(answer, lateNote(answer.why, this.now() - answer.at));
        sent += 1;
      } catch (error) {
        answer.failingSince = isServerFailure(error) ? answer.failingSince ?? this.now() : undefined;
        if (heldBackBy(error) && this.now() - (answer.failingSince ?? this.now()) < SERVER_FAILURE_LIMIT_MS) break;
        // Telegram refused it (topic deleted, …): it will not go through later either.
        this.deps.log?.(`held answer dropped: ${String(error)}`);
      }
      this.outbox.shift();
    }
    if (sent > 0) this.deps.log?.(`resent ${sent} held answer(s)${this.outbox.length ? `, ${this.outbox.length} still held` : ""}`);
  }

  /**
   * Show a question with one button per label in the session's topic. `shown` is
   * false when there is no topic to show it in, or Telegram refuses it (the
   * terminal then answers alone); with `held` it is to be asked for again.
   * `shownIn`: the message that shows it already, as an earlier gateway sent it.
   */
  openPrompt(connId: string, id: string, title: string, body: string, labels: string[], textLabel?: string,
    shownIn?: number): Promise<{ shown: true; messageId: number } | { shown: false; held?: true }> {
    // In turn: while Telegram's rate limit holds it back, the session already asks for it again.
    return this.inTurn(`card ${id}`, async () => {
      const session = this.sessions.get(connId);
      const config = this.deps.getConfig();
      if (!session || session.threadId === undefined || config.forumChatId === undefined || !id || labels.length === 0) return { shown: false };
      const known = this.pending.get(id);
      if (known) return known.connId === connId ? { shown: true, messageId: known.messageId } : { shown: false };
      let messageId = shownIn;
      if (messageId === undefined) {
        const rows = labels.map((text, index) => [{ text, value: `p:${id}:${index}` }]);
        const text = body ? `<b>${escapeHtml(title)}</b>\n<pre>${escapeHtml(body.slice(0, 1500))}</pre>` : `<b>${escapeHtml(title)}</b>`;
        try {
          messageId = (await this.deps.transport.sendButtons(config.forumChatId, text, rows, session.threadId)).message_id;
        } catch (error) {
          if (heldBackBy(error)) return { shown: false, held: true };
          this.deps.log?.(`question not shown: ${String(error)}`);
          return { shown: false };
        }
      }
      // Whether `textLabel` was tapped before, only the earlier gateway knew: a text then counts as the answer.
      this.pending.set(id, { connId, messageId, title, labels, waiters: [],
        ...(textLabel && labels.includes(textLabel) ? { textLabel, awaitingText: shownIn !== undefined } : {}) });
      return { shown: true, messageId };
    });
  }

  /** Long-poll for the Telegram answer; `{ pending }` after `timeoutMs`. */
  wait(id: string, timeoutMs: number): Promise<PendingResult> {
    const entry = this.pending.get(id);
    if (!entry) return Promise.resolve({ cancelled: true });
    if (entry.answer !== undefined) {
      this.pending.delete(id);
      return Promise.resolve({ answer: entry.answer });
    }
    return new Promise(done => {
      const timer = setTimeout(() => {
        entry.waiters = entry.waiters.filter(w => w !== deliver);
        done({ pending: true });
      }, timeoutMs);
      const deliver = (result: PendingResult) => { clearTimeout(timer); done(result); };
      entry.waiters.push(deliver);
    });
  }

  /** Change what a question's message says. Nobody waits for it, and a later change never comes first. */
  private editCard(id: string, entry: Pending, html: string): void {
    const chatId = this.deps.getConfig().forumChatId;
    if (chatId === undefined) return;
    this.inBackground(this.inTurn(`card ${id}`, () =>
      this.deps.transport.editText(chatId, entry.messageId, `<b>${escapeHtml(entry.title)}</b>\n${html}`)));
  }

  /** The terminal answered first (or the call went away): take the buttons back. */
  resolveElsewhere(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.done = true;
    for (const waiter of entry.waiters.splice(0)) waiter({ cancelled: true });
    if (entry.answer === undefined) this.editCard(id, entry, "已在终端处理。");
  }

  private async handleCallback(query: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    const config = this.deps.getConfig();
    const match = query.data?.match(/^p:([\w-]{1,40}):(\d+)$/);
    if (!match) return;
    if (query.from?.id === undefined || query.from.id !== config.allowedUserId || query.message?.chat?.id !== config.forumChatId) {
      this.inBackground(this.deps.transport.answerCallbackQuery(query.id));
      return;
    }
    // As in awaitedSession: after a restart, its session first has to bring the question here again.
    while (!this.pending.has(match[1]!) && this.now() < (this.deps.sessionsBackBy ?? 0)) await new Promise(done => setTimeout(done, 100));
    const entry = this.pending.get(match[1]!);
    const label = entry?.labels[Number(match[2])];
    if (!entry || entry.done || entry.answer !== undefined || label === undefined) {
      this.inBackground(this.deps.transport.answerCallbackQuery(query.id, entry ? "已处理" : "这张卡片已处理或已失效，请看终端。"));
      return;
    }
    this.inBackground(this.deps.transport.answerCallbackQuery(query.id, label));
    if (label === entry.textLabel) {
      entry.awaitingText = true;
      this.editCard(match[1]!, entry, "请直接在话题里发送你的回答。");
      return;
    }
    this.settle(match[1]!, entry, label);
  }

  private settle(id: string, entry: Pending, answer: string): void {
    entry.answer = answer;
    entry.awaitingText = false;
    this.editCard(id, entry, `→ ${escapeHtml(answer)}`);
    if (entry.waiters.length > 0) {
      this.pending.delete(id);
      for (const waiter of entry.waiters.splice(0)) waiter({ answer });
    }
  }

  // ── /restart ────────────────────────────────────────────────────────────

  /**
   * Hand the restart to a detached helper (it outlives Claude Code) and tell
   * the topic. The mod exits Claude Code only when this returns true.
   */
  async prepareRestart(connId: string, claudeSessionId: string): Promise<boolean> {
    const session = this.sessions.get(connId);
    if (!session) return false;
    session.handed = []; // it took the /restart, and may leave without another poll
    if (!session.pane || session.pid === undefined || !session.modDir || !claudeSessionId || !this.deps.startRestart) {
      await this.noticeTo(session, "无法重启：不在 tmux 中，或缺少会话信息。Claude Code 没有退出。");
      return false;
    }
    const argv = this.deps.readArgv?.(session.pid);
    this.deps.startRestart({ pid: session.pid, pane: session.pane, cwd: session.cwd, modDir: session.modDir,
      sessionId: claudeSessionId, ...(argv?.length ? { argv } : {}) });
    this.restarting.add(claudeSessionId);
    void this.noticeTo(session, "正在重启 Claude Code…").catch(() => undefined); // not awaited, as in open()
    return true;
  }
}

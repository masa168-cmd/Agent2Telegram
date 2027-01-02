// Pi's side of the agent2telegram gateway (rich client). The gateway alone polls
// the Bot and hands this session the raw updates of its directory's topic; Pi
// answers Telegram itself, as before. One instance per loaded Pi session.
import { request } from "node:http";
import type { TelegramUpdate } from "../core/types.ts";

export type GatewayOpen = {
  cwd: string;
  /** Pi's session id: shown in the gateway's online list. */
  claudeSessionId?: string;
  /** Left out when it means nothing to the gateway (A2T_PID_UNAVAILABLE). */
  pid?: number;
  pane?: string;
  /** The topic this session recorded before the gateway (seeds an empty directory). */
  legacyThreadId?: number;
};

export type GatewayState =
  | { kind: "connecting" }
  | { kind: "connected"; threadId: number }
  /** `isDown`: the gateway cannot be reached; else it refused this session. */
  | { kind: "waiting"; reason: string; isDown: boolean };

type Event = { type: "update"; update: TelegramUpdate } | { type: "log"; text: string } | { type: string };
type Reply = { ok?: boolean; threadId?: number; reason?: string; notices?: string[]; events?: Event[]; unknown?: boolean;
  handover?: boolean; held?: boolean; sessions?: GatewaySession[] };
export type GatewaySession = { cwd: string; threadId?: number; sessionId?: string; pid?: number };

export type GatewayClientDeps = {
  socketPath: string;
  connId: string;
  onUpdate(update: TelegramUpdate): Promise<void>;
  onState(state: GatewayState): void;
  onNotice?(text: string): void;
  /** Injectable for tests. */
  post?(path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Reply | undefined>;
  sleep?(ms: number): Promise<void>;
};

const POLL_TIMEOUT_MS = 30_000;
const RETRY_DOWN_MS = 3_000;
const RETRY_REFUSED_MS = 5_000;
/** Registered but no topic yet (no user ID, or the topic could not be made): check again soon. */
const RETRY_UNPAIRED_MS = 5_000;
/**
 * Commands that put another session in this one's place: what the user sends next is meant for
 * that one. A bare /cd first asks for the folder, so what follows it is the answer.
 */
const REPLACES_SESSION = /^\/(?:(?:new|clone|reload)(?:@\w+)?(?:\s|$)|cd(?:@\w+)?\s)/i;
const STOP = /^\/stop(?:@\w+)?$/i;
/**
 * Messages wait until such a command is done: at least this long, as some are only started
 * here, and at most this long, as it may have opened a dialog that wants typed text.
 */
const HOLD_MIN_MS = 3_000;
const HOLD_MAX_MS = 10_000;
/** So many answers wait here for the gateway at most (Claude Code's plugin keeps as many). */
const UNSENT_LIMIT = 10;

export function postUnix(socketPath: string, path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Reply | undefined> {
  return new Promise(resolve => {
    const payload = JSON.stringify(body);
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json",
      "content-length": Buffer.byteLength(payload) } }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(undefined);
        try { resolve(raw ? JSON.parse(raw) as Reply : {}); } catch { resolve(undefined); }
      });
      res.on("error", () => resolve(undefined));
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("error", () => resolve(undefined));
    req.end(payload);
  });
}

export class GatewayClient {
  private stopped = false;
  private connected = false;
  private open?: GatewayOpen;
  private buttons: number[] = [];
  private lastReason?: string;
  private retryMs?: number;
  /** Whether the gateway takes back what this session leaves unhandled; an older one does not. */
  private handover = false;
  /** The poll on its way, until its events are handed over. */
  private polling?: Promise<Reply | undefined>;
  /** Messages waiting to see whether the session is replaced; set while a command may do that. */
  private held?: TelegramUpdate[];
  /** Final answers for the gateway, oldest first; `giving` while one is on its way. */
  private readonly unsent: Array<{ text: string; at: number }> = [];
  private giving = false;
  /** The gateway said that answers wait there. */
  private waitsThere = false;

  constructor(private readonly deps: GatewayClientDeps) {}

  private post(path: string, body: Record<string, unknown>, timeoutMs = 10_000): Promise<Reply | undefined> {
    const send = this.deps.post ?? ((p, b, t) => postUnix(this.deps.socketPath, p, b, t));
    return send(path, { connId: this.deps.connId, ...body }, timeoutMs);
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? (t => new Promise<void>(done => { const timer = setTimeout(done, t); timer.unref?.(); })))(ms);
  }

  /** A button message Pi sent: callbacks on it may arrive without a thread. */
  rememberButton(messageId: number): void {
    if (Number.isSafeInteger(messageId) && messageId > 0) this.buttons.push(messageId);
  }

  start(open: GatewayOpen): void {
    this.open = open;
    void this.run();
  }

  /** A final answer Telegram cannot take now: the gateway keeps it and sends it, in order, once it can. */
  giveAnswer(text: string): void {
    this.unsent.push({ text, at: Date.now() });
    if (this.unsent.length > UNSENT_LIMIT) this.unsent.shift();
    void this.giveAnswers();
  }

  /** Such answers still wait, here or at the gateway: one sent directly now would get ahead of them. */
  get isHolding(): boolean { return this.unsent.length > 0 || this.giving || this.waitsThere; }

  private async giveAnswers(): Promise<void> {
    if (this.giving) return; // that run takes the new ones too
    this.giving = true;
    while (this.connected && this.unsent.length > 0) {
      const next = this.unsent.shift()!;
      const reply = await this.post("/turn-complete", { answer: next.text, ageMs: Date.now() - next.at }, POLL_TIMEOUT_MS);
      if (!reply || reply.unknown) { this.unsent.unshift(next); break; } // again after the next registration
      this.waitsThere = reply.held === true;
    }
    this.giving = false;
  }

  private refuse(reason: string, isDown = false): void {
    this.connected = false;
    if (!isDown) { this.unsent.length = 0; this.waitsThere = false; } // not for Telegram any more
    if (reason !== this.lastReason) this.deps.onState({ kind: "waiting", reason, isDown });
    this.lastReason = reason;
  }

  private async connect(): Promise<boolean> {
    this.deps.onState({ kind: "connecting" });
    const reply = await this.post("/open", { ...this.open });
    if (this.stopped) return false;
    if (reply === undefined) { this.refuse("Telegram 网关未运行（a2t status）。", true); return false; }
    if (!reply.ok) { this.refuse(reply.reason ?? "Telegram 话题尚未就绪。"); return false; }
    if (!reply.threadId) {
      // The gateway took us but has no topic yet. Say why, once.
      const reason = reply.notices?.join("\n") || "Telegram 话题尚未就绪。";
      if (reason !== this.lastReason) this.deps.onNotice?.(reason);
      this.refuse(reason);
      this.retryMs = RETRY_UNPAIRED_MS;
      return false;
    }
    this.connected = true;
    this.handover = reply.handover === true;
    this.lastReason = undefined;
    for (const notice of reply.notices ?? []) this.deps.onNotice?.(notice);
    this.deps.onState({ kind: "connected", threadId: reply.threadId });
    void this.giveAnswers();
    return true;
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      if (!this.connected && !(await this.connect())) {
        const wait = this.retryMs ?? (this.lastReason?.includes("网关未运行") ? RETRY_DOWN_MS : RETRY_REFUSED_MS);
        this.retryMs = undefined;
        await this.sleep(wait);
        continue;
      }
      const messageIds = this.buttons.splice(0);
      this.polling = this.post("/poll", { messageIds }, POLL_TIMEOUT_MS);
      const reply = await this.polling;
      if (this.stopped) return; // stop() hands back what this one brought
      this.polling = undefined;
      if (reply === undefined) {
        this.buttons.unshift(...messageIds);
        this.refuse("Telegram 网关未运行（a2t status）。", true);
        await this.sleep(RETRY_DOWN_MS);
        continue;
      }
      if (reply.unknown) { this.buttons.unshift(...messageIds); this.connected = false; continue; } // gateway restarted
      for (const event of reply.events ?? []) {
        if (event.type === "update" && "update" in event) this.hand(event.update);
        else if (event.type === "log" && "text" in event) this.deps.onNotice?.(event.text);
      }
    }
  }

  private hand(update: TelegramUpdate): void {
    const text = update.message?.text?.trim() ?? "";
    // /stop may have to close a dialog of the command; behind a message it is meant for that one.
    if (this.held && update.message && (this.held.length > 0 || !STOP.test(text))) { this.held.push(update); return; }
    // Never wait for the handling: a picker opened by one update waits for a later one.
    const handled = this.deps.onUpdate(update).catch(() => undefined);
    if (!this.handover || !REPLACES_SESSION.test(text)) return;
    const held: TelegramUpdate[] = this.held = [];
    void Promise.race([Promise.all([handled, this.sleep(HOLD_MIN_MS)]), this.sleep(HOLD_MAX_MS)]).then(() => {
      if (this.stopped) return; // stop() handed them back
      this.held = undefined;
      for (const waiting of held) this.hand(waiting);
    });
  }

  async listSessions(): Promise<GatewaySession[]> {
    return (await this.post("/sessions", {}))?.sessions ?? [];
  }

  /**
   * Say goodbye; the gateway drops the session at once. `replaced`: Pi goes on with another
   * session, so the gateway keeps the topic and the messages this one did not handle for it.
   */
  async stop(replaced = false): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.open) return;
    const goodbye = (unhandled: TelegramUpdate[]) => this.post("/close", { replaced, unhandled }, 2_000);
    const heard = await goodbye(this.held ?? []);
    if (!replaced || !heard) return;
    // That ended the poll on its way, which may still have brought something.
    const last = await Promise.race([this.polling, this.sleep(2_000)]);
    const late = (last?.events ?? []).flatMap(event => event.type === "update" && "update" in event ? [event.update] : []);
    if (late.length > 0) await goodbye(late);
  }
}

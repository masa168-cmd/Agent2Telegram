import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelegramApiRequestError } from "../../core/telegram-api.ts";
import type { TelegramConfig, TelegramUpdate } from "../../core/types.ts";
import { botKey, BotGateway, SESSION_LOST_MS, SESSION_STALE_MS, type GatewayEvent } from "../bot-gateway.ts";

const CHAT = -1001234567890;
const USER = 4242;
const TOKEN = "123456:abc";
type Button = { text: string; value: string };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function setup(initial: TelegramConfig = { botToken: TOKEN, forumChatId: CHAT, allowedUserId: USER },
  options: { dataDir?: string; alive?: (pid: number) => boolean; isEnabled?: (cwd: string) => boolean;
    rich?: boolean; topicsPath?: string; sessionsBackBy?: number;
    saveFile?: (cwd: string, fileId: string, fileName: string | undefined, signal: AbortSignal) => Promise<string> } = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "claude-gateway-"));
  if (!options.dataDir) dirs.push(dataDir);
  let config: TelegramConfig = { ...initial };
  let nextThread = 77;
  // Telegram's answer to reopenForumTopic for an existing topic: open by default.
  let reopenError: string | undefined = "Bad Request: TOPIC_NOT_MODIFIED";
  const sent: Array<{ chatId: number; text: string; threadId?: number }> = [];
  const buttons: Array<{ text: string; rows: Button[][]; threadId?: number }> = [];
  const api = vi.fn(async (method: string, _body: Record<string, unknown>) => {
    if (method === "createForumTopic") return { message_thread_id: nextThread++ };
    if (method === "setMyCommands") return true;
    if (method === "reopenForumTopic") { if (reopenError) throw new Error(reopenError); return true; }
    throw new Error(`unexpected ${method}`);
  });
  const sendText = vi.fn(async (chatId: number, text: string, threadId?: number) => {
    sent.push({ chatId, text, threadId });
    return [{ message_id: sent.length }];
  });
  const sendChatAction = vi.fn(async () => undefined);
  const sendButtons = vi.fn(async (_chatId: number, text: string, rows: Button[][], threadId?: number) => {
    buttons.push({ text, rows, threadId });
    return { message_id: 500 + buttons.length };
  });
  const editText = vi.fn(async (_chatId: number, _messageId: number, _text: string) => undefined);
  const answerCallbackQuery = vi.fn(async (_id: string, _text?: string) => undefined);
  const startRestart = vi.fn();
  const logged: string[] = [];
  const gateway = new BotGateway({
    dataDir,
    log: text => { logged.push(text); },
    getConfig: () => config,
    api: api as never,
    transport: { sendText: sendText as never, sendChatAction, sendButtons: sendButtons as never, editText, answerCallbackQuery },
    startRestart,
    readArgv: () => ["/usr/bin/claude", "--permission-mode", "auto"],
    isPidAlive: options.alive ?? (() => true),
    ...(options.isEnabled ? { isEnabled: options.isEnabled } : {}),
    ...(options.rich ? { mode: "rich" as const, agentLabel: "Pi" } : {}),
    ...(options.topicsPath ? { topicsPath: options.topicsPath } : {}),
    ...(options.saveFile ? { saveFile: options.saveFile } : {}),
    sessionsBackBy: options.sessionsBackBy,
    typingIntervalMs: 1_000,
  });
  return { gateway, dataDir, sent, buttons, logged, api, sendText, sendButtons, sendChatAction, editText, answerCallbackQuery, startRestart,
    getConfig: () => config, setReopenError: (text: string | undefined) => { reopenError = text; } };
}

function topicMessage(text: string, threadId = 77, from = USER): TelegramUpdate {
  return { update_id: 1, message: { message_id: 5, chat: { id: CHAT, type: "supergroup" }, from: { id: from },
    message_thread_id: threadId, text } } as TelegramUpdate;
}

function mediaMessage(fields: Record<string, unknown>, threadId = 77): TelegramUpdate {
  return { update_id: 2, message: { message_id: 6, chat: { id: CHAT, type: "supergroup" }, from: { id: USER },
    message_thread_id: threadId, ...fields } } as TelegramUpdate;
}

const PHOTO = { photo: [{ file_id: "small", file_size: 100 }, { file_id: "large", file_size: 900 }, { file_id: "mid", file_size: 400 }] };

function tap(data: string, from = USER): TelegramUpdate {
  return { update_id: 3, callback_query: { id: "cb1", data, from: { id: from },
    message: { message_id: 501, chat: { id: CHAT, type: "supergroup" } } } } as TelegramUpdate;
}

/** Holds the next call of a mock back until `release()`, which answers it with `result` (an Error: fails it). */
function holdNext(mock: { mockImplementationOnce(fn: never): unknown }, result?: unknown) {
  let release: (() => void) | undefined;
  mock.mockImplementationOnce((() => new Promise((done, fail) => {
    release = () => result instanceof Error ? fail(result) : done(result);
  })) as never);
  return { started: () => vi.waitFor(() => expect(release).toBeDefined()), release: () => release!() };
}

async function events(gateway: BotGateway, connId: string): Promise<GatewayEvent[]> {
  const reply = await gateway.poll(connId, 0);
  return "events" in reply ? reply.events.filter(e => e.type !== "log") : [];
}

describe("BotGateway sessions and topics", () => {
  it("gives each directory its own topic and keeps it across gateway restarts", async () => {
    const t = setup();
    expect(await t.gateway.open({ connId: "a", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
    expect(await t.gateway.open({ connId: "b", cwd: "/work/beta" })).toMatchObject({ ok: true, threadId: 78 });
    // The topic is named by the home-relative path (absolute outside home).
    expect(t.api).toHaveBeenCalledWith("createForumTopic", { chat_id: CHAT, name: "/work/alpha" });
    const stored = JSON.parse(readFileSync(join(t.dataDir, "runtime", "topics.json"), "utf8"));
    expect(Object.keys(stored.topics)).toContain(JSON.stringify([botKey(TOKEN), CHAT, "/work/alpha"]));

    const restarted = setup(undefined, { dataDir: t.dataDir });
    expect(await restarted.gateway.open({ connId: "a2", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
    expect(restarted.api.mock.calls.map(c => c[0])).toEqual(["reopenForumTopic"]);
  });

  it("reopens a closed topic when a session connects, and keeps it", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    t.setReopenError(undefined); // the topic was closed: reopening succeeds
    expect(await t.gateway.open({ connId: "b", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
    expect(t.api).toHaveBeenCalledWith("reopenForumTopic", { chat_id: CHAT, message_thread_id: 77 });
    expect(t.api.mock.calls.filter(c => c[0] === "createForumTopic")).toHaveLength(1);
  });

  it("makes a new topic once when the recorded one was deleted", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    t.setReopenError("Bad Request: TOPIC_ID_INVALID");
    expect(await t.gateway.open({ connId: "b", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 78 });
    t.gateway.close("b");
    t.setReopenError("Bad Request: TOPIC_NOT_MODIFIED");
    expect(await t.gateway.open({ connId: "c", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 78 });
    expect(t.api.mock.calls.filter(c => c[0] === "createForumTopic")).toHaveLength(2);
  });

  it("keeps the recorded topic when the check fails for another reason", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    t.setReopenError("fetch failed");
    expect(await t.gateway.open({ connId: "b", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
    expect(t.api.mock.calls.filter(c => c[0] === "createForumTopic")).toHaveLength(1);
  });

  it("remembers the topic of every directory when several new ones register at the same moment", async () => {
    const t = setup();
    const cwds = Array.from({ length: 8 }, (_, i) => `/work/new${i}`);
    const register = (gateway: BotGateway) => Promise.all(cwds.map(cwd => gateway.open({ connId: cwd, cwd })));
    const opened = await register(t.gateway);
    expect(opened.map(reply => reply.ok && reply.notices)).toEqual(cwds.map(() => []));
    const restarted = setup(undefined, { dataDir: t.dataDir });
    expect((await register(restarted.gateway)).map(reply => reply.ok && reply.threadId))
      .toEqual(opened.map(reply => reply.ok && reply.threadId));
    expect(restarted.api.mock.calls.map(c => c[0])).not.toContain("createForumTopic");
  });

  it("makes one topic for a new directory that registers again and again before Telegram has answered", async () => {
    const t = setup();
    const refused = holdNext(t.api, new Error("Too Many Requests: retry after 5"));
    const creating = holdNext(t.api, { message_thread_id: 50 });
    const open = () => t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    const first = open();
    await refused.started();
    const second = open(); // Claude Code waits 30 s for an answer
    await new Promise(done => setTimeout(done, 20));
    refused.release();
    expect(await first).toMatchObject({ ok: true, notices: [expect.stringContaining("Too Many Requests")] });
    await creating.started();
    const third = open();
    await new Promise(done => setTimeout(done, 20));
    creating.release();
    expect(await second).toMatchObject({ ok: true, threadId: 50 });
    expect(await third).toMatchObject({ ok: true, threadId: 50 });
    expect(t.api.mock.calls.filter(c => c[0] === "createForumTopic")).toHaveLength(2);
  });

  it("says how to set the user ID and makes no topic while none is set", async () => {
    const t = setup({ botToken: TOKEN, forumChatId: CHAT });
    const result = await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.notices.join()).toContain("a2t setup");
    expect(t.api).not.toHaveBeenCalled();
  });

  it("answers the allowed user in a private chat with a pointer to the group, and ignores others", async () => {
    const t = setup();
    const privateMessage = (from: number, text: string) => ({ update_id: 2, message: { message_id: 1,
      chat: { id: from, type: "private" }, from: { id: from }, text } } as TelegramUpdate);
    await t.gateway.handleUpdate(privateMessage(USER, "hi"));
    await t.gateway.handleUpdate(privateMessage(999, "/pair 123456"));
    expect(t.sent).toEqual([{ chatId: USER, text: "请在论坛群里对应目录的话题中和我对话。", threadId: undefined }]);
    expect(t.getConfig().allowedUserId).toBe(USER);
  });

  it("keeps a directory that is not enabled idle, without a topic", async () => {
    const t = setup(undefined, { isEnabled: cwd => cwd === "/work/alpha" });
    expect(await t.gateway.open({ connId: "x", cwd: "/work/beta" })).toMatchObject({ ok: false, quiet: true });
    expect(await t.gateway.open({ connId: "y", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
    expect(t.api).toHaveBeenCalledTimes(1);
  });

  it("drops a session as soon as its directory is disabled, says so in the topic, and takes it back once enabled", async () => {
    let enabled = true;
    const t = setup(undefined, { isEnabled: () => enabled });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.poll("a", 0); // drain the "topic created" log
    const held = t.gateway.poll("a", 60_000);
    enabled = false; // a2t disable
    t.gateway.reap();
    expect(await held).toEqual({ events: [] }); // the held poll returns at once
    expect(await t.gateway.poll("a", 0)).toEqual({ unknown: true });
    expect(t.sent.at(-1)).toMatchObject({ threadId: 77, text: expect.stringContaining("a2t disable") });
    expect(await t.gateway.open({ connId: "a", cwd: "/work/alpha" })).toMatchObject({ ok: false, quiet: true });
    enabled = true; // a2t enable
    expect(await t.gateway.open({ connId: "a", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 77 });
  });

  it("allows one live session per directory", async () => {
    const live = new Set([100, 200]);
    const t = setup(undefined, { alive: pid => live.has(pid) });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    expect(await t.gateway.open({ connId: "b", cwd: "/work/alpha", pid: 200, claudeSessionId: "s2" }))
      .toMatchObject({ ok: false });
    // The same Claude session (a module reload or /restart) takes over its own topic.
    expect(await t.gateway.open({ connId: "a2", cwd: "/work/alpha", pid: 300, claudeSessionId: "s1" })).toMatchObject({ ok: true });
    expect(await t.gateway.poll("a", 0)).toEqual({ unknown: true });
    // A session whose process died is replaced.
    live.delete(300);
    expect(await t.gateway.open({ connId: "b", cwd: "/work/alpha", pid: 200, claudeSessionId: "s2" })).toMatchObject({ ok: true });
  });

  it("announces a new Claude session in its topic once; reconnects of the same session stay quiet", async () => {
    const t = setup();
    const announced = () => t.sent.filter(m => m.text.includes("会话已接入"));
    await t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    expect(announced()).toEqual([{ chatId: CHAT, text: "Claude Code 会话已接入。本话题对应目录 /work/alpha", threadId: 77 }]);
    // The same session reconnecting (poll timeout, module reload) says nothing more.
    await t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    await t.gateway.open({ connId: "a2", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    expect(announced()).toHaveLength(1);
    // A new session in the directory (exit and start again) is announced.
    t.gateway.close("a2");
    await t.gateway.open({ connId: "b", cwd: "/work/alpha", pid: 200, claudeSessionId: "s2" });
    await vi.waitFor(() => expect(announced()).toHaveLength(2));
    // Directories under home read as ~/…
    await t.gateway.open({ connId: "c", cwd: join(homedir(), "proj"), pid: 300, claudeSessionId: "s3" });
    expect(announced().map(m => m.text.split(" ").at(-1))).toEqual(["/work/alpha", "/work/alpha", "~/proj"]);
  });

  it("does not keep Claude Code waiting for a notice that Telegram holds back", async () => {
    const t = setup();
    t.sendText.mockImplementation(() => new Promise(() => undefined)); // the rate limit: up to a minute
    const open = (connId: string, pid: number) =>
      t.gateway.open({ connId, cwd: "/work/alpha", pid, pane: "%3", modDir: "/m", claudeSessionId: "s1" });
    expect(await open("a", 100)).toMatchObject({ ok: true, threadId: 77 });
    expect(await open("a", 100)).toMatchObject({ ok: true, threadId: 77 }); // registers again meanwhile: nothing new to say
    expect(await t.gateway.prepareRestart("a", "s1")).toBe(true);
    expect(await open("b", 200)).toMatchObject({ ok: true, threadId: 77 });
    await vi.waitFor(() => expect(t.sendText.mock.calls.map(call => call[1])).toEqual([
      "Claude Code 会话已接入。本话题对应目录 /work/alpha", "正在重启 Claude Code…", "Claude Code 已重启，对话已接上。"]));
  });

  it("does not announce Pi (rich) or sessions without a Claude session id (Codex)", async () => {
    const pi = setup(undefined, { rich: true });
    await pi.gateway.open({ connId: "p", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    expect(pi.sent.filter(m => m.text.includes("会话已接入"))).toEqual([]);
    const codex = setup();
    await codex.gateway.open({ connId: "codex:t1", cwd: "/work/alpha" });
    expect(codex.sent.filter(m => m.text.includes("会话已接入"))).toEqual([]);
  });

  it("routes each topic's text to its own session", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.open({ connId: "b", cwd: "/work/beta" });
    await t.gateway.handleUpdate(topicMessage("for alpha", 77));
    await t.gateway.handleUpdate(topicMessage("for beta", 78));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "for alpha" }]);
    expect(await events(t.gateway, "b")).toEqual([{ type: "prompt", text: "for beta" }]);
  });

  it("says so when a known topic has no session online", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    await t.gateway.handleUpdate(topicMessage("anyone?"));
    expect(t.sent.at(-1)?.text).toContain("/work/alpha");
    expect(t.sent.at(-1)?.threadId).toBe(77);
  });

  it("ignores other users and other chats", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(topicMessage("hi", 77, 1));
    await t.gateway.handleUpdate({ ...topicMessage("hi"), message: { ...topicMessage("hi").message!, chat: { id: -100999, type: "supergroup" } } });
    expect(await events(t.gateway, "a")).toEqual([]);
  });

  it("hands queued events to a waiting poll at once", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.poll("a", 0); // the "topic created" notice
    const waiting = t.gateway.poll("a", 10_000);
    await t.gateway.handleUpdate(topicMessage("now"));
    expect(await waiting).toEqual({ events: [{ type: "prompt", text: "now" }] });
  });

  it("drops a session whose Claude Code process is gone", async () => {
    const live = new Set([100]);
    const t = setup(undefined, { alive: pid => live.has(pid) });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100 });
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(1);
    live.delete(100);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
  });

  it("drops a session that stopped polling", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    vi.advanceTimersByTime(SESSION_STALE_MS + 1);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    expect(await t.gateway.poll("a", 0)).toEqual({ unknown: true });
  });
});

describe("BotGateway after a restart, while Telegram checks the recorded topics", () => {
  const GONE = new Error("Bad Request: TOPIC_ID_INVALID");
  const welcome = "Claude Code 会话已接入。本话题对应目录 /work/alpha";

  /** A new gateway over the records of an old one: /work/alpha has topic 77. */
  async function restarted(options: Parameters<typeof setup>[1] = {}) {
    const before = setup();
    await before.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const t = setup(undefined, { ...options, dataDir: before.dataDir });
    const open = () => t.gateway.open({ connId: "b", cwd: "/work/alpha", pid: 100, claudeSessionId: "s1" });
    const created = () => t.api.mock.calls.filter(c => c[0] === "createForumTopic").length;
    return { ...t, open, created };
  }

  it("takes Claude Code back at once: messages and answers go through before the check is answered", async () => {
    const t = await restarted();
    const check = holdNext(t.api, true);
    expect(await t.open()).toMatchObject({ ok: true, threadId: 77, notices: [] });
    await t.gateway.handleUpdate(topicMessage("right after the restart"));
    expect(await events(t.gateway, "b")).toEqual([{ type: "prompt", text: "right after the restart" }]);
    await t.gateway.turnCompleted("b", "done", false);
    expect(t.sent).toEqual([{ chatId: CHAT, text: "done", threadId: 77 }]);
    await check.started();
    check.release();
    await vi.waitFor(() => expect(t.sent.at(-1)).toEqual({ chatId: CHAT, text: welcome, threadId: 77 }));
  });

  it.each([["Pi", true], ["Codex", false]])("keeps what comes in for %s, which waits for the check", async (_agent, rich) => {
    const t = await restarted({ rich });
    const check = holdNext(t.api, true);
    const opening = t.gateway.open({ connId: "b", cwd: "/work/alpha" });
    await check.started();
    await t.gateway.handleUpdate(topicMessage("meanwhile"));
    check.release();
    expect(await opening).toMatchObject({ ok: true, threadId: 77 });
    expect(await events(t.gateway, "b")).toHaveLength(1);
    expect(t.sent).toEqual([]);
  });

  it("moves Claude Code to a new topic when the recorded one was deleted", async () => {
    const t = await restarted();
    t.api.mockRejectedValueOnce(GONE).mockResolvedValueOnce({ message_thread_id: 90 });
    expect(await t.open()).toMatchObject({ ok: true, threadId: 77 });
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, text: welcome, threadId: 90 }]));
    await t.gateway.handleUpdate(topicMessage("over here", 90));
    expect(await t.gateway.poll("b", 0)).toEqual({ events: [
      { type: "log", text: "Telegram 话题已创建：/work/alpha" }, { type: "prompt", text: "over here" }] });
  });

  it.each([GONE, new Error("Too Many Requests: retry after 5")])(
    "makes one new topic when an answer finds the old one deleted before the check ends with %s", async (outcome) => {
    const t = await restarted();
    const check = holdNext(t.api, outcome);
    t.api.mockResolvedValueOnce({ message_thread_id: 90 });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    await t.open();
    await check.started();
    await t.gateway.turnCompleted("b", "done", false);
    check.release();
    await vi.waitFor(() => expect(t.sent).toEqual([
      { chatId: CHAT, text: "done", threadId: 90 }, { chatId: CHAT, text: welcome, threadId: 90 }]));
    expect(t.created()).toBe(1);
  });

  it("makes one new topic when an answer comes while the check is making it", async () => {
    const t = await restarted();
    t.api.mockRejectedValueOnce(GONE);
    const creating = holdNext(t.api, { message_thread_id: 90 });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    await t.open();
    await creating.started();
    const answering = t.gateway.turnCompleted("b", "done", false);
    await new Promise(done => setTimeout(done, 20));
    creating.release();
    await answering;
    expect(t.sent).toContainEqual({ chatId: CHAT, text: "done", threadId: 90 });
    expect(t.created()).toBe(1);
  });

  it("stays in the new topic when an answer learns of the deletion after the check has made it", async () => {
    const t = await restarted();
    t.api.mockRejectedValueOnce(GONE).mockResolvedValueOnce({ message_thread_id: 90 });
    const sending = holdNext(t.sendText, new Error("Bad Request: message thread not found"));
    await t.open();
    const answering = t.gateway.turnCompleted("b", "done", false);
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, text: welcome, threadId: 90 }]));
    const calls = t.api.mock.calls.length;
    sending.release();
    await answering;
    expect(t.sent.at(-1)).toEqual({ chatId: CHAT, text: "done", threadId: 90 });
    expect(t.api.mock.calls.length).toBe(calls); // neither another topic nor another check, during which messages would be refused
    const { topics } = JSON.parse(readFileSync(join(t.dataDir, "runtime", "topics.json"), "utf8"));
    expect(Object.values(topics)).toMatchObject([{ threadId: 90 }]);
  });

  it("says in the terminal when no new topic can be made, and tries again at the next registration", async () => {
    const t = await restarted();
    t.api.mockRejectedValueOnce(GONE).mockRejectedValueOnce(new Error("Bad Request: not enough rights"));
    expect(await t.open()).toMatchObject({ ok: true, threadId: 77, notices: [] });
    await vi.waitFor(() => expect(t.gateway.listSessions()).toEqual([{ cwd: "/work/alpha", sessionId: "s1", pid: 100 }]));
    expect(await t.gateway.poll("b", 0)).toEqual({ events: [{ type: "log", text: expect.stringContaining("not enough rights") }] });
    t.api.mockRejectedValueOnce(GONE).mockResolvedValueOnce({ message_thread_id: 90 });
    await t.open();
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, text: welcome, threadId: 90 }]));
  });
});

describe("BotGateway in the seconds after a restart, before the sessions have registered again", () => {
  /** A new gateway over the records of an old one, which knows topic 77 of /work/alpha; sessions are due back within `ms`. */
  async function restarted(ms: number, rich = false) {
    const before = setup();
    await before.gateway.open({ connId: "a", cwd: "/work/alpha" });
    return setup(undefined, { dataDir: before.dataDir, rich, sessionsBackBy: Date.now() + ms });
  }
  const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

  it.each([["Claude Code", false], ["Pi", true]])("keeps a message for %s until its session is back, and hands it over first", async (_agent, rich) => {
    const t = await restarted(5_000, rich);
    let isTaken = false;
    const first = t.gateway.handleUpdate(topicMessage("sent while it was down")).then(() => { isTaken = true; });
    await pause(250);
    expect(isTaken).toBe(false); // the cursor stays before it: another restart does not lose it
    await t.gateway.open({ connId: "b", cwd: "/work/alpha" });
    await first;
    await t.gateway.handleUpdate(topicMessage("sent after that"));
    expect((await events(t.gateway, "b")).map(e => e.type === "update" ? e.update.message?.text : e.type === "prompt" && e.text))
      .toEqual(["sent while it was down", "sent after that"]);
    expect(t.sent).toEqual([]);
  });

  it.each([["Claude Code", false], ["Pi", true]])("says so when no %s session is back in time, and at once from then on", async (_agent, rich) => {
    const t = await restarted(300, rich);
    const start = Date.now();
    await t.gateway.handleUpdate(topicMessage("anyone?"));
    expect(Date.now() - start).toBeGreaterThanOrEqual(295);
    await vi.waitFor(() => expect(t.sent).toMatchObject([{ threadId: 77, text: expect.stringContaining("现在没有在线的") }]));
    const later = Date.now();
    await t.gateway.handleUpdate(topicMessage("still nobody?"));
    expect(Date.now() - later).toBeLessThan(100);
    await vi.waitFor(() => expect(t.sent).toHaveLength(2));
  });

  it.each([["Claude Code", false], ["Pi", true]])("waits for nothing else (%s): topics it does not know, other users", async (_agent, rich) => {
    const t = await restarted(5_000, rich);
    const start = Date.now();
    await t.gateway.handleUpdate(topicMessage("not a directory's topic", 999));
    await t.gateway.handleUpdate(topicMessage("a stranger", 77, 999));
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(t.sent).toEqual([]);
  });
});

describe("BotGateway media (thin)", () => {
  it("saves the largest photo and prompts with the caption and its path", async () => {
    const saveFile = vi.fn(async (_cwd: string, fileId: string) => `/cache/uploads/alpha/${fileId}.jpg`);
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ ...PHOTO, caption: " what is this? " }));
    expect(saveFile).toHaveBeenCalledWith("/work/alpha", "large", undefined, expect.any(AbortSignal));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "what is this?\n[Telegram 图片] /cache/uploads/alpha/large.jpg" }]);
    expect(t.sent).toEqual([]);
  });

  it("prompts with the path alone for a photo without a caption", async () => {
    const t = setup(undefined, { saveFile: async () => "/cache/p.jpg" });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage(PHOTO));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "[Telegram 图片] /cache/p.jpg" }]);
  });

  it("says so in the topic when the download fails, and sends no prompt", async () => {
    const t = setup(undefined, { saveFile: async () => { throw new Error("404"); } });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ ...PHOTO, caption: "look" }));
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: 77 });
    expect(t.sent.at(-1)?.text).toContain("图片下载失败");
    expect(t.sent.at(-1)?.text).toContain("404");
  });

  it("gives up a download that hangs after a minute and says so, so the Bot's other topics go on", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: (_cwd, fileId, _name, signal) => fileId === "quick" ? Promise.resolve("/cache/quick.jpg")
      : new Promise((_done, fail) => signal.addEventListener("abort", () => fail(signal.reason))) });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ photo: [{ file_id: "quick" }] }));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "[Telegram 图片] /cache/quick.jpg" }]);
    expect(vi.getTimerCount()).toBe(0);
    let done = false;
    void t.gateway.handleUpdate(mediaMessage(PHOTO)).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(t.sent).toEqual([{ chatId: CHAT, threadId: 77, text: "图片下载失败，本条未处理：1 分钟内没有下载完" }]);
    t.gateway.broadcastLog("next");
    expect(await t.gateway.poll("a", 0)).toEqual({ events: [{ type: "log", text: "next" }] }); // no prompt came before it
  });

  it("answers other media with a notice and drops the caption", async () => {
    const saveFile = vi.fn(async () => "/cache/p.jpg");
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ video: { file_id: "m" }, caption: "watch this" }));
    await t.gateway.handleUpdate(mediaMessage({ voice: { file_id: "v" } }));
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(saveFile).not.toHaveBeenCalled();
    expect(t.sent.map(m => m.text)).toEqual([expect.stringContaining("暂不支持视频"), expect.stringContaining("暂不支持语音")]);
  });

  it("saves a file under its own name and prompts with the caption, its name and its path", async () => {
    const saveFile = vi.fn(async (_cwd: string, _id: string, name?: string) => `/cache/123-${name}`);
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ document: { file_id: "d1", file_name: "报告.pdf", file_size: 2048 }, caption: "summarize" }));
    expect(saveFile).toHaveBeenCalledWith("/work/alpha", "d1", "报告.pdf", expect.any(AbortSignal));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "summarize\n[Telegram 文件] 报告.pdf → /cache/123-报告.pdf" }]);
    expect(t.sent).toEqual([]);
  });

  it("says a file over 20 MB is too big without downloading it", async () => {
    const saveFile = vi.fn(async () => "/cache/x");
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ document: { file_id: "big", file_name: "big.zip", file_size: 25 * 1024 * 1024 } }));
    expect(saveFile).not.toHaveBeenCalled();
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.at(-1)?.text).toContain("文件下载失败，本条未处理：文件太大（25.0 MB）");
  });

  it("answers a file with a notice when the agent cannot take files (Codex)", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ document: { file_id: "d", file_name: "a.txt" } }));
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.at(-1)?.text).toContain("暂不支持文件，本条未处理");
  });

  it("answers a photo with a notice when the agent cannot take photos (Codex)", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ ...PHOTO, caption: "look" }));
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.at(-1)?.text).toContain("暂不支持图片");
  });

  it("says so for a photo in a topic whose session is offline", async () => {
    const saveFile = vi.fn(async () => "/cache/p.jpg");
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    await t.gateway.handleUpdate(mediaMessage(PHOTO));
    expect(saveFile).not.toHaveBeenCalled();
    expect(t.sent.at(-1)?.text).toContain("/work/alpha");
  });
});

describe("BotGateway albums (thin)", () => {
  const albumPhoto = (group: string, id: string, extra: Record<string, unknown> = {}) =>
    mediaMessage({ media_group_id: group, photo: [{ file_id: id, file_size: 1 }], ...extra });
  const savePath = async (_cwd: string, fileId: string) => `/cache/${fileId}.jpg`;

  it("waits 5 s after each item, then prompts once with the caption and every path in order", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: savePath });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(albumPhoto("g1", "p1", { caption: "compare these" }));
    await vi.advanceTimersByTimeAsync(4_000);
    await t.gateway.handleUpdate(albumPhoto("g1", "p2"));
    await vi.advanceTimersByTimeAsync(4_000);
    await t.gateway.handleUpdate(albumPhoto("g1", "p3"));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(await events(t.gateway, "a")).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: [
      "compare these", "[Telegram 图片 1/3] /cache/p1.jpg", "[Telegram 图片 2/3] /cache/p2.jpg", "[Telegram 图片 3/3] /cache/p3.jpg",
    ].join("\n") }]);
    expect(t.sent).toEqual([]);
  });

  it("keeps two albums apart", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: savePath });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(albumPhoto("g1", "a1"));
    await t.gateway.handleUpdate(albumPhoto("g2", "b1"));
    await t.gateway.handleUpdate(albumPhoto("g1", "a2"));
    await vi.advanceTimersByTimeAsync(5_000);
    const texts = (await events(t.gateway, "a")).map(e => e.type === "prompt" ? e.text : "");
    // g2's last item came first, so it is handed over first.
    expect(texts).toEqual(["[Telegram 图片] /cache/b1.jpg", "[Telegram 图片 1/2] /cache/a1.jpg\n[Telegram 图片 2/2] /cache/a2.jpg"]);
  });

  it("handles an album at once when it reaches Telegram's 10-item limit", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: savePath });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    for (let i = 1; i <= 10; i++) await t.gateway.handleUpdate(albumPhoto("g1", `p${i}`));
    const got = await events(t.gateway, "a");
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: "prompt", text: expect.stringContaining("[Telegram 图片 10/10] /cache/p10.jpg") });
  });

  it("sends the photos that saved and names the one that failed", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: async (cwd, id) => { if (id === "p2") throw new Error("timeout"); return savePath(cwd, id); } });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    for (const id of ["p1", "p2", "p3"]) await t.gateway.handleUpdate(albumPhoto("g1", id));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt",
      text: "[Telegram 图片 1/3] /cache/p1.jpg\n[Telegram 图片 3/3] /cache/p3.jpg" }]);
    expect(t.sent.map(m => m.text)).toEqual([expect.stringContaining("第 2/3 张图片下载失败：timeout")]);
  });

  it("skips a video in an album with a notice and sends the photos", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: savePath });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(albumPhoto("g1", "p1"));
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g1", video: { file_id: "v1" } }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "[Telegram 图片] /cache/p1.jpg" }]);
    expect(t.sent.map(m => m.text)).toEqual([expect.stringContaining("暂不支持视频，已跳过")]);
  });

  it("merges a group of files, and photos with files, into one prompt", async () => {
    vi.useFakeTimers();
    const saveFile = async (_cwd: string, id: string, name?: string) => `/cache/${name ?? `${id}.jpg`}`;
    const t = setup(undefined, { saveFile });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g1", document: { file_id: "d1", file_name: "a.txt" }, caption: "compare" }));
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g1", document: { file_id: "d2", file_name: "b.txt" } }));
    await t.gateway.handleUpdate(albumPhoto("g2", "p1"));
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g2", document: { file_id: "d3", file_name: "c.md" } }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await events(t.gateway, "a")).map(e => e.type === "prompt" ? e.text : "")).toEqual([
      "compare\n[Telegram 文件 1/2] a.txt → /cache/a.txt\n[Telegram 文件 2/2] b.txt → /cache/b.txt",
      "[Telegram 图片 1/2] /cache/p1.jpg\n[Telegram 文件 2/2] c.md → /cache/c.md",
    ]);
  });

  it("names the file of a group that failed", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { saveFile: async (_cwd, id, name) => { if (id === "d2") throw new Error("gone"); return `/cache/${name}`; } });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g1", document: { file_id: "d1", file_name: "a.txt" } }));
    await t.gateway.handleUpdate(mediaMessage({ media_group_id: "g1", document: { file_id: "d2", file_name: "b.txt" } }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "[Telegram 文件 1/2] a.txt → /cache/a.txt" }]);
    expect(t.sent.map(m => m.text)).toEqual([expect.stringContaining("第 2/2 个文件下载失败：gone")]);
  });

  it("answers a whole album once when the agent cannot take photos (Codex)", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    for (const id of ["p1", "p2", "p3"]) await t.gateway.handleUpdate(albumPhoto("g1", id));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.map(m => m.text)).toEqual([expect.stringContaining("暂不支持图片，本条未处理")]);
  });
});

describe("BotGateway commands", () => {
  it("turns /stop, the session commands and /usage into events and answers the rest with a notice", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    for (const text of ["/stop", "/stop@demo_bot", "/compact", "/clear", "/status", "/model", "/effort", "/commands", "/usage", "/resume"]) {
      await t.gateway.handleUpdate(topicMessage(text));
    }
    expect(await events(t.gateway, "a")).toEqual([
      { type: "abort" }, { type: "abort" }, { type: "command", name: "compact" }, { type: "command", name: "clear" },
      { type: "command", name: "status" }, { type: "command", name: "model" }, { type: "command", name: "effort" },
      { type: "command", name: "commands" }, { type: "usage" }]);
    expect(t.sent.at(-1)?.text).toBe("暂不支持这个命令。可用：/stop /status /model /effort /commands /compact /clear /usage /restart");
  });

  it("registers the / menu for the forum group only", async () => {
    const t = setup();
    await t.gateway.registerCommands();
    expect(t.api).toHaveBeenCalledWith("setMyCommands", expect.objectContaining({ scope: { type: "chat", chat_id: CHAT } }));
    const commands = (t.api.mock.calls[0]![1] as { commands: Array<{ command: string }> }).commands.map(c => c.command);
    expect(commands).toEqual(["stop", "status", "model", "effort", "commands", "compact", "clear", "usage", "restart"]);
  });

  it("/restart only for a session in tmux; the helper keeps the old flags; reopening says restarted", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha", pid: 100 });
    await t.gateway.handleUpdate(topicMessage("/restart"));
    expect(await events(t.gateway, "a")).toEqual([]);
    expect(t.sent.at(-1)?.text).toBe("只有在 tmux 里运行 claude 时才能用 /restart。Claude Code 没有退出。");

    await t.gateway.open({ connId: "b", cwd: "/work/beta", pid: 200, pane: "%3", modDir: "/m", claudeSessionId: "s9" });
    await t.gateway.handleUpdate(topicMessage("/restart", 78));
    expect(await events(t.gateway, "b")).toEqual([{ type: "restart" }]);
    expect(await t.gateway.prepareRestart("b", "s9")).toBe(true);
    expect(t.startRestart).toHaveBeenCalledWith({ pid: 200, pane: "%3", cwd: "/work/beta", modDir: "/m", sessionId: "s9",
      argv: ["/usr/bin/claude", "--permission-mode", "auto"] });
    expect(t.sent.at(-1)?.text).toContain("正在重启");
    await t.gateway.open({ connId: "b2", cwd: "/work/beta", pid: 201, pane: "%3", modDir: "/m", claudeSessionId: "s9" });
    await vi.waitFor(() => expect(t.sent.at(-1)?.text).toContain("已重启"));
    // Only the first open of s9 was announced; the restart says "restarted" instead.
    expect(t.sent.filter(m => m.text.includes("会话已接入"))).toHaveLength(1);
  });
});

describe("BotGateway while Telegram holds its own messages back (rate limit)", () => {
  /** /work/alpha (77) is online, /work/beta (78) is not; from here on Telegram answers nothing the gateway sends. */
  async function limited(options: Parameters<typeof setup>[1] = {}) {
    const t = setup(undefined, options);
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.open({ connId: "b", cwd: "/work/beta" });
    t.gateway.close("b");
    for (const send of [t.sendText, t.editText, t.answerCallbackQuery]) {
      send.mockImplementation((() => new Promise(() => undefined)) as never);
    }
    return t;
  }

  it("goes on with the next update after every kind of notice", async () => {
    const t = await limited({ saveFile: async () => { throw new Error("404"); } });
    const privately = { update_id: 2, message: { message_id: 1, chat: { id: USER, type: "private" }, from: { id: USER }, text: "hi" } };
    for (const update of [privately as TelegramUpdate, topicMessage("anyone?", 78), topicMessage("/nonsense"), topicMessage("/restart"),
      mediaMessage(PHOTO), mediaMessage({ voice: { file_id: "v" } }), tap("p:gone:0"), tap("p:gone:0", 999)]) {
      await t.gateway.handleUpdate(update);
    }
    await t.gateway.handleUpdate(topicMessage("for alpha"));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "for alpha" }]);
    expect(t.sendText).toHaveBeenCalledTimes(6);
    expect(t.answerCallbackQuery).toHaveBeenCalledTimes(2);
  });

  it("goes on for Pi too: a topic without a session, a stale button", async () => {
    const t = await limited({ rich: true });
    for (const update of [topicMessage("anyone?", 78), tap("x:1")]) await t.gateway.handleUpdate(update);
    await t.gateway.handleUpdate(topicMessage("for alpha"));
    expect(await events(t.gateway, "a")).toHaveLength(1);
    expect(t.sendText).toHaveBeenCalledTimes(1);
    expect(t.answerCallbackQuery).toHaveBeenCalledTimes(1);
  });

  it("gives Claude a tapped or typed answer at once, and edits the card in order", async () => {
    const t = await limited();
    await t.gateway.openPrompt("a", "p1", "Q", "", ["是", "✏️ 自定义输入"], "✏️ 自定义输入");
    const waiting = t.gateway.wait("p1", 10_000);
    const edit = holdNext(t.editText);
    await t.gateway.handleUpdate(tap("p:p1:1"));
    await t.gateway.handleUpdate(topicMessage("看情况再说"));
    expect(await waiting).toEqual({ answer: "看情况再说" });
    expect(t.editText).toHaveBeenCalledTimes(1);
    edit.release();
    await vi.waitFor(() => expect(t.editText.mock.calls.map(call => call[2])).toEqual([
      expect.stringContaining("请直接在话题里发送你的回答"), expect.stringContaining("→ 看情况再说")]));
  });

  it("logs a notice that Telegram refuses", async () => {
    const t = await limited();
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: chat not found"));
    await t.gateway.handleUpdate(topicMessage("/nonsense"));
    await vi.waitFor(() => expect(t.logged).toEqual([expect.stringContaining("chat not found")]));
  });
});

describe("BotGateway answers", () => {
  it("sends the final answer as HTML to the session's topic and stops typing", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.turnStarted("a");
    vi.advanceTimersByTime(2_500);
    expect(t.sendChatAction).toHaveBeenCalledTimes(3);
    await t.gateway.turnCompleted("a", "**done**", false);
    vi.advanceTimersByTime(5_000);
    expect(t.sendChatAction).toHaveBeenCalledTimes(3);
    expect(t.sent).toEqual([{ chatId: CHAT, text: "<b>done</b>", threadId: 77 }]);
  });

  it("says so when an aborted turn has no text", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.turnCompleted("a", "", true);
    expect(t.sent[0]?.text).toBe("（已中断）");
  });

  it("recreates a deleted topic and resends there once", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    await t.gateway.turnCompleted("a", "hello", false);
    expect(t.sent).toEqual([{ chatId: CHAT, text: "hello", threadId: 78 }]);
    await t.gateway.handleUpdate(topicMessage("again", 78));
    expect(await events(t.gateway, "a")).toEqual([{ type: "prompt", text: "again" }]);
  });

  it("sends the next answer to the new topic too when it comes while that one is being made", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    const creating = holdNext(t.api, { message_thread_id: 90 });
    const answers = [t.gateway.turnCompleted("a", "one", false)];
    await creating.started();
    answers.push(t.gateway.turnCompleted("a", "two", false));
    creating.release();
    await Promise.all(answers);
    expect(t.sent).toEqual([{ chatId: CHAT, text: "one", threadId: 90 }, { chatId: CHAT, text: "two", threadId: 90 }]);
  });

  it("sends an answer with a table as a Rich Message too, also when it was held back; others as HTML only", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const table = "说明\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |";
    const rich = () => (t.sendText.mock.calls.at(-1) as unknown[])[4];
    await t.gateway.turnCompleted("a", "no table", false);
    expect(rich()).toBeUndefined();
    await t.gateway.turnCompleted("a", table, false);
    expect(rich()).toBe(table);
    expect(t.sent.at(-1)).toMatchObject({ threadId: 77, text: expect.stringContaining("<b>甲</b>: 1") });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    await t.gateway.turnCompleted("a", table, false);
    expect(t.sent.at(-1)?.threadId).toBe(78);
    expect(rich()).toBe(table);
    const net = offline(t);
    await t.gateway.turnCompleted("a", table, false);
    net.online();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rich()).toBe(`（网络中断，补发不到 1 分钟前的回复）\n\n${table}`);
  });

  /** Telegram unreachable until `online()` is called. */
  function offline(t: ReturnType<typeof setup>) {
    const send = t.sendText.getMockImplementation()!;
    let up = false;
    let refuseNext: string | undefined;
    t.sendText.mockImplementation(async (...args: Parameters<typeof send>) => {
      if (!up) throw new Error("Telegram API request failed: fetch failed");
      if (refuseNext) { const text = refuseNext; refuseNext = undefined; throw new Error(text); }
      return send(...args);
    });
    return { online: () => { up = true; }, refuseNext: (text: string) => { refuseNext = text; } };
  }

  it("holds answers the network lost and resends them in order, with a note, once Telegram is reachable", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const net = offline(t);
    await t.gateway.turnCompleted("a", "first", false);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(t.sent).toEqual([]);
    await t.gateway.turnCompleted("a", "second", false);
    expect(t.gateway.heldAnswers).toBe(2);
    net.online();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent).toEqual([
      { chatId: CHAT, text: "（网络中断，补发 1 分钟前的回复）\nfirst", threadId: 77 },
      { chatId: CHAT, text: "（网络中断，补发不到 1 分钟前的回复）\nsecond", threadId: 77 },
    ]);
    expect(t.gateway.heldAnswers).toBe(0);
    await t.gateway.turnCompleted("a", "third", false);
    expect(t.sent[2]).toEqual({ chatId: CHAT, text: "third", threadId: 77 });
  });

  it("holds answers Telegram's rate limit kept back to the last try, too, for as long as it lasts", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const limit = new TelegramApiRequestError("Too Many Requests: retry after 30", 30);
    t.sendText.mockRejectedValueOnce(limit).mockRejectedValueOnce(limit).mockRejectedValueOnce(limit);
    await t.gateway.turnCompleted("a", "first", false);
    await t.gateway.turnCompleted("a", "second", false); // tries the first one again
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent).toEqual([]);
    expect(t.gateway.heldAnswers).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent.map(m => m.text)).toEqual(["（Telegram 限流，补发不到 1 分钟前的回复）\nfirst",
      "（Telegram 限流，补发不到 1 分钟前的回复）\nsecond"]);
    expect(t.gateway.heldAnswers).toBe(0);
  });

  it("holds answers while Telegram's server fails, but lets one it cannot take block the others for an hour at most", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
    const serverDown = new TelegramApiRequestError("Bad Gateway", undefined, 502);
    let failure = (_text: string): Error | undefined => serverDown;
    t.sendText.mockImplementation(async (chatId, text, threadId) => {
      const error = failure(text);
      if (error) throw error;
      t.sent.push({ chatId, text, threadId });
      return [{ message_id: t.sent.length }];
    });
    await t.gateway.turnCompleted("a", "bad", false);
    await t.gateway.turnCompleted("a", "good", false);
    await minutes(50);
    failure = () => new Error("Telegram API request failed: fetch failed"); // that can last
    await minutes(120);
    failure = () => serverDown;
    await minutes(30);
    expect(t.gateway.heldAnswers).toBe(2);
    failure = text => text.endsWith("bad") ? serverDown : undefined;
    await minutes(29);
    expect(t.sent).toEqual([]);
    await minutes(2);
    expect(t.sent.map(m => m.text)).toEqual(["（Telegram 故障，补发 230 分钟前的回复）\ngood"]);
    expect(t.logged).toEqual([expect.stringContaining("Bad Gateway"), expect.stringContaining("resent 1")]);
    expect(t.gateway.heldAnswers).toBe(0);
  });

  it("still fails an answer Telegram refuses, without holding it", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.sendText.mockRejectedValueOnce(new TelegramApiRequestError("Bad Request: can't parse entities"));
    await expect(t.gateway.turnCompleted("a", "hello", false)).rejects.toThrow(/parse entities/);
    expect(t.gateway.heldAnswers).toBe(0);
  });

  it("drops a held answer Telegram then refuses and sends the rest", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const net = offline(t);
    await t.gateway.turnCompleted("a", "lost", false);
    await t.gateway.turnCompleted("a", "kept", false);
    net.online();
    net.refuseNext("Bad Request: message thread not found");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent.map(m => m.text)).toEqual(["（网络中断，补发不到 1 分钟前的回复）\nkept"]);
    expect(t.gateway.heldAnswers).toBe(0);
  });

  it("holds at most 50 answers, dropping the oldest", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const net = offline(t);
    for (let i = 0; i < 52; i++) await t.gateway.turnCompleted("a", `n${i}`, false);
    expect(t.gateway.heldAnswers).toBe(50);
    net.online();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent).toHaveLength(50);
    expect(t.sent[0]?.text.endsWith("\nn2")).toBe(true);
    expect(t.sent[49]?.text.endsWith("\nn51")).toBe(true);
  });
});

describe("BotGateway taking over finished answers (/turn-complete)", () => {
  it("says so when it does not know the session, which brings the answer again once it is registered", async () => {
    const t = setup();
    expect(await t.gateway.takeAnswer("a", "done", false, 0, 1_000)).toEqual({ unknown: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    expect(await t.gateway.takeAnswer("a", "done", false, 59_999, 1_000)).toEqual({});
    expect(t.sent).toEqual([{ chatId: CHAT, text: "done", threadId: 77 }]);
  });

  it("notes how old an answer is that waited for the gateway for a minute or more", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const table = "| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |";
    await t.gateway.takeAnswer("a", table, false, 185_000, 1_000);
    expect(t.sent[0]?.text.startsWith("（网关中断，补发 3 分钟前的回复）\n")).toBe(true);
    expect((t.sendText.mock.calls[0] as unknown[])[4]).toBe(`（网关中断，补发 3 分钟前的回复）\n\n${table}`);
    // Also in a new topic, and when the network holds it back as well.
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    await t.gateway.takeAnswer("a", "moved", false, 185_000, 1_000);
    expect(t.sent.at(-1)).toEqual({ chatId: CHAT, text: "（网关中断，补发 3 分钟前的回复）\nmoved", threadId: 78 });
    t.sendText.mockRejectedValueOnce(new Error("Telegram API request failed: fetch failed"));
    await t.gateway.takeAnswer("a", "held", false, 185_000, 1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent.at(-1)?.text).toBe("（网络中断，补发 3 分钟前的回复）\nheld");
  });

  it("answers before Claude Code gives up, and does not ask for a refused answer again", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const slow = holdNext(t.sendText); // the rate limit: up to a minute
    let reply: unknown;
    void t.gateway.takeAnswer("a", "slow", false, 0, 20_000).then(result => { reply = result; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(reply).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply).toEqual({ held: true });
    slow.release();
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: can't parse entities"));
    expect(await t.gateway.takeAnswer("a", "refused", false, 0, 20_000)).toEqual({});
    expect(t.logged).toEqual([expect.stringContaining("can't parse entities")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says while an answer still waits here, so that Pi sends none past it", async () => {
    vi.useFakeTimers();
    const t = setup(undefined, { rich: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.sendText.mockRejectedValueOnce(new Error("Telegram API request failed: fetch failed"));
    expect(await t.gateway.takeAnswer("a", "one", false, 0, 1_000)).toEqual({ held: true });
    expect(await t.gateway.takeAnswer("a", "two", false, 0, 1_000)).toEqual({});
    expect(t.sent.map(m => m.text)).toEqual(["（网络中断，补发不到 1 分钟前的回复）\none", "（网络中断，补发不到 1 分钟前的回复）\ntwo"]);
  });

  it("makes no new topic for an answer of Pi, which would go on in the old one", async () => {
    const t = setup(undefined, { rich: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.sendText.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    expect(await t.gateway.takeAnswer("a", "done", false, 0, 1_000)).toEqual({});
    expect(t.api.mock.calls.filter(([method]) => method === "createForumTopic")).toHaveLength(1);
    expect(t.logged).toEqual([expect.stringContaining("thread not found")]);
  });

  it("sends the answers of a session in order while Telegram holds the first one back, also when Claude Code exits", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const first = holdNext(t.sendText);
    await t.gateway.takeAnswer("a", "one", false, 0, 1);
    await t.gateway.takeAnswer("a", "two", false, 0, 1);
    t.gateway.close("a");
    await new Promise(done => setTimeout(done, 20));
    expect(t.sent).toEqual([]);
    first.release();
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, text: "two", threadId: 77 }]));
  });
});

describe("BotGateway buttons", () => {
  async function withPrompt(labels = ["✅ 允许", "❌ 拒绝"], textLabel?: string) {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    expect(await t.gateway.openPrompt("a", "p1", "Claude 请求使用 Bash", "rm -rf <build>", labels, textLabel)).toEqual({ shown: true, messageId: 501 });
    return t;
  }

  it("shows escaped buttons in the session's topic, and a tap answers a waiting call", async () => {
    const t = await withPrompt();
    expect(t.buttons[0]).toMatchObject({ threadId: 77, rows: [[{ text: "✅ 允许", value: "p:p1:0" }], [{ text: "❌ 拒绝", value: "p:p1:1" }]] });
    expect(t.buttons[0]!.text).toContain("&lt;build&gt;");
    const waiting = t.gateway.wait("p1", 10_000);
    await t.gateway.handleUpdate(tap("p:p1:1"));
    expect(await waiting).toEqual({ answer: "❌ 拒绝" });
    expect(t.editText.mock.calls[0]![2]).toContain("→ ❌ 拒绝");
  });

  it("keeps a tap that arrives between two waits", async () => {
    const t = await withPrompt(["Tea", "Coffee"]);
    await t.gateway.handleUpdate(tap("p:p1:0"));
    expect(await t.gateway.wait("p1", 10_000)).toEqual({ answer: "Tea" });
  });

  it("ignores taps from other users and second taps", async () => {
    const t = await withPrompt(["Yes", "No"]);
    await t.gateway.handleUpdate(tap("p:p1:0", 999));
    await t.gateway.handleUpdate(tap("p:p1:1"));
    await t.gateway.handleUpdate(tap("p:p1:0"));
    expect(await t.gateway.wait("p1", 10_000)).toEqual({ answer: "No" });
  });

  it("takes the buttons back when the terminal answers first", async () => {
    const t = await withPrompt();
    const waiting = t.gateway.wait("p1", 10_000);
    await t.gateway.resolveElsewhere("p1");
    expect(await waiting).toEqual({ cancelled: true });
    expect(t.editText.mock.calls[0]![2]).toContain("已在终端处理");
    await t.gateway.handleUpdate(tap("p:p1:0"));
    expect(t.answerCallbackQuery).toHaveBeenLastCalledWith("cb1", "这张卡片已处理或已失效，请看终端。");
  });

  it("takes a session's buttons back when it goes away", async () => {
    const t = await withPrompt();
    t.gateway.close("a");
    await vi.waitFor(() => expect(t.editText).toHaveBeenCalled());
    expect(t.editText.mock.calls[0]![2]).toContain("已在终端处理");
  });

  it("returns pending when nobody answers in time", async () => {
    vi.useFakeTimers();
    const t = await withPrompt();
    const waiting = t.gateway.wait("p1", 1_000);
    vi.advanceTimersByTime(1_000);
    expect(await waiting).toEqual({ pending: true });
  });

  it("takes the next topic text as the answer after the custom-input button; commands still work", async () => {
    const t = await withPrompt(["是", "否", "✏️ 自定义输入"], "✏️ 自定义输入");
    const waiting = t.gateway.wait("p1", 10_000);
    await t.gateway.handleUpdate(tap("p:p1:2"));
    expect(t.editText.mock.calls[0]![2]).toContain("请直接在话题里发送你的回答");
    await t.gateway.handleUpdate(topicMessage("/usage"));
    await t.gateway.handleUpdate(topicMessage("看情况再说"));
    expect(await waiting).toEqual({ answer: "看情况再说" });
    await t.gateway.handleUpdate(topicMessage("next task"));
    expect(await events(t.gateway, "a")).toEqual([{ type: "usage" }, { type: "prompt", text: "next task" }]);
  });

  it("does not show buttons without a topic or for an unknown session", async () => {
    const t = setup({ botToken: TOKEN, forumChatId: CHAT });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    expect(await t.gateway.openPrompt("a", "p1", "Q", "", ["Yes", "No"])).toEqual({ shown: false });
    expect(await t.gateway.openPrompt("zzz", "p2", "Q", "", ["Yes", "No"])).toEqual({ shown: false });
    expect(t.buttons).toEqual([]);
  });

  it("shows a question once, though its session asks again while Telegram holds it back", async () => {
    const t = setup();
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    const ask = () => t.gateway.openPrompt("a", "p1", "Q", "", ["Yes", "No"]);
    t.sendButtons.mockRejectedValueOnce(new TelegramApiRequestError("Too Many Requests: retry after 30", 30));
    expect(await ask()).toEqual({ shown: false, held: true });
    const slow = holdNext(t.sendButtons, { message_id: 600 });
    const both = Promise.all([ask(), ask()]);
    await slow.started();
    slow.release();
    expect(await both).toEqual([{ shown: true, messageId: 600 }, { shown: true, messageId: 600 }]);
    expect(t.sendButtons).toHaveBeenCalledTimes(2);
    expect(t.logged).toEqual([]);
    t.sendButtons.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
    expect(await t.gateway.openPrompt("a", "p2", "Q", "", ["Yes", "No"])).toEqual({ shown: false });
    expect(t.logged).toEqual([expect.stringContaining("thread not found")]);
  });

  describe("shown by the gateway before this one", () => {
    /** This gateway has just started. */
    const restarted = async () => {
      const t = setup(undefined, { sessionsBackBy: Date.now() + 10_000 });
      await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
      return { ...t, takeUp: (labels = ["✅ 允许", "❌ 拒绝"], textLabel?: string) =>
        t.gateway.openPrompt("a", "p1", "Claude 请求使用 Bash", "ls", labels, textLabel, 321) };
    };

    it("goes on with the same message, also for a tap that comes before the session has brought it", async () => {
      const t = await restarted();
      const tapped = t.gateway.handleUpdate(tap("p:p1:0"));
      await new Promise(done => setTimeout(done, 20));
      expect(t.answerCallbackQuery).not.toHaveBeenCalled();
      expect(await t.takeUp()).toEqual({ shown: true, messageId: 321 });
      await tapped;
      expect(await t.takeUp()).toEqual({ shown: true, messageId: 321 }); // only its connection broke: the answer is still there
      expect(t.buttons).toEqual([]);
      expect(await t.gateway.wait("p1", 10_000)).toEqual({ answer: "✅ 允许" });
      await vi.waitFor(() => expect(t.editText).toHaveBeenCalledWith(CHAT, 321, expect.stringContaining("→ ✅ 允许")));
    });

    it("takes a text as the answer: the custom-input button may have been tapped before", async () => {
      const t = await restarted();
      await t.takeUp(["是", "否", "✏️ 自定义输入"], "✏️ 自定义输入");
      await t.gateway.handleUpdate(topicMessage("看情况再说"));
      expect(await t.gateway.wait("p1", 10_000)).toEqual({ answer: "看情况再说" });
    });

    it("says so on a tap when nobody brought it in time", async () => {
      vi.useFakeTimers();
      const t = await restarted();
      const tapped = t.gateway.handleUpdate(tap("p:p1:0"));
      await vi.advanceTimersByTimeAsync(9_900);
      expect(t.answerCallbackQuery).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await tapped;
      expect(t.answerCallbackQuery.mock.calls).toEqual([["cb1", "这张卡片已处理或已失效，请看终端。"]]);
    });
  });
});

describe("BotGateway rich mode (Pi)", () => {
  async function raw(gateway: BotGateway, connId: string): Promise<TelegramUpdate[]> {
    const reply = await gateway.poll(connId, 0);
    return "events" in reply ? reply.events.flatMap(e => e.type === "update" ? [e.update] : []) : [];
  }

  it("hands the raw update of a session's topic to that session, commands included", async () => {
    const t = setup(undefined, { rich: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.open({ connId: "b", cwd: "/work/beta" });
    const slash = topicMessage("/model", 77);
    await t.gateway.handleUpdate(slash);
    await t.gateway.handleUpdate(topicMessage("for beta", 78));
    await t.gateway.handleUpdate(topicMessage("not you", 77, 1));
    expect(await raw(t.gateway, "a")).toEqual([slash]);
    expect((await raw(t.gateway, "b")).map(u => u.message?.text)).toEqual(["for beta"]);
    expect(t.sent).toEqual([]);
  });

  it("routes a callback by its thread, or by a reported button message when the thread is missing", async () => {
    const t = setup(undefined, { rich: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    await t.gateway.open({ connId: "b", cwd: "/work/beta" });
    await t.gateway.poll("b", 0, [501]);
    const threadless = tap("x:1");
    await t.gateway.handleUpdate(threadless);
    const [delivered] = await raw(t.gateway, "b");
    expect(delivered?.callback_query?.data).toBe("x:1");
    expect(delivered?.callback_query?.message?.message_thread_id).toBe(78);
    expect(await raw(t.gateway, "a")).toEqual([]);
  });

  it("says so in a topic whose Pi is offline, and answers a stale button", async () => {
    const t = setup(undefined, { rich: true });
    await t.gateway.open({ connId: "a", cwd: "/work/alpha" });
    t.gateway.close("a");
    await t.gateway.handleUpdate(topicMessage("anyone?"));
    expect(t.sent.at(-1)?.text).toContain("Pi 会话");
    await t.gateway.handleUpdate(tap("x:1"));
    expect(t.answerCallbackQuery).toHaveBeenLastCalledWith("cb1", "已过期");
  });

  it("adopts the topic a session already knew instead of creating one", async () => {
    const t = setup(undefined, { rich: true });
    expect(await t.gateway.open({ connId: "a", cwd: "/work/alpha", legacyThreadId: 135 })).toMatchObject({ ok: true, threadId: 135 });
    expect(t.api.mock.calls.map(c => c[0])).toEqual(["reopenForumTopic"]);
  });

  it("reads Pi's existing topic map, and treats an unknown-result create as absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-topics-"));
    dirs.push(dir);
    const topicsPath = join(dir, "tg-runtime", "abc", "topics.json");
    mkdirSync(join(dir, "tg-runtime", "abc"), { recursive: true });
    writeFileSync(topicsPath, JSON.stringify({ version: 1, topics: {
      [JSON.stringify([botKey(TOKEN), CHAT, "/work/alpha"])]: { threadId: 604, cwd: "/work/alpha", updatedAt: "x" },
      [JSON.stringify([botKey(TOKEN), CHAT, "/work/beta"])]: { threadId: null, state: "create-unknown", cwd: "/work/beta", updatedAt: "x" },
    } }));
    const t = setup(undefined, { rich: true, topicsPath });
    expect(await t.gateway.open({ connId: "a", cwd: "/work/alpha" })).toMatchObject({ ok: true, threadId: 604 });
    expect(await t.gateway.open({ connId: "b", cwd: "/work/beta" })).toMatchObject({ ok: true, threadId: 77 });
    expect(t.api.mock.calls.filter(c => c[0] === "createForumTopic")).toHaveLength(1);
  });
});

describe("BotGateway sessions without a usable pid (Pi in a container)", () => {
  /** One Pi session, without a pid unless the test gives one, waiting in a poll whose connection the test can break. */
  async function connected({ pid, ...options }: Parameters<typeof setup>[1] & { pid?: number } = {}) {
    vi.useFakeTimers();
    const t = setup(undefined, { rich: true, ...options });
    const poll = (connId = "a") => {
      const connection = new AbortController();
      return { kill: () => connection.abort(), reply: t.gateway.poll(connId, 20_000, [], connection.signal) };
    };
    const open = (connId: string, claudeSessionId: string) =>
      t.gateway.open({ connId, cwd: "/work/alpha", claudeSessionId, ...(pid === undefined ? {} : { pid }) });
    expect(await open("a", "s1")).toMatchObject({ ok: true, threadId: 77 });
    await t.gateway.poll("a", 0); // the "topic created" log
    return { ...t, open, poll };
  }

  it("frees the directory at once when Pi says goodbye", async () => {
    const t = await connected();
    const { reply } = t.poll();
    t.gateway.close("a");
    expect(await reply).toEqual({ events: [] });
    expect(await t.open("b", "s2")).toMatchObject({ ok: true });
  });

  it("gives the directory to a new session 10 s after the old one was killed", async () => {
    const t = await connected();
    t.poll().kill();
    vi.advanceTimersByTime(SESSION_LOST_MS - 1);
    expect(await t.open("b", "s2")).toMatchObject({ ok: false, reason: expect.stringContaining("已有另一个 Pi 会话") });
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await t.open("b", "s2")).toMatchObject({ ok: true, threadId: 77 });
    expect(t.gateway.listSessions()).toEqual([{ cwd: "/work/alpha", threadId: 77, sessionId: "s2" }]);
  });

  it("drops a killed session by itself, so its topic says it is offline", async () => {
    const t = await connected();
    t.poll().kill();
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    expect(t.sent).toEqual([]);
    await t.gateway.handleUpdate(topicMessage("anyone?"));
    expect(t.sent.at(-1)?.text).toContain("现在没有在线的 Pi 会话");
  });

  it("takes the same session back at once, before the old connection is given up", async () => {
    const t = await connected();
    t.poll().kill();
    await t.gateway.handleUpdate(topicMessage("for the one before"));
    expect(await t.open("b", "s1")).toMatchObject({ ok: true, threadId: 77 });
    expect(t.gateway.sessionCount).toBe(1);
    // Without a pid this may be another process (the container started again): reported, not handed over.
    expect(t.sent.map(m => m.text)).toEqual(["Pi 会话已断开，有 1 条消息没有处理，请重新发送。"]);
  });

  it("keeps messages for a connection that comes back, and delivers them once", async () => {
    const t = await connected();
    t.poll().kill();
    await t.gateway.handleUpdate(topicMessage("while it was away"));
    vi.advanceTimersByTime(3_000);
    const { reply } = t.poll();
    expect(await reply).toMatchObject({ events: [{ type: "update", update: { message: { text: "while it was away" } } }] });
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(1);
    expect(t.sent).toEqual([]);
  });

  it("says how many messages a lost session left unhandled", async () => {
    const t = await connected();
    t.poll().kill();
    await t.gateway.handleUpdate(topicMessage("one"));
    await t.gateway.handleUpdate(topicMessage("two"));
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, threadId: 77, text: "Pi 会话已断开，有 2 条消息没有处理，请重新发送。" }]));
  });

  it("does not mistake the end of an earlier poll for a lost session", async () => {
    const t = await connected();
    const first = t.poll();
    const second = t.poll();
    expect(await first.reply).toEqual({ events: [] });
    first.kill();
    await t.gateway.handleUpdate(topicMessage("still here"));
    expect(await second.reply).toMatchObject({ events: [{ type: "update" }] });
    second.kill();
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(1);
  });

  it("still drops a session that only stopped polling (a frozen container)", async () => {
    const t = await connected();
    const { reply } = t.poll();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await reply).toEqual({ events: [] });
    vi.advanceTimersByTime(SESSION_STALE_MS + 1);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
  });

  it("says so when a frozen Pi never took the message it was handed", async () => {
    const t = await connected({ pid: 100 });
    const { reply } = t.poll();
    await t.gateway.handleUpdate(topicMessage("anyone awake?"));
    expect(await reply).toMatchObject({ events: [{}] });
    vi.advanceTimersByTime(SESSION_STALE_MS);
    t.gateway.reap();
    expect(t.sent).toEqual([]);
    vi.advanceTimersByTime(1);
    t.gateway.reap();
    await vi.waitFor(() => expect(t.sent.map(s => s.text)).toEqual(["Pi 会话已断开，有 1 条消息没有处理，请重新发送。"]));
  });

  it("keeps messages for a Pi with a pid as long as its process runs, and delivers them once", async () => {
    const t = await connected({ pid: 100 });
    t.poll().kill();
    await t.gateway.handleUpdate(topicMessage("while it was away"));
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(await t.poll().reply).toMatchObject({ events: [{ type: "update", update: { message: { text: "while it was away" } } }] });
    const { reply } = t.poll();
    vi.advanceTimersByTime(20_000);
    expect(await reply).toEqual({ events: [] });
    expect(t.sent).toEqual([]);
  });

  it("says how many messages a Pi with a pid left unhandled when it crashed", async () => {
    let alive = true;
    const t = await connected({ pid: 100, alive: () => alive });
    t.poll().kill();
    alive = false;
    await t.gateway.handleUpdate(topicMessage("are you there?"));
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, threadId: 77, text: "Pi 会话已断开，有 1 条消息没有处理，请重新发送。" }]));
  });

  it("counts a message that went out just as Pi died, but none that Pi had taken", async () => {
    let alive = true;
    const t = await connected({ pid: 100, alive: () => alive });
    const first = t.poll();
    await t.gateway.handleUpdate(topicMessage("taken"));
    expect(await first.reply).toMatchObject({ events: [{}] });
    const second = t.poll(); // it asks again: the first one arrived
    await t.gateway.handleUpdate(topicMessage("into the void"));
    expect(await second.reply).toMatchObject({ events: [{}] });
    alive = false;
    await t.gateway.handleUpdate(topicMessage("a moment later"));
    t.gateway.reap();
    await vi.waitFor(() => expect(t.sent.map(s => s.text)).toEqual(["Pi 会话已断开，有 2 条消息没有处理，请重新发送。"]));
  });

  it("reports nothing when Pi exits after it took everything", async () => {
    const t = await connected({ pid: 100 });
    const first = t.poll();
    await t.gateway.handleUpdate(topicMessage("taken"));
    expect(await first.reply).toMatchObject({ events: [{}] });
    t.poll();
    t.gateway.close("a");
    expect(t.gateway.sessionCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.sent).toEqual([]);
  });
});

describe("BotGateway when Claude Code is gone without a goodbye (thin)", () => {
  const photo = mediaMessage({ ...PHOTO, caption: "look" });
  const albumPhoto = (id: string) => mediaMessage({ media_group_id: "g", photo: [{ file_id: id, file_size: 1 }] });
  const unhandled = (count: number) => `Claude Code 会话已断开，有 ${count} 条消息没有处理，请重新发送。`;
  const offline = "目录 /work/alpha 现在没有在线的 Claude Code 会话，本条未处理。";

  /** Claude Code (process 100, session s1) in the topic of /work/alpha; each poll has a connection that can break. */
  async function connected(options: Parameters<typeof setup>[1] & { noPid?: boolean } = {}) {
    vi.useFakeTimers();
    const live = new Set([100, 200]);
    const t = setup(undefined, { alive: pid => live.has(pid), saveFile: async (_cwd, id) => `/cache/${id}.jpg`, ...options });
    const open = (connId: string, pid = 100, claudeSessionId = "s1", taken?: number) => t.gateway.open({ connId, cwd: "/work/alpha",
      ...(options.noPid ? {} : { pid }), pane: "%3", modDir: "/m", claudeSessionId, taken });
    const poll = (connId = "a") => {
      const connection = new AbortController();
      return { reply: t.gateway.poll(connId, 20_000, [], connection.signal), breaks: () => connection.abort() };
    };
    /** `kill -9`: its connections break at once, the next check finds the process gone. */
    const kill = (waiting?: ReturnType<typeof poll>) => { waiting?.breaks(); live.delete(100); };
    await open("a");
    await t.gateway.poll("a", 0); // the "topic created" log
    const texts = () => t.sent.slice(1).map(m => m.text); // without "会话已接入"
    return { ...t, open, poll, kill, texts };
  }

  it("says how many messages it left unhandled: text, commands and pictures, but no log lines", async () => {
    const t = await connected();
    t.kill(t.poll());
    for (const update of [topicMessage("are you there?"), topicMessage("/restart"), photo]) await t.gateway.handleUpdate(update);
    t.gateway.broadcastLog("a polling conflict");
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    expect(t.texts()).toEqual([unhandled(3)]);
    expect(t.sent.at(-1)).toMatchObject({ chatId: CHAT, threadId: 77 });
  });

  it("counts a message that went out just as it died, but none that it had taken", async () => {
    const t = await connected();
    const first = t.poll();
    await t.gateway.handleUpdate(topicMessage("taken"));
    expect(await first.reply).toEqual({ events: [{ type: "prompt", text: "taken" }] });
    const second = t.poll(); // it asks again: the first one arrived
    await t.gateway.handleUpdate(topicMessage("into the void"));
    expect(await second.reply).toMatchObject({ events: [{}] });
    t.kill();
    await t.gateway.handleUpdate(topicMessage("a moment later"));
    t.gateway.reap();
    expect(t.texts()).toEqual([unhandled(2)]);
  });

  it.each([false, true])("keeps messages for a connection that only broke, and delivers them once (pid unknown: %s)", async (noPid) => {
    const t = await connected({ noPid });
    const waiting = t.poll();
    waiting.breaks();
    expect(await waiting.reply).toEqual({ events: [] });
    await t.gateway.handleUpdate(topicMessage("while it was away"));
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(1);
    expect(await t.poll().reply).toEqual({ events: [{ type: "prompt", text: "while it was away" }] });
    t.poll();
    t.gateway.close("a");
    expect(t.texts()).toEqual([]);
  });

  it("hands them over when the same session registers again from the same process (a plugin reload)", async () => {
    const t = await connected();
    t.poll().breaks();
    await t.gateway.handleUpdate(topicMessage("before"));
    let confirm!: () => void;
    t.api.mockImplementationOnce(() => new Promise<true>(done => { confirm = () => done(true); }));
    const opening = t.open("b");
    await vi.waitFor(() => expect(confirm).toBeDefined());
    await t.gateway.handleUpdate(topicMessage("while the topic is checked"));
    confirm();
    expect(await opening).toMatchObject({ ok: true, threadId: 77 });
    expect(await t.poll("b").reply).toEqual({ events: [
      { type: "prompt", text: "before" }, { type: "prompt", text: "while the topic is checked" }] });
    expect(t.texts()).toEqual([]);
  });

  it.each([
    ["what it has not taken of the messages just handed out", 3, ["three", "four"], []],
    ["nothing again when it has taken them all", 5, [], []],
    ["nothing again when it cannot tell (an older plugin), and says so", undefined, [], [unhandled(3)]],
  ])("gives a reloaded plugin %s", async (_what, taken, missing, said) => {
    const t = await connected(); // its first event was the "topic created" log
    for (const texts of [["one"], ["two", "three", "four"]]) {
      for (const text of texts) await t.gateway.handleUpdate(topicMessage(text));
      expect(await t.poll().reply).toEqual({ events: texts.map(text => ({ type: "prompt", text })) });
    }
    await t.open("b", 100, "s1", taken);
    await t.open("c", 100, "s1", taken); // reloaded once more before it asked for anything
    await t.gateway.handleUpdate(topicMessage("five"));
    expect(await t.poll("c").reply).toEqual({ events: [...missing, "five"].map(text => ({ type: "prompt", text })) });
    expect(t.texts()).toEqual(said);
  });

  it("keeps the topic while the same connection registers again (/clear, a failed poll)", async () => {
    let finish!: (path: string) => void;
    const t = await connected({ saveFile: () => new Promise(done => { finish = done; }) });
    const downloading = t.gateway.handleUpdate(photo);
    let confirm!: () => void;
    t.api.mockImplementationOnce(() => new Promise<true>(done => { confirm = () => done(true); }));
    const opening = t.open("a", 100, "s2");
    await vi.waitFor(() => expect(confirm).toBeDefined());
    finish("/cache/large.jpg");
    await downloading;
    await t.gateway.handleUpdate(topicMessage("next"));
    confirm();
    expect(await opening).toMatchObject({ ok: true, threadId: 77 });
    expect(await t.poll().reply).toEqual({ events: [
      { type: "prompt", text: "look\n[Telegram 图片] /cache/large.jpg" }, { type: "prompt", text: "next" }] });
    await vi.waitFor(() => expect(t.texts()).toEqual(["Claude Code 会话已接入。本话题对应目录 /work/alpha"]));
  });

  it("does not hand them to another process that resumes the session: it says so instead", async () => {
    const t = await connected();
    t.kill(t.poll());
    await t.gateway.handleUpdate(topicMessage("lost"));
    expect(await t.open("b", 200)).toMatchObject({ ok: true, threadId: 77 });
    expect(t.texts()).toEqual([unhandled(1)]);
    t.poll("b");
    t.gateway.close("b");
    expect(t.texts()).toEqual([unhandled(1)]);
  });

  it("says nothing when it restarts or exits after it took everything", async () => {
    const t = await connected();
    const first = t.poll();
    await t.gateway.handleUpdate(topicMessage("/restart"));
    expect(await first.reply).toEqual({ events: [{ type: "restart" }] });
    await t.gateway.prepareRestart("a", "s1");
    t.gateway.close("a"); // it may leave without another poll
    await t.open("b", 200);
    await vi.waitFor(() => expect(t.texts()).toEqual(["正在重启 Claude Code…", "Claude Code 已重启，对话已接上。"]));
  });

  it("gives an album, and a picture still downloading, to the session in the topic by then, or says nobody is there", async () => {
    let finish!: (path: string) => void;
    const t = await connected({ saveFile: async (_cwd, id) => id === "large" ? new Promise(done => { finish = done; }) : `/cache/${id}.jpg` });
    // Killed while the album is collected and the picture downloads; the next session is there before both are ready.
    for (const id of ["p1", "p2"]) await t.gateway.handleUpdate(albumPhoto(id));
    const downloading = t.gateway.handleUpdate(photo);
    t.kill();
    await t.open("b", 200, "s2");
    finish("/cache/large.jpg");
    await downloading;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await t.poll("b").reply).toEqual({ events: [{ type: "prompt", text: "look\n[Telegram 图片] /cache/large.jpg" },
      { type: "prompt", text: "[Telegram 图片 1/2] /cache/p1.jpg\n[Telegram 图片 2/2] /cache/p2.jpg" }] });
    t.poll("b");
    // Nobody follows this time.
    await t.gateway.handleUpdate(albumPhoto("p3"));
    t.gateway.close("b");
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(t.texts().slice(1)).toEqual([offline])); // after the second "会话已接入"
  });
});

describe("BotGateway while Pi replaces its session (/new, /reload …)", () => {
  const PI = 100;
  const message = (update_id: number, text: string, threadId = 77) => ({ ...topicMessage(text, threadId), update_id });
  /** One Pi session (process 100) connected to the topic of /work/alpha. */
  async function connected(options: Parameters<typeof setup>[1] & { pid?: number } = { pid: PI }) {
    vi.useFakeTimers();
    const t = setup(undefined, { rich: true, ...options });
    const open = (connId: string, { cwd = "/work/alpha", pid = options.pid } = {}) =>
      t.gateway.open({ connId, cwd, claudeSessionId: `session of ${connId}`, ...(pid === undefined ? {} : { pid }) });
    const texts = async (connId: string) => {
      const polled = t.gateway.poll(connId, 0);
      vi.advanceTimersByTime(0);
      const reply = await polled;
      return "events" in reply ? reply.events.flatMap(e => e.type === "update" ? [e.update.message?.text] : []) : reply;
    };
    expect(await open("a")).toMatchObject({ ok: true, threadId: 77 });
    await t.gateway.poll("a", 0); // the "topic created" log
    return { ...t, open, texts };
  }

  it.each([["with a pid", PI], ["without one (a container)", undefined]])(
    "hands the next session what came in meanwhile, once and in order: a Pi %s", async (_name, pid) => {
    const t = await connected({ pid });
    const waiting = t.gateway.poll("a", 20_000);
    t.gateway.close("a", true, [message(2, "held by the old session")]);
    expect(await waiting).toEqual({ events: [] });
    await t.gateway.handleUpdate(message(4, "nobody there"));
    t.gateway.close("a", true, [message(3, "brought by its last poll")]);
    expect(await t.texts("a")).toEqual({ unknown: true });
    expect(await t.open("b")).toMatchObject({ ok: true, threadId: 77, handover: true });
    expect(await t.texts("b")).toEqual(["held by the old session", "brought by its last poll", "nobody there"]);
    vi.advanceTimersByTime(SESSION_LOST_MS);
    t.gateway.reap();
    expect(t.gateway.listSessions()).toEqual([{ cwd: "/work/alpha", threadId: 77, sessionId: "session of b", ...(pid ? { pid } : {}) }]);
    expect(t.sent).toEqual([]);
  });

  it("keeps what comes in while the next session's topic is still being checked, also when that one is replaced too", async () => {
    const t = await connected();
    t.gateway.close("a", true);
    let confirm!: () => void;
    t.api.mockImplementationOnce(() => new Promise<true>(done => { confirm = () => done(true); }));
    const opening = t.open("b");
    await vi.waitFor(() => expect(confirm).toBeDefined());
    await t.gateway.handleUpdate(message(2, "early"));
    t.gateway.close("b", true);
    confirm();
    await opening;
    expect(await t.open("c")).toMatchObject({ ok: true, threadId: 77 });
    expect(await t.texts("c")).toEqual(["early"]);
    expect(t.sent).toEqual([]);
  });

  it("says how many messages were left when no session follows within 10 s", async () => {
    const t = await connected();
    t.gateway.close("a", true, [message(2, "one")]);
    await t.gateway.handleUpdate(message(3, "two"));
    vi.advanceTimersByTime(SESSION_LOST_MS - 1);
    t.gateway.reap();
    expect(t.sent).toEqual([]);
    vi.advanceTimersByTime(1);
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, threadId: 77, text: "Pi 会话已断开，有 2 条消息没有处理，请重新发送。" }]));
    await t.gateway.handleUpdate(message(4, "anyone?"));
    expect(t.sent.at(-1)?.text).toContain("现在没有在线的 Pi 会话");
  });

  it("says so at once when Pi exits with messages it did not handle", async () => {
    const t = await connected();
    t.gateway.close("a", false, [message(2, "held")]);
    expect(t.gateway.sessionCount).toBe(0);
    await vi.waitFor(() => expect(t.sent.map(s => s.text)).toEqual(["Pi 会话已断开，有 1 条消息没有处理，请重新发送。"]));
  });

  it("says so too when the next session is gone before it took them", async () => {
    let alive = true;
    const t = await connected({ pid: PI, alive: () => alive });
    t.gateway.close("a", true, [message(2, "held")]);
    expect(await t.open("b")).toMatchObject({ ok: true, threadId: 77 });
    alive = false;
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    await vi.waitFor(() => expect(t.sent.map(s => s.text)).toEqual(["Pi 会话已断开，有 1 条消息没有处理，请重新发送。"]));
  });

  it("keeps the directory for that Pi: another one is refused, unless the first has exited", async () => {
    let alive = true;
    const t = await connected({ pid: PI, alive: pid => pid !== PI || alive });
    t.gateway.close("a", true);
    await t.gateway.handleUpdate(message(2, "not for the other Pi"));
    expect(await t.open("x", { pid: 200 })).toMatchObject({ ok: false, reason: expect.stringContaining("已有另一个 Pi 会话") });
    alive = false;
    expect(await t.open("x", { pid: 200 })).toMatchObject({ ok: true, threadId: 77 });
    expect(await t.texts("x")).toEqual([]);
    await vi.waitFor(() => expect(t.sent.map(s => s.text)).toEqual(["Pi 会话已断开，有 1 条消息没有处理，请重新发送。"]));
  });

  it("gives up the old topic as soon as that Pi goes on in another directory (/cd)", async () => {
    const t = await connected();
    t.gateway.close("a", true);
    await t.gateway.handleUpdate(message(2, "still here?"));
    expect(await t.open("b", { cwd: "/work/beta" })).toMatchObject({ ok: true, threadId: 78 });
    expect(await t.texts("b")).toEqual([]);
    await vi.waitFor(() => expect(t.sent).toEqual([{ chatId: CHAT, threadId: 77, text: "Pi 会话已断开，有 1 条消息没有处理，请重新发送。" }]));
    await t.gateway.handleUpdate(message(3, "and now?"));
    expect(t.sent.at(-1)).toMatchObject({ threadId: 77, text: expect.stringContaining("现在没有在线的 Pi 会话") });
  });

  it("names no topic when the old one was deleted and a new one cannot be made", async () => {
    const t = await connected();
    t.gateway.close("a", true);
    t.api.mockRejectedValueOnce(new Error("Bad Request: TOPIC_ID_INVALID"))
      .mockRejectedValueOnce(new Error("Bad Request: not enough rights"));
    const reply = await t.open("b");
    expect(reply).toMatchObject({ ok: true, notices: [expect.stringContaining("not enough rights")] });
    expect(reply).not.toHaveProperty("threadId");
  });
});

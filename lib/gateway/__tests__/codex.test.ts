import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramUpdate } from "../../core/types.ts";
import { BotGateway } from "../bot-gateway.ts";
import { CODEX_COMMANDS, CodexBridge, connectCodex, turnAnswer, type CodexRpc } from "../codex.ts";

const CHAT = -1001234567890;
const USER = 4242;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

type Thread = { id: string; cwd: string; parentThreadId?: string | null; ephemeral?: boolean; onDisk?: boolean };

type FakeTurn = { id: string; status: string; completedAt?: number | null; items: unknown[] };

/** A fake app-server: answers requests, lets the test push notifications. `turns`: each thread's history, oldest first. */
function fakeCodex(threads: Thread[], turns: Record<string, FakeTurn[]> = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let notify: (method: string, params: Record<string, unknown>) => void = () => undefined;
  let turnSeq = 0;
  const rpc: CodexRpc = {
    call: async <T>(method: string, params: unknown) => {
      const p = params as Record<string, unknown>;
      calls.push({ method, params: p });
      const thread = threads.find(t => t.id === p.threadId);
      if (method === "thread/loaded/list") return { data: threads.map(t => t.id) } as T;
      if (method === "thread/read") return { thread: { ...thread, turns: turns[thread!.id] ?? [] } } as T;
      if (method === "thread/resume") {
        if (!thread?.onDisk) throw new Error(`no rollout found for thread id ${thread?.id}`);
        const limit = (p.initialTurnsPage as { limit: number } | undefined)?.limit;
        return { initialTurnsPage: limit ? { data: (turns[thread.id] ?? []).slice(-limit).reverse() } : null } as T;
      }
      if (method === "turn/start") return { turn: { id: `turn${++turnSeq}` } } as T;
      if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: null }, secondary: null } } as T;
      return {} as T;
    },
    onNotification: handler => { notify = handler; },
    closed: new Promise(() => undefined),
    close: () => undefined,
  };
  return { rpc, calls, turns, emit: (method: string, params: Record<string, unknown>) => notify(method, params),
    methods: () => calls.map(c => c.method) };
}

function setup(threads: Thread[], enabled = new Set(["/work/a"]), { dataDir = "", turns = {} as Record<string, FakeTurn[]> } = {}) {
  if (!dataDir) {
    dataDir = mkdtempSync(join(tmpdir(), "codex-gateway-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  }
  let nextThread = 900;
  const sent: Array<{ text: string; threadId?: number }> = [];
  let isHeld = false;
  const typing = vi.fn(async () => undefined);
  const gateway = new BotGateway({
    dataDir, mode: "thin", agentLabel: "Codex", commands: CODEX_COMMANDS,
    isEnabled: cwd => enabled.has(cwd),
    getConfig: () => ({ botToken: "123456:abc", forumChatId: CHAT, allowedUserId: USER }),
    api: (async (method: string) => {
      if (method === "createForumTopic") return { message_thread_id: nextThread++ };
      if (method === "reopenForumTopic") throw new Error("Bad Request: TOPIC_NOT_MODIFIED");
      return true;
    }) as never,
    transport: {
      sendText: (async (_chat: number, text: string, threadId?: number) => {
        if (isHeld) await new Promise(() => undefined);
        sent.push({ text, threadId });
        return [{ message_id: 1 }];
      }) as never,
      sendChatAction: typing, sendButtons: vi.fn() as never, editText: vi.fn(), answerCallbackQuery: vi.fn(),
    },
  });
  const codex = fakeCodex(threads, turns);
  const postedPath = join(dataDir, "posted.json");
  const bridge = new CodexBridge({ gateway, connect: async () => codex.rpc, log: () => undefined, pollMs: 20, retryMs: 10, postedPath });
  (bridge as unknown as { rpc: CodexRpc }).rpc = codex.rpc;
  cleanups.push(() => { for (const t of threads) gateway.close(`codex:${t.id}`); });
  const say = (text: string, threadId = 900) => gateway.handleUpdate({ update_id: 1, message: { message_id: 5,
    chat: { id: CHAT, type: "supergroup" }, from: { id: USER }, message_thread_id: threadId, text } } as TelegramUpdate);
  /** From here on Telegram holds every message back (the rate limit). */
  const holdSends = () => { isHeld = true; };
  return { gateway, bridge, codex, sent, typing, say, enabled, holdSends, dataDir, postedPath, texts: () => sent.map(s => s.text) };
}

async function until(check: () => boolean, ms = 1_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 5));
  }
}

/** A turn as Codex keeps it, which has just ended. */
function ended(id: string, text: string, status = "completed"): FakeTurn {
  return { id, status, completedAt: Math.floor(Date.now() / 1000), items: [{ type: "agentMessage", text, phase: "final_answer" }] };
}

describe("CodexBridge", () => {
  it("opens a topic only for enabled directories and skips helper threads", async () => {
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }, { id: "t2", cwd: "/work/a", parentThreadId: "t1" },
      { id: "t3", cwd: "/work/b", onDisk: true }]);
    await t.bridge.scan();
    expect(t.gateway.listSessions()).toEqual([{ cwd: "/work/a", threadId: 900 }]);
    expect(t.texts()).toEqual(["Codex 会话已接入。本话题对应目录 /work/a"]);
    expect(t.codex.calls.filter(c => c.method === "thread/resume").map(c => c.params.threadId)).toEqual(["t1"]);
    await t.bridge.scan();
    // The helper is read once, then remembered.
    expect(t.codex.calls.filter(c => c.method === "thread/read" && c.params.threadId === "t2")).toHaveLength(1);
  });

  it("sends a topic message as a turn and posts the final answer, steering while busy", async () => {
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }]);
    await t.bridge.scan();
    await t.say("修一下测试");
    await until(() => t.codex.methods().includes("turn/start"));
    expect(t.codex.calls.find(c => c.method === "turn/start")!.params).toEqual({ threadId: "t1",
      input: [{ type: "text", text: "修一下测试", text_elements: [] }] });
    await t.bridge.onNotification("turn/started", { threadId: "t1", turn: { id: "turn1" } });
    await t.say("顺便看看日志");
    await until(() => t.codex.methods().includes("turn/steer"));
    expect(t.codex.calls.find(c => c.method === "turn/steer")!.params.expectedTurnId).toBe("turn1");
    await t.bridge.onNotification("item/completed", { threadId: "t1", item: { type: "agentMessage", text: "先看看", phase: "commentary" } });
    await t.bridge.onNotification("item/completed", { threadId: "t1", item: { type: "agentMessage", text: "**已修复**", phase: "final_answer" } });
    await t.bridge.onNotification("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed", items: [] } });
    expect(t.texts().at(-1)).toBe("<b>已修复</b>");
  });

  it("takes messages, and the next threads, while Telegram holds the announcement back", async () => {
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }, { id: "t2", cwd: "/work/b", onDisk: true }], new Set(["/work/a", "/work/b"]));
    t.holdSends();
    await t.bridge.scan();
    await t.say("first");
    await t.say("second", 901);
    await until(() => t.codex.methods().filter(m => m === "turn/start").length === 2);
  });

  it("maps /stop, /compact and /usage, and refuses commands Codex lacks", async () => {
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }]);
    await t.bridge.scan();
    await t.say("/stop");
    await until(() => t.texts().includes("当前没有进行中的回合。"));
    await t.bridge.onNotification("turn/started", { threadId: "t1", turn: { id: "turn7" } });
    await t.say("/stop");
    await until(() => t.codex.methods().includes("turn/interrupt"));
    expect(t.codex.calls.find(c => c.method === "turn/interrupt")!.params).toEqual({ threadId: "t1", turnId: "turn7" });
    await t.bridge.onNotification("turn/completed", { threadId: "t1", turn: { id: "turn7", status: "interrupted", items: [] } });
    expect(t.texts().at(-1)).toBe("（已中断）");
    await t.say("/compact");
    await until(() => t.texts().includes("已开始压缩上下文。"));
    expect(t.codex.methods()).toContain("thread/compact/start");
    await t.say("/usage");
    await until(() => t.texts().some(s => s.startsWith("Codex 用量")));
    expect(t.texts().find(s => s.startsWith("Codex 用量"))).toContain("5 小时：已用 12%");
    await t.say("/clear");
    expect(t.texts().at(-1)).toBe("暂不支持这个命令。可用：/stop /compact /usage");
    await t.say("/model");
    expect(t.texts().at(-1)).toBe("暂不支持这个命令。可用：/stop /compact /usage");
  });

  it("a brand-new thread (not on disk) still runs; the answer is read when it goes idle", async () => {
    const thread: Thread = { id: "t1", cwd: "/work/a", onDisk: false };
    const t = setup([thread]);
    await t.bridge.scan();
    await t.say("只回复 OK");
    await until(() => t.codex.methods().includes("turn/start"));
    t.codex.turns.t1 = [ended("turn1", "OK")];
    thread.onDisk = true;
    await t.bridge.onNotification("thread/status/changed", { threadId: "t1", status: { type: "idle" } });
    expect(t.texts().at(-1)).toBe("OK");
    expect(t.codex.calls.filter(c => c.method === "thread/resume")).toHaveLength(2);
    expect(t.texts().filter(text => text === "OK")).toHaveLength(1);
  });

  it("closes the session when the thread unloads, and follows a2t disable / enable", async () => {
    const threads: Thread[] = [{ id: "t1", cwd: "/work/a", onDisk: true }];
    const t = setup(threads);
    await t.bridge.scan();
    t.enabled.delete("/work/a");
    t.gateway.reap();
    expect(t.gateway.sessionCount).toBe(0);
    await t.bridge.scan();
    expect(t.gateway.sessionCount).toBe(0);
    t.enabled.add("/work/a");
    await t.bridge.scan();
    expect(t.gateway.sessionCount).toBe(1);
    threads.splice(0);
    await t.bridge.scan();
    expect(t.gateway.sessionCount).toBe(0);
    await t.say("还在吗");
    expect(t.texts().at(-1)).toContain("现在没有在线的 Codex 会话");
  });

  it("says how many messages were left when the thread closed", async () => {
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }]);
    await t.bridge.scan();
    const call = t.codex.rpc.call;
    t.codex.rpc.call = (method, params) => method === "turn/start" ? new Promise(() => undefined) : call(method, params);
    await t.say("修一下测试"); // Codex never answers this one
    await t.say("顺便看看日志"); // still waiting behind it
    await t.bridge.onNotification("thread/closed", { threadId: "t1" });
    await until(() => t.texts().includes("Codex 会话已断开，有 2 条消息没有处理，请重新发送。"));
  });

  it("picks the final answer, else the last message", () => {
    expect(turnAnswer([{ type: "agentMessage", text: "a", phase: "final_answer" }, { type: "agentMessage", text: "b", phase: "commentary" }])).toBe("a");
    expect(turnAnswer([{ type: "agentMessage", text: "a", phase: null }, { type: "reasoning" }, { type: "agentMessage", text: "b", phase: null }])).toBe("b");
    expect(turnAnswer([])).toBe("");
  });
});

describe("CodexBridge and turns that end while the gateway is away", () => {
  const WELCOME = "Codex 会话已接入。本话题对应目录 /work/a";
  let clock = 0;
  beforeEach(() => { clock = 1_800_000_000_500; vi.spyOn(Date, "now").mockImplementation(() => clock); });
  afterEach(() => { vi.restoreAllMocks(); });

  /** A gateway that has shown thread t1, which had a turn before that, and the gateways that follow it. */
  async function shown() {
    const threads: Thread[] = [{ id: "t1", cwd: "/work/a", onDisk: true }];
    const history = [ended("t0", "from before a2t enable")];
    /** The thread's next turn ends, by default 10 s after the one before. */
    const turn = (id: string, text: string, status?: string, seconds = 10) => {
      clock += seconds * 1_000;
      history.push(ended(id, text, status));
      return history.at(-1)!;
    };
    clock += 10_000;
    const first = setup(threads, undefined, { turns: { t1: history } });
    await first.bridge.scan();
    const restart = async () => {
      const t = setup(threads, undefined, { turns: { t1: history }, dataDir: first.dataDir });
      await t.bridge.scan();
      await vi.waitFor(() => expect(t.texts()).toContain(WELCOME));
      await settled();
      return t;
    };
    return { first, history, turn, restart };
  }
  const settled = () => new Promise(done => setTimeout(done, 20));
  const complete = (t: ReturnType<typeof setup>, turn: FakeTurn) => t.bridge.onNotification("turn/completed", { threadId: "t1", turn });

  it("posts them in order once it is back, and each only once", async () => {
    const { first, turn, restart } = await shown();
    await complete(first, turn("t1", "while it ran"));
    expect(first.texts()).toEqual([WELCOME, "while it ran"]);
    turn("t2", "missed 1");
    turn("t3", "", "interrupted", 0); // within the same second
    turn("t4", "missed 2", "completed", 0);
    const back = await restart();
    expect(back.texts()).toEqual([WELCOME, "missed 1", "（已中断）", "missed 2"]);
    expect(back.typing).not.toHaveBeenCalled(); // they are over
    expect((await restart()).texts()).toEqual([WELCOME]);
  });

  it("posts the newest 10 at most, and says how late an answer is", async () => {
    const { turn, restart } = await shown();
    for (let i = 0; i < 12; i++) turn(`t${i}`, `missed ${i}`);
    clock += 30_000;
    const texts = (await restart()).texts();
    expect(texts).toHaveLength(11);
    expect(texts[1]).toBe("（网关中断，补发 2 分钟前的回复）\nmissed 2");
    expect(texts.at(-1)).toBe("missed 11");
  });

  it("posts a turn once that ends just as the gateway comes back: it is in the history, and announced", async () => {
    const { turn, restart } = await shown();
    const last = turn("t1", "missed");
    const t = await restart();
    await complete(t, last);
    expect(t.texts()).toEqual([WELCOME, "missed"]);
  });

  it("leaves a running turn to its end", async () => {
    const { history, restart } = await shown();
    history.push({ ...ended("t1", "so far"), status: "inProgress", completedAt: null });
    const t = await restart();
    expect(t.texts()).toEqual([WELCOME]);
    await complete(t, ended("t1", "all of it"));
    expect(t.texts()).toEqual([WELCOME, "all of it"]);
  });

  it("takes up the running turn: typing, /stop, and messages that join it", async () => {
    const { history, restart } = await shown();
    history.push({ ...ended("t1", "so far"), status: "inProgress", completedAt: null });
    const t = await restart();
    expect(t.typing).toHaveBeenCalled();
    await t.say("this too");
    await t.say("/stop");
    await vi.waitFor(() => expect(t.codex.calls.slice(-2)).toMatchObject([
      { method: "turn/steer", params: { threadId: "t1", expectedTurnId: "t1" } },
      { method: "turn/interrupt", params: { threadId: "t1", turnId: "t1" } }]));
  });

  it("does not take a turn for running that ends just as the gateway comes back", async () => {
    const { first, history } = await shown();
    history.push({ ...ended("t1", "so far"), status: "inProgress", completedAt: null });
    const t = setup([{ id: "t1", cwd: "/work/a", onDisk: true }], undefined, { turns: { t1: history }, dataDir: first.dataDir });
    const call = t.codex.rpc.call;
    t.codex.rpc.call = async <T>(method: string, params: unknown) => {
      const reply = await call<T>(method, params);
      if (method === "thread/resume") void complete(t, ended("t1", "all of it")); // read together with the reply
      return reply;
    };
    await t.bridge.scan();
    await settled();
    expect(t.texts()).toEqual([WELCOME, "all of it"]);
    await t.say("/stop");
    await vi.waitFor(() => expect(t.texts().at(-1)).toBe("当前没有进行中的回合。"));
  });

  it("posts no older answer again when the last one was taken back in the terminal", async () => {
    const { first, history, turn, restart } = await shown();
    await complete(first, turn("t1", "one"));
    await complete(first, turn("t2", "two"));
    history.pop();
    expect((await restart()).texts()).toEqual([WELCOME]);
    turn("t3", "instead of two");
    expect((await restart()).texts()).toEqual([WELCOME, "instead of two"]);
  });

  it("brings an answer again when the gateway stopped before Telegram had it", async () => {
    const { first, turn, restart } = await shown();
    first.holdSends(); // the rate limit
    void complete(first, turn("t1", "held back"));
    await settled();
    expect((await restart()).texts()).toEqual([WELCOME, "held back"]);
  });

  it("goes on after an answer that Telegram refuses", async () => {
    const { first, turn, restart } = await shown();
    vi.spyOn(first.gateway, "turnCompleted").mockRejectedValueOnce(new Error("Bad Request: can't parse entities"));
    await expect(complete(first, turn("t1", "refused"))).rejects.toThrow("can't parse");
    expect((await restart()).texts()).toEqual([WELCOME]);
  });

  it("keeps to itself what ended while the directory was not enabled", async () => {
    const { first, turn, restart } = await shown();
    first.enabled.delete("/work/a"); // a2t disable
    first.gateway.reap();
    await vi.waitFor(async () => { await first.bridge.scan(); expect(readFileSync(first.postedPath, "utf8")).toBe("{}\n"); });
    turn("t1", "private");
    clock += 10_000;
    first.enabled.add("/work/a");
    await first.bridge.scan();
    expect((await restart()).texts()).toEqual([WELCOME]);
    turn("t2", "for Telegram again");
    expect((await restart()).texts()).toEqual([WELCOME, "for Telegram again"]);
  });

  it("posts the first turn of a new thread that was over before its events arrived", async () => {
    const thread: Thread = { id: "t1", cwd: "/work/a", onDisk: false };
    const turns: Record<string, FakeTurn[]> = {};
    const t = setup([thread], undefined, { turns });
    await t.bridge.scan();
    Object.assign(thread, { onDisk: true }); // typed in the terminal, and done within the second
    turns.t1 = [ended("t1", "quick")];
    await t.bridge.scan();
    await vi.waitFor(() => expect(t.texts()).toEqual([WELCOME, "quick"]));
  });

  it("catches up too when only the app-server was away", async () => {
    const { first, turn } = await shown();
    const ends: Array<() => void> = [];
    Object.defineProperty(first.codex.rpc, "closed", { get: () => new Promise<void>(done => { ends.push(done); }) });
    const end = () => { for (const done of ends.splice(0)) done(); };
    let isStopping = false;
    const running = first.bridge.run(() => isStopping);
    await vi.waitFor(() => expect(ends.length).toBeGreaterThan(0));
    turn("t1", "missed");
    end();
    await vi.waitFor(() => expect(first.texts()).toEqual([WELCOME, WELCOME, "missed"]));
    isStopping = true;
    end();
    await running;
  });

  it("gives the topic back to the session that had it, whichever one the app-server names first", async () => {
    const threads: Thread[] = [{ id: "t1", cwd: "/work/a", onDisk: true }, { id: "t2", cwd: "/work/a", onDisk: true }];
    const first = setup(threads);
    await first.bridge.scan();
    threads.reverse();
    const back = setup(threads, undefined, { dataDir: first.dataDir });
    await back.bridge.scan();
    await back.say("go on");
    await vi.waitFor(() => expect(back.codex.calls.at(-1)).toMatchObject({ method: "turn/start", params: { threadId: "t1" } }));
    // Once it is closed, the other one gets it.
    threads.pop();
    await back.bridge.scan();
    await back.say("and you");
    await vi.waitFor(() => expect(back.codex.calls.at(-1)).toMatchObject({ method: "turn/start", params: { threadId: "t2" } }));
  });

  it("keeps the place of every thread, up to the latest 100", async () => {
    const threads: Thread[] = [{ id: "t1", cwd: "/work/a", onDisk: true }, { id: "t2", cwd: "/work/b", onDisk: true }];
    const both = new Set(["/work/a", "/work/b"]);
    const turns: Record<string, FakeTurn[]> = { t1: [], t2: [] };
    const first = setup(threads, both, { turns });
    writeFileSync(first.postedPath, JSON.stringify(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`old${i}`, { at: i }]))));
    await first.bridge.scan();
    const kept = Object.keys(JSON.parse(readFileSync(first.postedPath, "utf8")));
    expect(kept).toHaveLength(100);
    expect(kept.slice(-3)).toEqual(["old119", "t1", "t2"]);
    clock += 10_000;
    turns.t1!.push(ended("a1", "missed in a"));
    turns.t2!.push(ended("b1", "missed in b"));
    const t = setup(threads, both, { turns, dataDir: first.dataDir });
    await t.bridge.scan();
    await vi.waitFor(() => expect(t.sent.filter(m => m.text.startsWith("missed")))
      .toEqual([{ text: "missed in a", threadId: 900 }, { text: "missed in b", threadId: 901 }]));
  });

  it("writes down ids and times, not what was said, and starts afresh when that file is broken", async () => {
    const { first, turn, restart } = await shown();
    const last = turn("t1", "secret");
    await complete(first, last);
    expect(JSON.parse(readFileSync(first.postedPath, "utf8"))).toEqual({ t1: { turnId: "t1", at: last.completedAt! * 1000 } });
    expect(statSync(first.postedPath).mode & 0o777).toBe(0o600);
    clock += 10_000;
    for (const broken of ["", "null", "[1]", '"x"', '{"t1":null}', '{"t1":{"at":"x"}}']) {
      writeFileSync(first.postedPath, broken);
      expect((await restart()).texts()).toEqual([WELCOME]);
    }
  });
});

describe("connectCodex", () => {
  it("speaks JSON-RPC over a WebSocket on a Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-ws-"));
    const sock = join(dir, "s.sock");
    const { WebSocketServer } = createRequire(import.meta.url)("ws") as { WebSocketServer: new (o: object) => {
      on(e: "connection", cb: (ws: { on(e: "message", cb: (d: Buffer) => void): void; send(d: string): void }) => void): void; close(): void } };
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const seen: string[] = [];
    wss.on("connection", ws => ws.on("message", raw => {
      const m = JSON.parse(raw.toString()) as { id?: number; method: string };
      seen.push(m.method);
      if (m.method === "initialize") ws.send(JSON.stringify({ id: m.id, result: { userAgent: "x" } }));
      if (m.method === "thread/loaded/list") {
        ws.send(JSON.stringify({ method: "thread/closed", params: { threadId: "z" } }));
        ws.send(JSON.stringify({ id: m.id, result: { data: ["t1"] } }));
      }
      if (m.method === "bad") ws.send(JSON.stringify({ id: m.id, error: { code: -1, message: "nope" } }));
    }));
    await new Promise<void>(r => server.listen(sock, r));
    cleanups.push(() => { wss.close(); server.close(); rmSync(dir, { recursive: true, force: true }); });
    const rpc = await connectCodex(sock);
    const notes: string[] = [];
    rpc.onNotification(method => notes.push(method));
    expect(await rpc.call("thread/loaded/list", {})).toEqual({ data: ["t1"] });
    await expect(rpc.call("bad", {})).rejects.toThrow("nope");
    expect(seen.slice(0, 2)).toEqual(["initialize", "initialized"]);
    expect(notes).toEqual(["thread/closed"]);
    rpc.close();
    await rpc.closed;
  });

  it("fails fast when nothing listens", async () => {
    await expect(connectCodex(join(tmpdir(), "no-such-codex.sock"), 2_000)).rejects.toThrow("无法连接");
  });
});

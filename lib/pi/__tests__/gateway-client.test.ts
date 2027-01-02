import { afterEach, describe, expect, it, vi } from "vitest";
import type { TelegramUpdate } from "../../core/types.ts";
import { GatewayClient, type GatewayState } from "../gateway-client.ts";

type Reply = Record<string, unknown> | undefined;

/** A scripted gateway: each request takes the next reply for its path; the loop ends when a script runs dry. */
function setup(script: Record<string, Reply[]>) {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const states: GatewayState[] = [];
  const notices: string[] = [];
  const updates: TelegramUpdate[] = [];
  let client!: GatewayClient;
  let finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  client = new GatewayClient({
    socketPath: "/x.sock", connId: "c1",
    onUpdate: async update => { updates.push(update); },
    onState: state => states.push(state),
    onNotice: text => notices.push(text),
    sleep: async () => undefined,
    post: async (path, body) => {
      requests.push({ path, body });
      const queue = script[path] ?? [];
      if (queue.length === 0) { void client.stop(); finished(); return path === "/close" ? {} : undefined; }
      return queue.shift();
    },
  });
  return { client, requests, states, notices, updates, done };
}

const update = (text: string) => ({ update_id: 1, message: { message_id: 1, chat: { id: -1, type: "supergroup" }, text } }) as TelegramUpdate;

describe("Pi's gateway client", () => {
  it("connects, hands over raw updates, and reports its button messages with the next poll", async () => {
    const t = setup({ "/open": [{ ok: true, threadId: 11, notices: [] }],
      "/poll": [{ events: [{ type: "update", update: update("hi") }] }, { events: [] }] });
    t.client.start({ cwd: "/w", pid: 1 });
    t.client.rememberButton(55);
    await t.done;
    expect(t.states).toContainEqual({ kind: "connected", threadId: 11 });
    expect(t.updates.map(u => u.message?.text)).toEqual(["hi"]);
    const polls = t.requests.filter(r => r.path === "/poll");
    expect(polls[0]!.body).toMatchObject({ connId: "c1", messageIds: [55] });
    expect(polls[1]!.body).toMatchObject({ messageIds: [] });
  });

  it("registers again when the gateway restarted and no longer knows it", async () => {
    const t = setup({ "/open": [{ ok: true, threadId: 11 }, { ok: true, threadId: 11 }], "/poll": [{ unknown: true }] });
    t.client.start({ cwd: "/w", pid: 1 });
    await t.done;
    expect(t.requests.filter(r => r.path === "/open")).toHaveLength(2);
  });

  it("says so when the gateway stops while Pi waits for messages", async () => {
    const t = setup({ "/open": [{ ok: true, threadId: 11 }, { ok: true, threadId: 11 }], "/poll": [undefined] });
    t.client.start({ cwd: "/w", pid: 1 });
    await t.done;
    expect(t.states.filter(s => s.kind !== "connecting").slice(0, 3)).toEqual([{ kind: "connected", threadId: 11 },
      { kind: "waiting", reason: "Telegram 网关未运行（a2t status）。", isDown: true }, { kind: "connected", threadId: 11 }]);
  });

  it("says the gateway is not running, once, and keeps trying", async () => {
    const t = setup({ "/open": [undefined, undefined, { ok: false, reason: "此目录已有另一个 Pi 会话接入 Telegram" }] });
    t.client.start({ cwd: "/w", pid: 1 });
    await t.done;
    const waiting = t.states.filter(s => s.kind === "waiting");
    expect(waiting).toEqual([{ kind: "waiting", reason: "Telegram 网关未运行（a2t status）。", isDown: true },
      { kind: "waiting", reason: "此目录已有另一个 Pi 会话接入 Telegram", isDown: false }]);
  });

  it("shows the pairing instructions while the Bot is not paired", async () => {
    const t = setup({ "/open": [{ ok: true, notices: ["Telegram pairing required … /pair 123456"] }] });
    t.client.start({ cwd: "/w", pid: 1 });
    await t.done;
    expect(t.notices).toEqual(["Telegram pairing required … /pair 123456"]);
  });

  it("says goodbye on stop", async () => {
    const t = setup({ "/open": [{ ok: true, threadId: 11 }], "/poll": [] });
    t.client.start({ cwd: "/w", pid: 1 });
    await t.done;
    await vi.waitFor(() => expect(t.requests.some(r => r.path === "/close")).toBe(true));
  });
});

describe("Pi's gateway client and answers Telegram cannot take now", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A connected client and its gateway, which the test stops and starts. */
  async function connected() {
    vi.useFakeTimers();
    const gateway = { isDown: false, isKnown: false, refusal: undefined as string | undefined, isHolding: false,
      taken: [] as Array<{ answer: string; ageMs: number }> };
    let endPoll: ((reply: undefined) => void) | undefined;
    const client = new GatewayClient({
      socketPath: "/x.sock", connId: "c1", onUpdate: async () => undefined, onState: () => undefined,
      post: async (path, body) => {
        if (gateway.isDown) return undefined;
        if (path === "/open") {
          gateway.isKnown = gateway.refusal === undefined;
          return gateway.isKnown ? { ok: true, threadId: 11 } : { ok: false, reason: gateway.refusal };
        }
        if (!gateway.isKnown) return { unknown: true };
        if (path === "/poll") return new Promise(done => { endPoll = done; });
        gateway.taken.push(body as { answer: string; ageMs: number });
        return gateway.isHolding ? { held: true } : {};
      },
    });
    const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    client.start({ cwd: "/w", pid: 1 });
    await pass();
    return { client, gateway, pass, texts: () => gateway.taken.map(taken => taken.answer),
      stopGateway: async () => { gateway.isDown = true; gateway.isKnown = false; endPoll?.(undefined); await pass(); },
      startGateway: async () => { gateway.isDown = false; await pass(3_000); } };
  }

  it("hands them over in order, and knows while one of them waits", async () => {
    const t = await connected();
    expect(t.client.isHolding).toBe(false);
    t.gateway.isHolding = true;
    t.client.giveAnswer("one");
    expect(t.client.isHolding).toBe(true); // on its way
    await t.pass();
    expect(t.client.isHolding).toBe(true); // the gateway could not send it either
    t.gateway.isHolding = false;
    t.client.giveAnswer("two");
    t.client.giveAnswer("three");
    await t.pass();
    expect(t.texts()).toEqual(["one", "two", "three"]);
    expect(t.client.isHolding).toBe(false);
  });

  it("keeps the last 10 while the gateway is away as well, and says how old they are", async () => {
    const t = await connected();
    await t.stopGateway();
    for (let i = 0; i < 12; i++) t.client.giveAnswer(`n${i}`);
    await t.pass(60_000);
    expect(t.texts()).toEqual([]);
    expect(t.client.isHolding).toBe(true);
    await t.startGateway();
    expect(t.texts()).toEqual(Array.from({ length: 10 }, (_, i) => `n${i + 2}`));
    expect(t.gateway.taken[0]!.ageMs).toBeGreaterThanOrEqual(60_000);
    expect(t.client.isHolding).toBe(false);
  });

  it("brings them again when the gateway restarted and does not know this session yet", async () => {
    const t = await connected();
    t.gateway.isKnown = false;
    t.client.giveAnswer("one");
    await t.pass();
    expect(t.texts()).toEqual([]);
    await t.stopGateway();
    await t.startGateway();
    expect(t.texts()).toEqual(["one"]);
  });

  it("forgets them when the gateway refuses this session: what comes next is not for Telegram", async () => {
    const t = await connected();
    await t.stopGateway();
    t.client.giveAnswer("old");
    t.gateway.refusal = "此目录未开启 Telegram";
    await t.startGateway();
    expect(t.client.isHolding).toBe(false);
    t.gateway.refusal = undefined;
    await t.pass(10_000);
    expect(t.gateway.isKnown).toBe(true);
    expect(t.texts()).toEqual([]);
  });
});

describe("Pi's gateway client while Pi replaces the session", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A connected client. Polls wait until the test hands something over; commands are done when the test says so. */
  async function connected(options: { opening?: boolean; handover?: boolean } = {}) {
    vi.useFakeTimers();
    const handled: string[] = [];
    const goodbyes: Array<{ replaced?: unknown; unhandled?: string[] }> = [];
    const unfinished: Array<() => void> = [];
    let answerPoll: ((reply: Record<string, unknown>) => void) | undefined;
    let lastPoll: TelegramUpdate[] = [];
    let id = 1;
    const say = (text: string) => ({ ...update(text), update_id: ++id });
    const tap = (data: string) => ({ update_id: ++id, callback_query: { id: "cb", data } }) as TelegramUpdate;
    const name = (u: TelegramUpdate) => u.message?.text ?? u.callback_query!.data!;
    const events = (updates: TelegramUpdate[]) => ({ events: updates.map(u => ({ type: "update", update: u })) });
    const client = new GatewayClient({
      socketPath: "/x.sock", connId: "c1", onState: () => undefined,
      onUpdate: u => { handled.push(name(u)); return name(u) === "/new" ? new Promise(done => { unfinished.push(done); }) : Promise.resolve(); },
      post: async (path, body) => {
        if (path === "/open") return options.opening ? new Promise(() => undefined) : { ok: true, threadId: 11, handover: options.handover ?? true };
        if (path === "/poll") return new Promise(done => { answerPoll = done; });
        goodbyes.push({ replaced: body.replaced, unhandled: (body.unhandled as TelegramUpdate[] | undefined)?.map(name) });
        answerPoll?.(events(lastPoll.splice(0))); // as the gateway does: a goodbye ends the waiting poll
        return {};
      },
    });
    client.start({ cwd: "/w", pid: 1 });
    await vi.advanceTimersByTimeAsync(0);
    return { client, handled, goodbyes, say, tap,
      deliver: async (...updates: TelegramUpdate[]) => { answerPoll!(events(updates)); await vi.advanceTimersByTimeAsync(0); },
      finishNew: () => unfinished.shift()!(),
      bringWithLastPoll: (...updates: TelegramUpdate[]) => { lastPoll = updates; } };
  }

  it.each(["/new", "/new@my_bot", "/clone", "/reload", "/cd ../other"])(
    "keeps what follows %s and hands it back, in order, when the session goes", async command => {
    const t = await connected();
    await t.deliver(t.say(command), t.say("first"));
    await t.deliver(t.say("second"), t.tap("a button"));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(t.handled).toEqual([command, "a button"]);
    await t.client.stop(true);
    expect(t.goodbyes).toEqual([{ replaced: true, unhandled: ["first", "second"] }]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.handled).toEqual([command, "a button"]);
  });

  it("handles it here after all when nothing was replaced", async () => {
    const t = await connected();
    await t.deliver(t.say("/new"), t.say("first"), t.say("/new"), t.say("second"));
    await vi.advanceTimersByTimeAsync(5_000);
    t.finishNew(); // cancelled
    await vi.advanceTimersByTimeAsync(0);
    expect(t.handled).toEqual(["/new", "first", "/new"]);
    await t.client.stop(true); // the second one worked
    expect(t.goodbyes).toEqual([{ replaced: true, unhandled: ["second"] }]);
  });

  it("waits 10 s at most: the command may have opened a dialog that wants text", async () => {
    const t = await connected();
    await t.deliver(t.say("/new"), t.say("typed answer"));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(t.handled).toEqual(["/new"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.handled).toEqual(["/new", "typed answer"]);
    await t.deliver(t.say("next"));
    expect(t.handled).toEqual(["/new", "typed answer", "next"]);
  });

  it("lets /stop through, but not past a message it should stop", async () => {
    const t = await connected();
    await t.deliver(t.say("/new"), t.say("/stop"), t.say("a task"), t.say("/stop@my_bot"));
    expect(t.handled).toEqual(["/new", "/stop"]);
    await t.client.stop(true);
    expect(t.goodbyes).toEqual([{ replaced: true, unhandled: ["a task", "/stop@my_bot"] }]);
  });

  it("does not hold anything for other messages and commands", async () => {
    const t = await connected();
    await t.deliver(t.say("new idea"), t.say("/cwd"), t.say("/newer"), t.say("hi"));
    await t.deliver(t.say("/cd "), t.say("../typed when asked for it"));
    expect(t.handled).toEqual(["new idea", "/cwd", "/newer", "hi", "/cd ", "../typed when asked for it"]);
  });

  it("holds nothing for an older gateway, which would not take it back", async () => {
    const t = await connected({ handover: false });
    await t.deliver(t.say("/new"), t.say("right behind it"));
    expect(t.handled).toEqual(["/new", "right behind it"]);
  });

  it("hands back what its last poll still brought", async () => {
    const t = await connected();
    await t.deliver(t.say("/new"), t.say("waiting"));
    t.bringWithLastPoll(t.say("late"));
    await t.client.stop(true);
    expect(t.goodbyes).toEqual([{ replaced: true, unhandled: ["waiting"] }, { replaced: true, unhandled: ["late"] }]);
    expect(t.handled).toEqual(["/new"]);
  });

  it("hands them back as well when Pi quits instead, without waiting for more", async () => {
    const t = await connected();
    await t.deliver(t.say("/new"), t.say("waiting"));
    t.bringWithLastPoll(t.say("late"));
    await t.client.stop();
    expect(t.goodbyes).toEqual([{ replaced: false, unhandled: ["waiting"] }]);
  });

  it("says goodbye while it is still registering, or the next session would be refused", async () => {
    const t = await connected({ opening: true });
    await t.client.stop(true);
    expect(t.goodbyes).toEqual([{ replaced: true, unhandled: [] }]);
  });
});

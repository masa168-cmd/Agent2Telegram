import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Resolved at run time: the plugin has its own type check (its `claude-code` types are not in the repository).
const PLUGIN = new URL("../mod/hooks/register.ts", import.meta.url).href;

type Hook = ($: unknown, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
type Answer = { answer: string; isAborted: boolean; ageMs: number };

/** One Claude Code session in /work/alpha with the plugin loaded, and the gateway it talks to. */
async function session() {
  const hooks = new Map<string, Hook>();
  /** Where the loaded plugin runs: unloaded when Claude Code loads it again. */
  let home = { isUnloaded: false };
  const load = async () => {
    home.isUnloaded = true;
    home = { isUnloaded: false };
    vi.resetModules();
    const { register } = await import(/* @vite-ignore */ PLUGIN);
    register((name: string, ...rest: unknown[]) => { hooks.set(name, rest.at(-1) as Hook); return { catch: () => undefined }; });
  };
  await load();

  const gateway = { isDown: false, isKnown: false, refusal: undefined as string | undefined, openMs: 0, hasTopic: false, replyMs: 0, taken: [] as Answer[], opened: [] as string[], counts: [] as unknown[], events: [] as object[],
    /** The questions it was asked to show (not while `isHeld`) and to take back, and how one of them is answered. */ cards: [] as Record<string, unknown>[], takenBack: [] as unknown[], isHeld: false, tap: undefined as ((label: string) => void) | undefined };
  /** What Claude Code keeps for the plugin (`$.state`), and the prompts it got: the first one runs, the others wait until it is idle. */
  const state = new Map<string, unknown>();
  const claude = { got: [] as string[], started: 0, starts: [] as (() => void)[], aborted: [] as string[] };
  let endPoll: (() => void) | undefined;
  let breakPoll: (() => void) | undefined;
  let breakWait: (() => void) | undefined;
  const answer = async (path: string, body: Answer & { cwd: string; taken?: number }): Promise<unknown> => {
    if (path === "/open") {
      gateway.opened.push(body.cwd);
      gateway.counts.push(body.taken);
      gateway.isKnown = gateway.refusal === undefined;
      gateway.hasTopic = false;
      if (gateway.openMs > 0) await new Promise(done => setTimeout(done, gateway.openMs));
      gateway.hasTopic = true;
      return gateway.isKnown ? { ok: true, threadId: 77, notices: [] } : { ok: false, reason: gateway.refusal, quiet: true };
    }
    if (path === "/prompt") {
      if (!gateway.isKnown || gateway.isHeld) return { shown: false, held: gateway.isHeld };
      gateway.cards.push(body);
      return { shown: true, messageId: 321 };
    }
    if (path === "/resolve") gateway.takenBack.push((body as unknown as { id: string }).id);
    if (path === "/wait") return new Promise((done, fail) => { gateway.tap = label => done({ answer: label }); breakWait = () => fail(new Error("socket hang up")); });
    if (!gateway.isKnown) return { unknown: true };
    if (path === "/poll") {
      if (gateway.events.length === 0) await new Promise<void>((done, fail) => { endPoll = done; breakPoll = () => fail(new Error("socket hang up")); });
      return { events: gateway.events.splice(0) };
    }
    if (path === "/turn-complete" && gateway.hasTopic) {
      gateway.taken.push(body);
      if (gateway.replyMs > 0) await new Promise(done => setTimeout(done, gateway.replyMs));
      if (gateway.isDown) { gateway.taken.pop(); throw new Error("socket hang up"); } // it stopped with the answer
    }
    return {};
  };
  /** The engine as one hook gets it: once that hook is interrupted, its calls fail. */
  const engine = () => {
    const hook = { isInterrupted: false };
    const mine = home;
    /** A call of an unloaded plugin never comes back with a result; Claude Code may have acted on it all the same. */
    const reach = async <T>(result: T | Promise<T>): Promise<T> => { const value = await result; if (mine.isUnloaded) throw new Error("its environment was unloaded"); return value; };
    const fetch = async (url: string, init: { body: string }) => {
      if (gateway.isDown || mine.isUnloaded) throw new Error("connect ENOENT gateway.sock");
      const { connId: _connId, ...body } = JSON.parse(init.body);
      const reply = await reach(answer(new URL(url).pathname, body));
      if (hook.isInterrupted) throw new Error("aborted");
      return { ok: true, status: 200, text: JSON.stringify(reply) };
    };
    return { hook, $: {
      http: { fetch },
      clock: { after: (ms: number, done: () => void) => { setTimeout(() => { if (!mine.isUnloaded) done(); }, ms); } },
      state: {
        get: async (ref: { key: string }) => {
          for (let i = 0; i < 100; i++) await undefined; // slower than all the rest here
          return reach({ value: structuredClone(state.get(ref.key)) });
        },
        set: async (ref: { key: string }, value: unknown) => { if (!mine.isUnloaded) state.set(ref.key, structuredClone(value)); return reach({ isSet: true }); },
      },
      prompt: { submit: async ({ text }: { text: string }) => {
        if (mine.isUnloaded) throw new Error("its environment was unloaded");
        claude.got.push(text);
        if (claude.got.length > 1) await new Promise<void>(done => { claude.starts.push(done); });
        return reach({ text });
      } },
      turn: { abort: async ({ turnId }: { turnId: string }) => { claude.aborted.push(turnId); } },
      process: { run: async () => ({ stdout: "100\n" }) },
      env: { get: async (name: string) => (name === "HOME" ? "/home/me" : undefined) },
      session: { id: async () => "s1", root: async () => "/work/alpha" },
      plugin: { root: "/plugin" },
      ui: { log: () => undefined },
    } };
  };
  const fire = (name: string, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown> = async () => ({})) => {
    const { hook, $ } = engine();
    return { hook, done: hooks.get(name)!($, e, next) };
  };
  const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return {
    gateway, pass, claude,
    /** Messages from the topic. */
    say: async (...texts: string[]) => { gateway.events.push(...texts.map(text => ({ type: "prompt", text }))); endPoll?.(); await pass(); },
    /** /stop from the topic. */
    stop: async () => { gateway.events.push({ type: "abort" }); endPoll?.(); await pass(); },
    /** A turn starts. */
    begin: async (turnId: string) => { await fire("turn.start", { turnId }).done; await pass(); },
    /** The running turn ends: the next prompt's turn starts. */
    next: async () => { claude.starts.shift()?.(); await pass(); },
    /** Claude Code loads the plugin again, as it does in a running session when an upgrade replaces its files. */
    reload: async (cwd = "/work/alpha", beforeItIsReady = async (): Promise<unknown> => undefined) => {
      await load();
      const { done } = fire("session.start", { cwd, isInteractive: true });
      await beforeItIsReady();
      await done;
      await pass();
    },
    /** A second one is a /resume. */
    start: async (isInteractive = true) => { await fire("session.start", { cwd: "/work/alpha", isInteractive }).done; await pass(); },
    /** A turn ends with this answer. Returns its hook, which has answered Claude Code without waiting for Telegram. */
    finish: async (text: string, turnId = "t", agentId?: string) => {
      const { hook, done } = fire("turn.complete", { turnId, agentId, answer: text, reason: "answer", isAborted: false });
      await done;
      await pass();
      return hook;
    },
    /** Claude Code asks whether it may run a command, until `answerInTerminal`. */
    mayRun: (command: string, agent_id?: string) => {
      const dialog = new AbortController();
      const next = Object.assign(async () => "terminal", { signal: dialog.signal });
      const decided = fire("classic.PermissionRequest", { agent_id, tool_name: "Bash", tool_input: { command } }, next).done;
      return { decided, answerInTerminal: () => dialog.abort() };
    },
    stopGateway: async () => { gateway.isDown = true; gateway.isKnown = false; breakPoll?.(); breakWait?.(); await pass(); },
    startGateway: async () => { gateway.isDown = false; await pass(5_000); },
    texts: () => gateway.taken.map(taken => taken.answer),
  };
}

describe("Claude Code plugin: its source", () => {
  // Claude Code reads the source before it runs it, and does not load a module that, say, keeps `$` in a variable.
  const check = spawnSync("claude", ["plugin", "validate", fileURLToPath(new URL("../mod", import.meta.url))], {
    encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: process.env.AGENT2TELEGRAM_DIR, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });

  it.skipIf((check.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")("is accepted by the installed Claude Code", () => {
    expect(check.stdout + check.stderr).toContain("register.ts");
    expect(check.status).toBe(0);
  });
});

describe("Claude Code plugin: registration", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("registers the directory the session was started in, also when it is reloaded after a shell `cd`", async () => {
    const t = await session();
    await t.start();
    await t.reload("/work/alpha/skills");
    expect(t.gateway.opened).toEqual(["/work/alpha", "/work/alpha"]);
  });
});

describe("Claude Code plugin: answers and the gateway's restart", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("hands each answer over once while the gateway runs", async () => {
    const t = await session();
    await t.start();
    await t.finish("one");
    await t.finish("two");
    await t.pass(60_000);
    expect(t.gateway.taken).toEqual([{ answer: "one", isAborted: false, ageMs: 0 }, { answer: "two", isAborted: false, ageMs: 0 }]);
  });

  it("keeps the answers finished while the gateway is down, and hands them over in order once it is back", async () => {
    const t = await session();
    await t.start();
    await t.stopGateway();
    await t.finish("one");
    await t.pass(120_000);
    await t.finish("two");
    expect(t.texts()).toEqual([]);
    await t.startGateway();
    expect(t.texts()).toEqual(["one", "two"]);
    expect(t.gateway.taken[0]!.ageMs).toBeGreaterThanOrEqual(120_000);
    expect(t.gateway.taken[1]!.ageMs).toBeLessThanOrEqual(5_000);
    await t.finish("three");
    await t.pass(60_000);
    expect(t.texts()).toEqual(["one", "two", "three"]);
  });

  it("brings answers again, in order, when the new gateway did not know the session yet", async () => {
    const t = await session();
    await t.start();
    t.gateway.isKnown = false; // restarted, and the waiting poll has not noticed
    await t.finish("one");
    await t.finish("two");
    expect(t.texts()).toEqual([]);
    await t.stopGateway();
    await t.startGateway();
    expect(t.texts()).toEqual(["one", "two"]);
  });

  it("keeps an answer that is finished while the session registers: the gateway has no topic for it yet", async () => {
    const t = await session();
    await t.start();
    await t.stopGateway();
    t.gateway.openMs = 3_000;
    await t.startGateway();
    expect(t.gateway.opened).toHaveLength(2);
    await t.finish("one");
    await t.pass(3_000);
    expect(t.texts()).toEqual(["one"]);
  });

  it("brings an answer again when the gateway stops before it has taken it", async () => {
    const t = await session();
    await t.start();
    t.gateway.replyMs = 3_000;
    await t.finish("one");
    await t.stopGateway();
    await t.pass(10_000);
    expect(t.texts()).toEqual([]);
    t.gateway.replyMs = 0;
    await t.startGateway();
    expect(t.texts()).toEqual(["one"]);
  });

  it("does not hold Claude Code up, nor send twice or out of order, when Telegram is slow and the hook is interrupted", async () => {
    const t = await session();
    await t.start();
    t.gateway.replyMs = 15_000;
    (await t.finish("one")).isInterrupted = true;
    await t.finish("two");
    expect(t.texts()).toEqual(["one"]);
    await t.pass(60_000);
    expect(t.texts()).toEqual(["one", "two"]);
  });

  it("keeps the last 10 answers", async () => {
    const t = await session();
    await t.start();
    await t.stopGateway();
    for (let i = 0; i < 12; i++) await t.finish(`n${i}`);
    await t.startGateway();
    expect(t.texts()).toEqual(Array.from({ length: 10 }, (_, i) => `n${i + 2}`));
  });

  it("keeps nothing while the gateway refuses the session (directory not enabled), nor before it has accepted it", async () => {
    const t = await session();
    await t.stopGateway();
    await t.start();
    await t.finish("private 1");
    t.gateway.refusal = "not enabled";
    await t.startGateway();
    await t.finish("private 2");
    t.gateway.refusal = undefined; // a2t enable claude
    await t.pass(5_000);
    await t.finish("for Telegram");
    expect(t.texts()).toEqual(["for Telegram"]);

    await t.stopGateway();
    await t.finish("private 3");
    t.gateway.refusal = "not enabled"; // a2t disable claude, while the gateway is down
    await t.startGateway();
    await t.finish("private 4");
    t.gateway.refusal = undefined;
    await t.pass(5_000);
    await t.finish("for Telegram again");
    expect(t.texts()).toEqual(["for Telegram", "for Telegram again"]);
  });

  it("leaves a session without a terminal alone (claude -p)", async () => {
    const t = await session();
    await t.start(false);
    await t.finish("printed");
    await t.pass(60_000);
    expect(t.gateway.opened).toEqual([]);
    expect(t.texts()).toEqual([]);
  });
});

describe("Claude Code plugin: a question in the topic and the gateway's restart", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("goes on with the card it showed once the gateway is back, which then brings the answer", async () => {
    const t = await session();
    await t.start();
    const { decided } = t.mayRun("ls");
    await t.pass();
    for (let restarts = 1; restarts <= 2; restarts++) {
      await t.stopGateway();
      await t.startGateway();
      await t.pass(1_000);
      expect(t.gateway.cards).toHaveLength(1 + restarts);
      expect(t.gateway.cards.at(-1)).toEqual({ ...t.gateway.cards[0], messageId: 321 });
    }
    t.gateway.tap!("✅ 允许");
    expect(await decided).toEqual({ decision: { behavior: "allow" } });
  });

  it("shows one that came up while the gateway was away, also when Telegram cannot take it at once", async () => {
    const t = await session();
    await t.start();
    await t.stopGateway();
    const { decided } = t.mayRun("ls");
    t.gateway.isHeld = true;
    await t.startGateway();
    await t.pass(1_000);
    expect(t.gateway.cards).toEqual([]);
    t.gateway.isHeld = false;
    await t.pass(1_000);
    expect(t.gateway.cards).toEqual([expect.objectContaining({ title: "Claude 请求使用 Bash", body: "ls" })]);
    t.gateway.tap!("❌ 拒绝");
    expect(await decided).toMatchObject({ decision: { behavior: "deny" } });
  });

  it("leaves it alone when the terminal has answered meanwhile", async () => {
    const t = await session();
    await t.start();
    const { decided, answerInTerminal } = t.mayRun("ls");
    await t.pass();
    await t.stopGateway();
    answerInTerminal();
    expect(await decided).toBe("terminal");
    await t.startGateway();
    await t.pass(60_000);
    expect(t.gateway.cards).toHaveLength(1);
  });

  it("takes the buttons back when the turn is over: Claude Code may not say that the terminal has answered", async () => {
    const t = await session();
    await t.start();
    const ofMain = t.mayRun("ls");
    await t.pass();
    const ofAgent = t.mayRun("pwd", "a1");
    await t.pass();
    const ids = t.gateway.cards.map(card => card.id);
    await t.finish("done");
    expect(t.gateway.takenBack).toEqual(ids.slice(0, 1)); // the agent works on in the background
    expect(await ofMain.decided).toBe("terminal");
    await t.finish("agent done", "t2", "a1");
    expect(t.gateway.takenBack).toEqual(ids);
    expect(await ofAgent.decided).toBe("terminal");
    await t.stopGateway();
    await t.startGateway();
    await t.pass(60_000);
    expect(t.gateway.cards).toHaveLength(2);
  });

  it("gives it up when the directory is not enabled any more", async () => {
    const t = await session();
    await t.start();
    const { decided } = t.mayRun("ls");
    await t.pass();
    await t.stopGateway();
    t.gateway.refusal = "此目录未开启 Telegram";
    await t.startGateway();
    await t.pass(1_000);
    expect(await decided).toBe("terminal");
  });

  it("asks only the terminal while the gateway refuses the session", async () => {
    const t = await session();
    t.gateway.refusal = "此目录未开启 Telegram";
    await t.start();
    expect(await t.mayRun("ls").decided).toBe("terminal");
    expect(t.gateway.cards).toEqual([]);
  });
});

describe("Claude Code plugin: when Claude Code loads it again", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("gives Claude Code the messages that wait, each once and in order", async () => {
    const t = await session();
    await t.start();
    await t.say("one", "two", "three");
    await t.say("four");
    expect(t.claude.got).toEqual(["one", "two"]); // one runs, two is next; Claude Code would make one turn of all that wait
    t.gateway.events.push({ type: "prompt", text: "five" });
    await t.reload();
    await t.start();
    for (let i = 0; i < 4; i++) await t.next();
    expect(t.claude.got).toEqual(["one", "two", "three", "four", "five"]);
    await t.reload();
    await t.pass(60_000);
    expect(t.claude.got).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("tells the gateway how many of its events it has taken since it registered", async () => {
    const t = await session();
    await t.start();
    await t.say("one", "two");
    t.gateway.events.push({ type: "abort" });
    await t.say();
    await t.reload();
    await t.say("three");
    await t.reload();
    await t.reload();
    expect(t.gateway.counts).toEqual([undefined, 3, 1, 0]);
  });

  it("hands over the answers the gateway has not taken, and those finished before it is registered again", async () => {
    const t = await session();
    await t.start();
    t.gateway.isKnown = false; // restarted, and the waiting poll has not noticed
    await t.finish("one");
    await t.reload();
    expect(t.texts()).toEqual(["one"]);
    await t.stopGateway();
    await t.finish("two");
    await t.reload(undefined, () => t.finish("three"));
    await t.startGateway();
    expect(t.texts()).toEqual(["one", "two", "three"]);
    expect(t.gateway.taken[1]!.ageMs).toBeGreaterThan(0);
  });

  it("does not bring an answer again that is on its way", async () => {
    const t = await session();
    await t.start();
    t.gateway.replyMs = 15_000;
    await t.finish("one");
    await t.finish("two");
    await t.reload();
    expect(t.texts()).toEqual(["one", "two"]);
    await t.reload();
    await t.pass(60_000);
    expect(t.texts()).toEqual(["one", "two"]);
  });

  it("stops the turn that is running, and no turn that is over", async () => {
    const t = await session();
    await t.start();
    await t.begin("t1");
    await t.reload(); // as Claude Code does right after the first turn that follows an upgrade has started
    await t.stop();
    expect(t.claude.aborted).toEqual(["t1"]);
    await t.finish("one", "t1");
    await t.reload();
    await t.stop();
    await t.begin("t2");
    await t.reload(undefined, () => t.finish("two", "t2"));
    await t.stop();
    expect(t.claude.aborted).toEqual(["t1"]);
  });

  it("keeps nothing for a directory that is not enabled any more", async () => {
    const t = await session();
    await t.start();
    await t.finish("for Telegram");
    await t.stopGateway();
    await t.finish("private 1");
    t.gateway.refusal = "not enabled"; // a2t disable claude, while the gateway is down
    await t.startGateway();
    await t.stopGateway();
    await t.reload();
    await t.finish("private 2");
    t.gateway.refusal = undefined;
    await t.startGateway();
    expect(t.gateway.opened).toHaveLength(3);
    expect(t.texts()).toEqual(["for Telegram"]);
  });
});

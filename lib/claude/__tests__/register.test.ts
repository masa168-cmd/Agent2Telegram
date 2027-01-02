import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Resolved at run time: the plugin has its own type check (its `claude-code` types are not in the repository).
const PLUGIN = new URL("../mod/hooks/register.ts", import.meta.url).href;

type Hook = ($: unknown, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
type Answer = { answer: string; isAborted: boolean; ageMs: number };

/** One Claude Code session in /work/alpha with the plugin loaded, and the gateway it talks to. */
async function session() {
  vi.resetModules();
  const hooks = new Map<string, Hook>();
  const { register } = await import(/* @vite-ignore */ PLUGIN);
  register((name: string, ...rest: unknown[]) => { hooks.set(name, rest.at(-1) as Hook); return { catch: () => undefined }; });

  const gateway = { isDown: false, isKnown: false, refusal: undefined as string | undefined, openMs: 0, hasTopic: false, replyMs: 0, taken: [] as Answer[], opened: 0 };
  let breakPoll: (() => void) | undefined;
  const answer = async (path: string, body: Answer): Promise<unknown> => {
    if (path === "/open") {
      gateway.opened += 1;
      gateway.isKnown = gateway.refusal === undefined;
      gateway.hasTopic = false;
      if (gateway.openMs > 0) await new Promise(done => setTimeout(done, gateway.openMs));
      gateway.hasTopic = true;
      return gateway.isKnown ? { ok: true, threadId: 77, notices: [] } : { ok: false, reason: gateway.refusal, quiet: true };
    }
    if (!gateway.isKnown) return { unknown: true };
    if (path === "/poll") await new Promise((_done, fail) => { breakPoll = () => fail(new Error("socket hang up")); });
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
    const fetch = async (url: string, init: { body: string }) => {
      if (gateway.isDown) throw new Error("connect ENOENT gateway.sock");
      const { connId: _connId, ...body } = JSON.parse(init.body);
      const reply = await answer(new URL(url).pathname, body);
      if (hook.isInterrupted) throw new Error("aborted");
      return { ok: true, status: 200, text: JSON.stringify(reply) };
    };
    return { hook, $: {
      http: { fetch },
      clock: { after: (ms: number, done: () => void) => { setTimeout(done, ms); } },
      process: { run: async () => ({ stdout: "100\n" }) },
      env: { get: async (name: string) => (name === "HOME" ? "/home/me" : undefined) },
      session: { id: async () => "s1" },
      plugin: { root: "/plugin" },
      ui: { log: () => undefined },
    } };
  };
  const fire = (name: string, e: Record<string, unknown>) => {
    const { hook, $ } = engine();
    return { hook, done: hooks.get(name)!($, e, async () => ({})) };
  };
  const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return {
    gateway, pass,
    start: async (isInteractive = true) => { await fire("session.start", { cwd: "/work/alpha", isInteractive }).done; await pass(); },
    /** A turn ends with this answer. Returns its hook, which has answered Claude Code without waiting for Telegram. */
    finish: async (text: string) => {
      const { hook, done } = fire("turn.complete", { turnId: "t", answer: text, reason: "answer", isAborted: false });
      await done;
      await pass();
      return hook;
    },
    stopGateway: async () => { gateway.isDown = true; gateway.isKnown = false; breakPoll?.(); await pass(); },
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
    expect(t.gateway.opened).toBe(2);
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
    expect(t.gateway.opened).toBe(0);
    expect(t.texts()).toEqual([]);
  });
});

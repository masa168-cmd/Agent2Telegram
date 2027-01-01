import { describe, expect, it, vi } from "vitest";
import { officialSessions } from "../official-session.ts";
import { buildStatusSnapshot } from "../commands/info.ts";

/** A Pi reduced to its official extension API, with its busy states set by the test. */
function pi() {
  const handlers = new Map<string, () => void>();
  const state = { idle: true, queued: false, current: true };
  const ui = { name: "pi's own ui" };
  const ctx: any = {
    cwd: "/work", ui, mode: "tui", model: { provider: "fake", id: "m", contextWindow: 1000 }, thinkingLevel: "high",
    isIdle: () => state.idle, hasPendingMessages: () => state.queued, abort: vi.fn(),
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => "s1", getSessionFile: () => "/s/s1.jsonl", getCwd: () => "/work", getSessionName: () => undefined,
      getEntries: () => [
        { type: "message", message: { role: "user", content: "hi" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text" }, { type: "toolCall" }, { type: "toolCall" }],
          usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: { total: 0.5 } } } },
        { type: "message", message: { role: "toolResult", content: [] } },
        { type: "compaction", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } },
      ],
    },
  };
  const sendUserMessage = vi.fn();
  const onUnconfirmed = vi.fn();
  const create = officialSessions({ on: (name: string, fn: () => void) => { handlers.set(name, fn); }, sendUserMessage } as never,
    { isCurrent: () => state.current, onUnconfirmed, startWaitMs: 300 });
  const session = create(ctx);
  return { state, ctx, ui, session, sendUserMessage, onUnconfirmed,
    start: () => { state.idle = false; handlers.get("agent_start")!(); },
    settle: () => { state.idle = true; handlers.get("agent_settled")!(); } };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether the promise settled within one poll of the session under test. */
const settled = async (promise: Promise<unknown>) => Promise.race([promise.then(() => true), wait(250).then(() => false)]);

describe("a session built on Pi's official extension API", () => {
  it("hands an idle Pi the text once and stays busy until the run has settled", async () => {
    const f = pi();
    f.sendUserMessage.mockImplementation(() => f.start());
    const prompt = f.session.prompt("你好");
    expect(f.sendUserMessage.mock.calls).toEqual([["你好", { deliverAs: "steer", expandPromptTemplates: true }]]);
    expect(f.session.isStreaming).toBe(true);
    expect(await settled(prompt)).toBe(false);
    f.settle();
    expect(await settled(prompt)).toBe(true);
    expect(f.session.isStreaming).toBe(false);
    expect(f.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(f.onUnconfirmed).not.toHaveBeenCalled();
  });

  it("steers into a running task without waiting for it", async () => {
    const f = pi(); f.start();
    expect(await settled(f.session.prompt("补充"))).toBe(true);
    expect(f.sendUserMessage.mock.calls).toEqual([["补充", { deliverAs: "steer", expandPromptTemplates: true }]]);
  });

  it("holds the text during a compaction, when Pi would refuse it without telling anyone", async () => {
    const f = pi(); f.state.idle = false;
    f.sendUserMessage.mockImplementation(() => f.start());
    const prompt = f.session.prompt("你好");
    expect(f.session.isCompacting).toBe(true);
    await wait(250);
    expect(f.sendUserMessage).not.toHaveBeenCalled();
    f.state.idle = true;
    await vi.waitFor(() => expect(f.sendUserMessage).toHaveBeenCalledTimes(1));
    f.settle();
    await prompt;
    expect(f.onUnconfirmed).not.toHaveBeenCalled();
  });

  it("reports a message that starts no run instead of sending it again or throwing", async () => {
    const f = pi();
    await f.session.prompt("你好");
    expect(f.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(f.onUnconfirmed).toHaveBeenCalledTimes(1);
  });

  it("does not count the time Pi is busy before the run begins", async () => {
    const f = pi();
    f.sendUserMessage.mockImplementation(() => { f.state.idle = false; });
    const prompt = f.session.prompt("你好");
    await wait(600);
    expect(f.onUnconfirmed).not.toHaveBeenCalled();
    f.start(); f.settle();
    await prompt;
    expect(f.onUnconfirmed).not.toHaveBeenCalled();
  });

  it("never delivers a waiting message to the session that replaced this one", async () => {
    const f = pi(); f.state.idle = false;
    const prompt = f.session.prompt("你好");
    f.state.current = false; f.state.idle = true;
    await prompt;
    expect(f.sendUserMessage).not.toHaveBeenCalled();
    expect(f.onUnconfirmed).not.toHaveBeenCalled();
  });

  it("aborts through the official call and survives a lost settled event", async () => {
    const f = pi(); f.start();
    await f.session.abort();
    expect(f.ctx.abort).toHaveBeenCalledTimes(1);
    f.state.idle = true; // the abort ended the run, but no agent_settled arrived
    expect(f.session.isStreaming).toBe(false);
  });

  it("gives /status the same figures as Pi's own statistics", () => {
    const f = pi();
    f.state.queued = true;
    expect(f.session.getSessionStats()).toMatchObject({ sessionId: "s1", userMessages: 1, assistantMessages: 1, toolCalls: 2,
      tokens: { input: 11, output: 6, cacheRead: 3, cacheWrite: 2, total: 22 }, cost: 0.75 });
    const html = buildStatusSnapshot(f.session);
    for (const text of ["/work", "s1", "fake/m", "high", "10.0%", "$0.7500"]) expect(html).toContain(text);
  });

  it("gives every caller its own context, so a replaced ui never reaches Pi's", async () => {
    const f = pi();
    const first = f.session.extensionRunner.createCommandContext();
    Object.defineProperty(first, "ui", { value: "telegram" });
    expect(first.ui).toBe("telegram");
    expect(f.ctx.ui).toBe(f.ui);
    expect(f.session.extensionRunner.createCommandContext().ui).toBe(f.ui);
    expect(first.isIdle()).toBe(true);
    await first.waitForIdle();
  });
});

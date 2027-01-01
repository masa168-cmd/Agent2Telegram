import { beforeEach, describe, expect, it, vi } from "vitest";

// Which session object chat and commands use: the captured one while it offers what they call,
// otherwise the official-API stand-in, with the reason the user is shown.

const STATE = Symbol.for("pi-telegram-plus.session-capture-state");
const standIn = { standIn: true } as never;

beforeEach(() => {
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[STATE];
});

/** A Pi session class with everything the plugin calls, minus `without`. */
function sessionClass(without: string[] = []) {
  const runner: Record<string, unknown> = { getUIContext: () => ({}), getCommand: () => undefined, createCommandContext: () => ({}) };
  for (const name of without) delete runner[name];
  const cls = class AgentSession {
    extensionRunner = runner;
    async bindExtensions(): Promise<void> {}
    async prompt(): Promise<void> {}
    async abort(): Promise<void> {}
  };
  for (const name of without) delete (cls.prototype as unknown as Record<string, unknown>)[name];
  return cls;
}

async function load(host: Record<string, unknown>) {
  vi.doMock("@earendil-works/pi-coding-agent", () => ({ VERSION: "99.0.0", ...host }));
  const capture = await import("../session-capture.ts");
  capture.installAgentSessionCapture();
  return capture;
}

describe("choosing the session object at session_start", () => {
  it("uses the captured session when it is complete, whatever the version", async () => {
    const AgentSession = sessionClass();
    const capture = await load({ AgentSession });
    const session = new AgentSession();
    await session.bindExtensions();
    const create = vi.fn(() => standIn);
    capture.ensureSession(create);
    expect(create).not.toHaveBeenCalled();
    expect(capture.getActiveSession()).toBe(session);
    expect(capture.getSessionGap()).toBeUndefined();
  });

  it.each([
    ["no AgentSession export", { AgentSession: undefined }, "AgentSession"],
    ["an AgentSession without bindExtensions", { AgentSession: sessionClass(["bindExtensions"]) }, "AgentSession.bindExtensions"],
  ])("falls back with %s", async (_name, host, missing) => {
    const capture = await load(host);
    capture.ensureSession(() => standIn);
    expect(capture.getActiveSession()).toBe(standIn);
    expect(capture.getSessionGap()).toBe(`此 Pi（99.0.0）缺少接口 ${missing}`);
  });

  it.each([
    ["prompt", "AgentSession.prompt"], ["abort", "AgentSession.abort"],
    ["getUIContext", "ExtensionRunner.getUIContext"], ["getCommand", "ExtensionRunner.getCommand"],
    ["createCommandContext", "ExtensionRunner.createCommandContext"],
  ])("falls back when the captured session lacks %s", async (method, missing) => {
    const AgentSession = sessionClass([method]);
    const capture = await load({ AgentSession });
    await new AgentSession().bindExtensions();
    capture.ensureSession(() => standIn);
    expect(capture.getActiveSession()).toBe(standIn);
    expect(capture.getSessionGap()).toBe(`此 Pi（99.0.0）缺少接口 ${missing}`);
  });

  it("does not break Pi's own start when the session has no extension runner", async () => {
    const AgentSession = class AgentSession { async bindExtensions(): Promise<string> { return "bound"; } async prompt() {} async abort() {} };
    const capture = await load({ AgentSession });
    await expect(new AgentSession().bindExtensions()).resolves.toBe("bound");
    capture.ensureSession(() => standIn);
    expect(capture.getSessionGap()).toBe("此 Pi（99.0.0）缺少接口 ExtensionRunner.getUIContext");
  });

  it("does not break Pi's own start when its exit cannot be replaced, and /restart still uses it", async () => {
    const AgentSession = sessionClass();
    const capture = await load({ AgentSession });
    const session = new AgentSession();
    const exit = vi.fn();
    Object.defineProperty(session.extensionRunner, "shutdownHandler", { get: () => exit });
    await session.bindExtensions();
    expect(capture.requestHostShutdown()).toBe(true);
    expect(exit).toHaveBeenCalledOnce();
  });

  it("falls back after a late load, and returns to the session object with the next session", async () => {
    const AgentSession = sessionClass();
    const capture = await load({ AgentSession });
    capture.ensureSession(() => standIn);
    expect(capture.getActiveSession()).toBe(standIn);
    expect(capture.getSessionGap()).toContain("重启 Pi 可恢复");
    const next = new AgentSession();
    await next.bindExtensions();
    expect(capture.getActiveSession()).toBe(next);
    capture.ensureSession(() => standIn);
    expect(capture.getActiveSession()).toBe(next);
    expect(capture.getSessionGap()).toBeUndefined();
  });

  it("never falls back on OMP, whose registry is the only source", async () => {
    const registry = { get: () => undefined, list: () => [] };
    const capture = await load({ AgentSession: class AgentSession {}, AgentRegistry: { global: () => registry } });
    const create = vi.fn(() => standIn);
    capture.ensureSession(create);
    expect(create).not.toHaveBeenCalled();
    expect(capture.getActiveSession()).toBeUndefined();
  });
});

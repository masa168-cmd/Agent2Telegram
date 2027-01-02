import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramController } from "../controller.ts";
import { CommandGateway } from "../tui/gateway.ts";
import type { TuiBridgeAdapter, TuiFeature } from "../tui-bridge.ts";

// A Pi that lacks an interface loses only the feature built on it: chat, /stop and /status go
// through the session, everything else answers with the reason instead of staying silent.

type Options = {
  /** The terminal was captured; false is a Pi whose InteractiveMode is out of reach. */
  terminal?: boolean;
  gaps?: Partial<Record<TuiFeature, string>>;
  sessionGap?: string;
  catalog?: string[];
  templates?: string[];
  streaming?: boolean;
  fail?: string;
  during?: (ui: any) => Promise<unknown>;
};

/** Commands handed to the terminal; the real gateway needs a captured host. */
const submitted: string[] = [];
beforeEach(() => {
  submitted.length = 0;
  vi.spyOn(CommandGateway.prototype, "run").mockImplementation(async (request) => {
    submitted.push(`/${request.name}`);
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

function harness(options: Options = {}) {
  const sent: string[] = [];
  const asked: string[] = [];
  let ui: any = { notify() {} };
  const transport: any = new Proxy({}, {
    get: (_target, method) => async (...args: unknown[]) => {
      if (method === "sendText") sent.push(String(args[1]));
      return [{ message_id: sent.length + 1 }];
    },
  });
  const session: any = {
    isStreaming: options.streaming === true,
    ...(options.templates ? { promptTemplates: options.templates.map((name) => ({ name })) } : {}),
    abort: vi.fn(async () => undefined),
    prompt: vi.fn(async () => {
      if (options.fail) throw new Error(options.fail);
      await options.during?.(ui);
    }),
    extensionRunner: {
      getUIContext: () => ui,
      setUIContext: (next: unknown) => { ui = next; },
      getCommand: () => undefined,
      createContext: () => ({ mode: "tui" }),
      createCommandContext: () => ({ isIdle: () => !session.isStreaming, waitForIdle: async () => undefined, abort: () => session.abort() }),
    },
  };
  const bridge = {
    ready: async () => undefined,
    isAvailable: () => options.terminal === true,
    getHost: () => "pi" as const,
    getGap: (feature: TuiFeature) => options.gaps?.[feature],
    getCommands: async () => (options.catalog ?? []).map((name) => ({ name, source: "autocomplete" as const })),
    submit: () => false,
    snapshot: () => undefined,
    key: () => false,
    write: () => false,
    isEditorFocused: () => true,
    isInteractiveFocus: () => false,
    onLocalSubmit: () => () => undefined,
  } as unknown as TuiBridgeAdapter;
  const handlers = Object.fromEntries(["tg", "status", "cwd", "restart", "new", "reload"]
    .map((name) => [name, vi.fn(async () => undefined)]));
  const controller = createTelegramController({
    getSession: () => session,
    transport,
    ui: {
      create: () => ({
        notify: async () => undefined,
        confirm: async () => true,
        select: async (title: string) => { asked.push(title); return "A"; },
      }) as never,
      resolveInput: () => ({ handled: false }),
      isSensitiveInput: () => false,
      hasPendingInput: () => false,
      dispose: () => undefined,
    } as never,
    authorizeUser: async (id: number) => id === 7,
    setActiveChatId: async () => undefined,
    getBotUsername: () => "test-bot",
    telegramCommands: new Map(Object.entries(handlers)),
    getActiveTurn: () => undefined,
    beginTelegramTurn: (chatId: number) => ({ chatId, queuedAttachments: [] }) as never,
    endTelegramTurn: () => undefined,
    getConfig: () => ({ activeChatId: 42 }) as never,
    tuiBridge: bridge,
    isOmpHost: () => false,
    getSessionGap: () => options.sessionGap,
  });
  const say = async (text: string, extra: object = {}, from = 7): Promise<void> => {
    await controller.handleMessage({ message_id: 9, chat: { id: 42, type: "private" }, from: { id: from }, text, ...extra } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return { say, sent, asked, session, handlers };
}

const NO_TERMINAL = "此 Pi（99.0.0）缺少接口 InteractiveMode";

describe("Pi without a reachable terminal", () => {
  const down = { terminal: false, gaps: { commands: NO_TERMINAL, dialogs: NO_TERMINAL } };

  it("submits plain chat once through the session, with the quoted message", async () => {
    const h = harness(down);
    await h.say("你好");
    expect(h.session.prompt.mock.calls).toEqual([["你好", { source: "interactive" }]]);
    await h.say("解释一下", { reply_to_message: { message_id: 3, chat: { id: 42, type: "private" }, text: "引用的原文" } });
    expect(h.session.prompt).toHaveBeenCalledTimes(2);
    expect(h.session.prompt.mock.calls[1][0]).toContain("引用的原文");
    expect(h.session.prompt.mock.calls[1][0]).toContain("解释一下");
    expect(h.sent).toEqual([]);
  });

  it("steers into a running task, and /stop aborts it", async () => {
    const h = harness({ ...down, streaming: true });
    await h.say("补充一句");
    expect(h.session.prompt.mock.calls).toEqual([["补充一句", { source: "interactive", streamingBehavior: "steer" }]]);
    await h.say("/stop");
    expect(h.session.abort).toHaveBeenCalledTimes(1);
  });

  it("keeps /status, /cwd, /restart and /tg", async () => {
    const h = harness(down);
    for (const name of ["status", "cwd", "restart", "tg"]) {
      await h.say(`/${name}`);
      expect(h.handlers[name]).toHaveBeenCalledTimes(1);
    }
    expect(h.sent).toEqual([]);
  });

  it.each(["model", "compact", "settings", "new", "my-template"])("answers /%s with what is missing and sends nothing to the model", async (name) => {
    const h = harness({ ...down, catalog: ["model", "compact", "settings", "my-template"] });
    await h.say(`/${name}`);
    expect(h.sent).toEqual([`无法执行 /${name}：${NO_TERMINAL}。请在终端里执行；聊天、/stop、/status 不受影响。`]);
    expect(h.session.prompt).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it("answers a dialog raised by the chat's own work in Telegram", async () => {
    let answer: unknown;
    const h = harness({ ...down, during: async (ui) => { answer = await ui.select("选一个", ["A", "B"]); } });
    await h.say("你好");
    expect(h.asked).toEqual(["选一个"]);
    expect(answer).toBe("A");
  });

  it("ignores a user who is not on the allow list", async () => {
    const h = harness(down);
    await h.say("你好", {}, 8);
    expect(h.session.prompt).not.toHaveBeenCalled();
  });

  it("tells the chat when Pi keeps refusing the message", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ ...down, fail: "No model selected" });
      const said = h.say("你好");
      await vi.advanceTimersByTimeAsync(20_000);
      await said;
      expect(h.sent.at(-1)).toContain("could not be delivered");
    } finally { vi.useRealTimers(); }
  });
});

describe("Pi with the terminal but without one interface", () => {
  it("refuses only commands that open a menu when menus cannot be mirrored", async () => {
    const gap = "此 Pi（99.0.0）缺少接口 TUI.setFocus";
    const h = harness({ terminal: true, gaps: { dialogs: gap }, catalog: ["model", "scoped-models", "compact"] });
    await h.say("/model");
    await h.say("/scoped_models");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toContain(`无法执行 /model：${gap}`);
    expect(h.sent[1]).toContain(gap);
    expect(submitted).toEqual([]);
    await h.say("/compact");
    expect(submitted).toEqual(["/compact"]);
    await h.say("你好");
    expect(h.session.prompt).toHaveBeenCalledTimes(1);
  });

  it("refuses typed-in commands when the editor cannot submit, and keeps chat", async () => {
    const gap = "此 Pi（99.0.0）缺少接口 editor.onSubmit";
    const h = harness({ terminal: true, gaps: { commands: gap }, catalog: ["compact"] });
    await h.say("/compact");
    expect(h.sent).toEqual([expect.stringContaining(`无法执行 /compact：${gap}`)]);
    await h.say("你好");
    expect(h.session.prompt).toHaveBeenCalledTimes(1);
    expect(submitted).toEqual([]);
  });

  it("runs Pi's own commands when its command list cannot be read, never as chat text", async () => {
    const h = harness({ terminal: true, catalog: [] });
    await h.say("/compact");
    await h.say("/scoped_models");
    expect(submitted).toEqual(["/compact", "/scoped-models"]);
    expect(h.session.prompt).not.toHaveBeenCalled();
  });
});

describe("command names", () => {
  // Telegram's menu allows no hyphen; Pi takes an unknown name for chat text and sends it to the model.
  it("types a hyphenated command under its own name", async () => {
    const h = harness({ terminal: true, catalog: ["my-template"] });
    await h.say("/my_template");
    await h.say("/my-template");
    expect(submitted).toEqual(["/my-template", "/my-template"]);
  });

  it("keeps the typed name when the host has exactly that command", async () => {
    const h = harness({ terminal: true, catalog: ["my-template", "my_template"] });
    await h.say("/my_template");
    expect(submitted).toEqual(["/my_template"]);
  });

  it.each(["/srv/my_data what is there?", "/my_data is full", "/srv/my-app/new_file.txt", "/srv/app\nwhat is  this?"])(
    "leaves a message that only starts like a command as it was typed: %j", async (text) => {
    const h = harness({ terminal: true, catalog: ["compact", "my-template"], templates: ["my-template"] });
    await h.say(text);
    expect(h.session.prompt.mock.calls).toEqual([[text, { source: "interactive" }]]);
    expect(submitted).toEqual([]);
  });

  it("still finds a template picked from Telegram's menu when Pi's command list cannot be read", async () => {
    const h = harness({ terminal: true, catalog: [], templates: ["my-template"] });
    await h.say("/my_template a_b c");
    await h.say("/other_template a_b c");
    expect(h.session.prompt.mock.calls.map((call: unknown[]) => call[0])).toEqual(["/my-template a_b c", "/other_template a_b c"]);
  });
});

describe("Pi that hands over no session object", () => {
  const sessionGap = "此 Pi（99.0.0）缺少接口 AgentSession.bindExtensions";

  it.each(["new", "reload", "cd", "copy"])("answers /%s with the missing interface", async (name) => {
    const h = harness({ terminal: true, sessionGap, catalog: ["new", "reload", "copy"] });
    await h.say(`/${name}`);
    expect(h.sent).toEqual([expect.stringContaining(`无法执行 /${name}：${sessionGap}`)]);
    expect(h.handlers[name]?.mock.calls ?? []).toEqual([]);
    expect(submitted).toEqual([]);
  });

  it("keeps chat, /status and terminal commands", async () => {
    const h = harness({ terminal: true, sessionGap, catalog: ["compact"] });
    await h.say("你好");
    await h.say("/status");
    await h.say("/compact");
    expect(h.session.prompt).toHaveBeenCalledTimes(1);
    expect(h.handlers.status).toHaveBeenCalledTimes(1);
    expect(submitted).toEqual(["/compact"]);
  });
});

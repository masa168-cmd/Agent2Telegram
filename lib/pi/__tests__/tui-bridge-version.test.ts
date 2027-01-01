import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramController } from "../controller.ts";
import type { TelegramTransport } from "../../core/types.ts";
import type { CapturedAgentSession } from "../captured-session.ts";
import type { TuiBridgeAdapter } from "../tui-bridge.ts";

// §0.1 version gate: OMP is patched only on the supported version. Pi has no version
// list: what it offers is checked interface by interface (getGap).
// Host modules are doMock-backed per case (vitest snapshots external-package
// mock namespaces once per file, so versions cannot ride a shared getter);
// the created InteractiveMode classes land in `holders` so the test asserts on
// the very classes the freshly imported bridge saw.

type HostClass = (new () => Record<string, unknown>) & { prototype: Record<string, { __ptpBridgePatched?: boolean }> };

const holders = vi.hoisted(() => ({
  pi: null as HostClass | null,
  omp: null as HostClass | null,
}));

const SHARED_STATE_KEY = "__piTelegramPlusTuiBridgeState";

function mockHosts(opts: { piVersion?: string; ompVersion?: string; omp?: boolean; piMode?: unknown }): void {
  vi.resetModules();
  delete (globalThis as Record<string, unknown>)[SHARED_STATE_KEY];
  holders.pi = null;
  holders.omp = null;
  vi.doMock("@earendil-works/pi-coding-agent", () => {
    const cls = "piMode" in opts ? opts.piMode : class InteractiveMode {
      setupEditorSubmitHandler() {}
      init() {}
      run() {}
    };
    holders.pi = cls as unknown as HostClass;
    return { VERSION: opts.piVersion, InteractiveMode: cls };
  });
  if (opts.ompVersion === undefined && !opts.omp) {
    vi.doUnmock("@oh-my-pi/pi-utils");
    vi.doUnmock("@oh-my-pi/pi-coding-agent/modes/interactive-mode");
    return;
  }
  vi.doMock("@oh-my-pi/pi-utils", () => ({ VERSION: opts.ompVersion }));
  vi.doMock("@oh-my-pi/pi-coding-agent/modes/interactive-mode", () => {
    const cls = class InteractiveMode {
      initHooksAndCustomTools() {}
      render() {}
    };
    holders.omp = cls as unknown as HostClass;
    return { InteractiveMode: cls };
  });
}

async function installFresh() {
  const mod = await import("../tui-bridge.ts");
  await mod.installTuiBridge();
  return mod;
}

function patched(cls: HostClass | null, method: string): boolean {
  return cls?.prototype[method]?.__ptpBridgePatched === true;
}

beforeEach(() => {
  vi.resetModules();
  delete (globalThis as Record<string, unknown>)[SHARED_STATE_KEY];
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHARED_STATE_KEY];
});

describe("installTuiBridge version gate", () => {
  it.each(["1.4.0", "1.5.0", "1.12.0", "99.0.0", "1.3.0", undefined])(
    "patches the pi entry points whatever version pi reports (%s)", async (piVersion) => {
      mockHosts({ piVersion });
      const mod = await installFresh();
      expect(mod.tuiBridge.getUnsupportedReason()).toBeUndefined();
      expect(patched(holders.pi, "setupEditorSubmitHandler")).toBe(true);
      expect(patched(holders.pi, "init")).toBe(true);
      expect(patched(holders.pi, "run")).toBe(true);
    });

  it("patches the OMP entry points on a supported OMP version", async () => {
    mockHosts({ piVersion: "1.4.0", ompVersion: "18.12.5" });
    const mod = await installFresh();
    expect(mod.tuiBridge.getUnsupportedReason()).toBeUndefined();
    expect(patched(holders.omp, "render")).toBe(true);
    expect(patched(holders.omp, "initHooksAndCustomTools")).toBe(true);
  });

  it("refuses an OMP version outside the supported range", async () => {
    mockHosts({ piVersion: "1.4.0", ompVersion: "18.13.0" });
    const mod = await installFresh();
    const reason = mod.tuiBridge.getUnsupportedReason();
    expect(reason).toContain("18.12.x");
    expect(reason).toContain("18.13.0");
    expect(patched(holders.omp, "render")).toBe(false);
    expect(patched(holders.pi, "init")).toBe(false);
  });

  it("refuses an OMP whose version cannot be read", async () => {
    mockHosts({ piVersion: "1.12.0", omp: true });
    const mod = await installFresh();
    const reason = mod.tuiBridge.getUnsupportedReason();
    expect(reason).toContain("unknown");
    expect(reason).toContain("18.12.x");
    expect(patched(holders.omp, "render")).toBe(false);
    expect(patched(holders.pi, "init")).toBe(false);
  });
});

describe("getGap names the interface this Pi lacks, per feature", () => {
  const terminal = () => ({ editor: { onSubmit: () => undefined, setText: () => undefined }, ui: { setFocus: () => undefined } });

  /** Install on a fictional newer Pi and let its mode start, as `pi` does after loading extensions. */
  async function started(fields: Record<string, unknown>, piVersion = "99.0.0") {
    mockHosts({ piVersion });
    const mod = await installFresh();
    const mode = Object.assign(new holders.pi!(), fields) as { init(): void };
    mode.init();
    return mod;
  }

  it("has no gap on an unknown newer version with every interface", async () => {
    const mod = await started(terminal());
    expect(mod.tuiBridge.isAvailable()).toBe(true);
    expect(mod.tuiBridge.getGap!("commands")).toBeUndefined();
    expect(mod.tuiBridge.getGap!("dialogs")).toBeUndefined();
    expect(mod.hostOwnsPrompts(mod.tuiBridge)).toBe(true);
    expect(mod.describeTuiGaps(mod.tuiBridge)).toBeUndefined();
  });

  it("turns off only terminal commands without the editor's submit handler", async () => {
    const { ui } = terminal();
    const mod = await started({ ui, editor: { setText: () => undefined } });
    expect(mod.tuiBridge.getGap!("commands")).toBe("此 Pi（99.0.0）缺少接口 editor.onSubmit");
    expect(mod.tuiBridge.getGap!("dialogs")).toBeUndefined();
    expect(mod.hostOwnsPrompts(mod.tuiBridge)).toBe(true);
    expect(mod.describeTuiGaps(mod.tuiBridge)).toMatch(/^终端命令不可用：/);
  });

  it("turns off only mirrored menus when focus can be neither observed nor read", async () => {
    const { editor } = terminal();
    const mod = await started({ editor, ui: { render: () => [] } });
    expect(mod.tuiBridge.getGap!("commands")).toBeUndefined();
    expect(mod.tuiBridge.getGap!("dialogs")).toBe("此 Pi（99.0.0）缺少接口 TUI.setFocus");
    expect(mod.hostOwnsPrompts(mod.tuiBridge)).toBe(false);
    expect(mod.describeTuiGaps(mod.tuiBridge)).toMatch(/^终端菜单不可用：/);
  });

  it.each([
    ["no InteractiveMode export", undefined, "InteractiveMode"],
    ["an InteractiveMode without any known entry", class InteractiveMode {}, "InteractiveMode.setupEditorSubmitHandler/init/run"],
  ])("turns off the whole terminal side with %s", async (_name, piMode, missing) => {
    mockHosts({ piVersion: "99.0.0", piMode });
    const mod = await installFresh();
    expect(mod.tuiBridge.getUnsupportedReason()).toBeUndefined();
    expect(mod.tuiBridge.isAvailable()).toBe(false);
    for (const feature of ["commands", "dialogs"] as const) {
      expect(mod.tuiBridge.getGap!(feature)).toBe(`此 Pi（99.0.0）缺少接口 ${missing}`);
    }
    expect(mod.describeTuiGaps(mod.tuiBridge)).toBe(`终端命令和菜单不可用：此 Pi（99.0.0）缺少接口 ${missing}`);
  });

  it.each([["ui", "InteractiveMode.ui"], ["editor", "InteractiveMode.editor"]] as const)(
    "names a mode that no longer exposes its %s", async (field, missing) => {
      const fields: Record<string, unknown> = terminal();
      delete fields[field];
      const mod = await started(fields);
      expect(mod.tuiBridge.isAvailable()).toBe(false);
      expect(mod.tuiBridge.getGap!("commands")).toContain(missing);
    });

  it("never breaks Pi's own start-up when its mode or editor is shaped differently", async () => {
    mockHosts({ piVersion: "99.0.0" });
    await installFresh();
    const mode = Object.defineProperty(new holders.pi!(), "session", { get: () => { throw new Error("not ready"); } });
    Object.assign(mode, terminal());
    expect(() => (mode as unknown as { init(): void }).init()).not.toThrow();
  });

  it("still submits through an editor whose handler cannot be replaced", async () => {
    const onSubmit = vi.fn();
    const mod = await started({ ...terminal(), editor: Object.freeze({ onSubmit, setText: () => undefined }) });
    await expect(mod.tuiBridge.ready()).resolves.toBeUndefined();
    expect(mod.tuiBridge.submit("/compact")).toBe(true);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("/compact");
  });

  it("says the terminal is not attached when nothing is missing but no mode has started", async () => {
    mockHosts({ piVersion: "1.12.0" });
    const mod = await installFresh();
    expect(mod.tuiBridge.getGap!("commands")).toContain("没有接上 Pi 的终端界面");
  });
});

describe("controller sends the version refusal instead of the generic outage notice", () => {
  const REASON = "Unsupported OMP version 18.13.0; requires 18.12.x";
  const GENERIC_TEXT = "The host bridge is unavailable (pi), so the plugin cannot work. Run pi/OMP interactively in a terminal.";

  function createDownBridge(overrides: Partial<TuiBridgeAdapter> = {}): TuiBridgeAdapter {
    return {
      ready: async () => undefined,
      isAvailable: () => false,
      getHost: () => "pi" as const,
      getCommands: async () => [],
      submit: () => false,
      snapshot: () => undefined,
      key: () => false,
      write: () => false,
      isEditorFocused: () => false,
      isInteractiveFocus: () => false,
      onLocalSubmit: () => () => undefined,
      ...overrides,
    } as unknown as TuiBridgeAdapter;
  }

  function createHarness(bridge: TuiBridgeAdapter) {
    const sent: Array<{ chatId: number; text: string }> = [];
    const transport = {
      sendText: vi.fn(async (chatId: number, text: string) => {
        sent.push({ chatId, text });
        return [{ message_id: sent.length }];
      }),
      editText: vi.fn(async () => [{ message_id: 1 }]),
      editButtons: vi.fn(async () => [{ message_id: 1 }]),
      removeInlineKeyboard: vi.fn(async () => undefined),
      sendChatAction: vi.fn(async () => undefined),
      answerCallbackQuery: vi.fn(async () => undefined),
      deleteMessage: vi.fn(async () => undefined),
    } as unknown as TelegramTransport;
    const session = {
      extensionRunner: {
        getUIContext: () => ({}),
        setUIContext: () => undefined,
        getCommand: () => undefined,
        createCommandContext: () => ({}),
      },
      prompt: vi.fn(async () => undefined),
    } as unknown as CapturedAgentSession;
    const controller = createTelegramController({
      getSession: () => session,
      transport,
      ui: {
        create: () => ({ notify: async () => undefined, confirm: vi.fn(async () => true) }) as never,
        resolveInput: () => ({ handled: false }),
        isSensitiveInput: () => false,
        hasPendingInput: () => false,
        dispose: () => undefined,
      },
      authorizeUser: async () => true,
      setActiveChatId: async () => undefined,
      getBotUsername: () => "test-bot",
      telegramCommands: new Map(),
      getActiveTurn: () => undefined,
      beginTelegramTurn: (chatId: number, replaceMessageId?: number) => ({ chatId, replaceMessageId, queuedAttachments: [] }),
      endTelegramTurn: () => undefined,
      getConfig: () => ({ bashConfirm: "dangerous", activeChatId: 42 }),
      tuiBridge: bridge,
    });
    return { controller, sent, session };
  }

  it("answers a plain prompt with the version reason when the gate refused", async () => {
    const { controller, sent, session } = createHarness(createDownBridge({ getUnsupportedReason: () => REASON }));

    await controller.handleMessage({
      message_id: 7,
      chat: { id: 42, type: "private" },
      from: { id: 7 },
      text: "summarize the failing test",
    });

    expect(session.prompt).not.toHaveBeenCalled();
    expect(sent.some((m) => m.text === `${REASON}. The plugin has stopped.`)).toBe(true);
  });

  it("does not double the period when the reason already ends with one", async () => {
    const { controller, sent } = createHarness(createDownBridge({ getUnsupportedReason: () => `${REASON}.` }));

    await controller.handleMessage({
      message_id: 9,
      chat: { id: 42, type: "private" },
      from: { id: 7 },
      text: "summarize the failing test",
    });

    expect(sent.some((m) => m.text === `${REASON}. The plugin has stopped.`)).toBe(true);
    expect(sent.some((m) => m.text.includes(".."))).toBe(false);
  });

  it("keeps the generic outage notice when no version reason is set", async () => {
    const { controller, sent } = createHarness(createDownBridge());

    await controller.handleMessage({
      message_id: 8,
      chat: { id: 42, type: "private" },
      from: { id: 7 },
      text: "/model",
    });

    expect(sent.some((m) => m.text === GENERIC_TEXT)).toBe(true);
    expect(sent.some((m) => m.text.includes("The plugin has stopped"))).toBe(false);
  });
});

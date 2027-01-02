import { realpathSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readBudget } from "../context-budget/config.ts";
import { writeBotRegistry, writeProjectBinding } from "../../core/config.ts";
import { runWithTelegramTurn } from "../../core/turn-context.ts";
import type { GatewayClientDeps, GatewayOpen } from "../gateway-client.ts";
import extension from "../../../index.ts";

// The agent2telegram gateway, faked: the test says when it connects and which updates it hands over.
type FakeGateway = { deps: GatewayClientDeps; open?: GatewayOpen; stopped: boolean; replaced?: boolean; buttons: number[];
  /** Answers it was given to send later, and whether some still wait there. */ answers: string[]; isHolding: boolean };
const mock = vi.hoisted(() => ({ session: undefined as any, gateway: undefined as FakeGateway | undefined,
  goodbye: undefined as Promise<void> | undefined,
  /** Set: this Pi hands over no session object and no terminal, for this reason. */ gap: undefined as string | undefined }));
vi.mock("../session-capture.ts", async importOriginal => ({ ...await importOriginal<typeof import("../session-capture.ts")>(),
  getActiveSession: () => mock.session, getSessionGap: () => mock.gap,
  ensureSession: (create: () => unknown) => { if (mock.gap) mock.session = create(); },
  installAgentSessionCapture: async () => {}, isOmpHost: () => false }));
vi.mock("../status-footer.ts", () => ({ installTelegramStatusAlignment: () => {} }));
vi.mock("../tui-bridge.ts", async importOriginal => ({ ...await importOriginal<typeof import("../tui-bridge.ts")>(),
  installTuiBridge: async () => {}, getTuiCommands: () => [], tuiBridge: {
    ready: async () => {}, isAvailable: () => mock.gap === undefined, getGap: () => mock.gap,
    getHost: () => "pi", getUnsupportedReason: () => undefined, getCommands: async () => [],
    submit: () => false, key: () => false, write: () => false, snapshot: () => undefined,
    isEditorFocused: () => true, isInteractiveFocus: () => false, onLocalSubmit: () => () => {} } }));
vi.mock("../gateway-client.ts", async importOriginal => ({ ...await importOriginal<typeof import("../gateway-client.ts")>(),
  GatewayClient: class {
    private readonly fake: FakeGateway;
    constructor(deps: GatewayClientDeps) { this.fake = mock.gateway = { deps, stopped: false, buttons: [], answers: [], isHolding: false }; }
    start(open: GatewayOpen) { mock.gateway!.open = open; }
    stop(replaced?: boolean) { Object.assign(this.fake, { stopped: true, replaced }); return mock.goodbye ?? Promise.resolve(); }
    rememberButton(id: number) { mock.gateway!.buttons.push(id); }
    giveAnswer(text: string) { this.fake.answers.push(text); }
    get isHolding() { return this.fake.isHolding; }
    listSessions() { return Promise.resolve([]); }
  } }));

let sequence = 0; let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); mock.session = undefined; mock.gateway = undefined; mock.gap = undefined; mock.goodbye = undefined; });
async function setup(options: { unpaired?: boolean; gap?: string; readOnly?: boolean } = {}) {
  mock.gap = options.gap;
  const root = await mkdtemp(join(tmpdir(), "forum-entry-")); const cwd = join(root, "work");
  await mkdir(cwd); const oldAgentDir = process.env.PI_CODING_AGENT_DIR; const oldCache = process.env.AGENT2TELEGRAM_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.AGENT2TELEGRAM_DIR = join(root, "a2t"); const uploads = join(root, "a2t", "cache", "uploads", "work");
  const token = `${50000 + ++sequence}:fake-offline`; const botId = "test";
  const bot = { id: botId, name: "Offline only", token, ...(options.unpaired ? {} : { allowedUserId: 7 }),
    forumChatId: -100123, botUsername: "offline_bot", apiBase: "http://127.0.0.1:1" };
  await writeBotRegistry({ version: 3, bots: [bot], defaultBotId: botId });
  await writeProjectBinding(cwd, { botId, enabled: true, activeChatId: 99, retryCount: 0 });
  // Neither the lock nor a save can be made there: what a read-only mount does to both.
  if (options.readOnly) { for (const dir of ["projects", "."]) await chmod(join(root, "agent", dir), 0o500); }
  const sessionManager = SessionManager.create(cwd, join(root, "sessions"));
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map(); const tools = new Map(); const calls: Array<{ method: string; body: any }> = [];
  let messageId = 100; let stopped = false; let releaseFile: (() => void) | undefined;
  let blockFile = false; let fileStarted = false;
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url)); expect(parsed.hostname).toBe("127.0.0.1");
    if (parsed.pathname.includes("/file/bot")) {
      fileStarted = true;
      if (blockFile) await new Promise<void>((resolve, reject) => {
        releaseFile = resolve; init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
      return new Response("synthetic incoming contents");
    }
    const method = parsed.pathname.split("/").at(-1)!;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, body });
    const result = method === "createForumTopic" ? { message_thread_id: 11, name: "offline-topic" }
      : method === "getFile" ? { file_path: "documents/input.txt" }
      : method === "sendMessage" || method === "sendPhoto" || method === "sendDocument" ? { message_id: ++messageId }
      : method === "getMe" ? { username: "offline_bot" } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const prompts: string[] = []; let runnerUi: any;
  const hostUi = { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, text: string) => text },
    custom: vi.fn(), select: vi.fn(), input: vi.fn(), confirm: vi.fn() };
  runnerUi = hostUi;
  const budgetModel = { provider: "fake", id: "offline", type: "chat", contextWindow: 272000, maxTokens: 8192 };
  const budgetProvider = { id: "fake", getModels: () => [budgetModel] }; let registeredProvider: any;
  const modelRegistry = { getProvider: () => registeredProvider ?? budgetProvider,
    getRegisteredNativeProvider: () => registeredProvider, getRegisteredProviderConfig: () => undefined,
    getAll: () => (registeredProvider ?? budgetProvider).getModels(),
    getAvailable: () => (registeredProvider ?? budgetProvider).getModels(),
    find: () => (registeredProvider ?? budgetProvider).getModels()[0] };
  const settingsManager = SettingsManager.inMemory();
  const ctx: any = { cwd, sessionManager, ui: hostUi, hasUI: true, modelRegistry,
    isProjectTrusted: () => true, isIdle: () => !session.isStreaming, hasPendingMessages: () => false, abort: vi.fn(),
    getContextUsage: () => ({ tokens: 1000 }), get model() { return modelRegistry.find(); } };
  const emit = async (name: string, event: any) => {
    for (const handler of [...handlers.get(name) ?? []]) await handler(event, ctx);
  };
  const session: any = { cwd, sessionManager, settingsManager, isStreaming: false, get model() { return modelRegistry.find(); },
    prompt: async (text: string) => {
      prompts.push(text); session.isStreaming = true;
      try {
        sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
        await emit("message_start", { message: { role: "assistant", content: [] } });
        await emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "partial response" }] } });
        await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: `final:${text}` }] } });
      } finally { session.isStreaming = false; }
    }, abort: vi.fn(), extensionRunner: { getUIContext: () => runnerUi, setUIContext: (ui: any) => { runnerUi = ui; },
      createCommandContext: () => ({ ...ctx, ui: runnerUi, isIdle: () => !session.isStreaming }), getCommand: (name: string) => commands.get(name) } };
  mock.session = session;
  const pi: any = { on: (name: string, fn: any) => { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list);
    return () => handlers.set(name, (handlers.get(name) ?? []).filter(f => f !== fn)); },
    appendEntry: (type: string, data: unknown) => sessionManager.appendCustomEntry(type, data),
    registerCommand: (name: string, value: any) => commands.set(name, value), registerTool: (tool: any) => tools.set(tool.name, tool),
    registerProvider: (provider: any) => { registeredProvider = provider; }, unregisterProvider: () => { registeredProvider = undefined; },
    getCommands: () => [...commands].map(([name, value]) => ({ name, description: value.description })),
    getSessionName: () => sessionManager.getSessionName(),
    sendUserMessage: vi.fn((text: string) => { void (async () => {
      await emit("agent_start", {}); await session.prompt(text); await emit("agent_settled", {});
    })(); }) };
  cleanup = async () => {
    releaseFile?.();
    if (!stopped) { stopped = true; await emit("session_shutdown", { type: "session_shutdown" }); }
    await new Promise(resolve => setTimeout(resolve, 30));
    if (options.readOnly) { for (const dir of [".", "projects"]) await chmod(join(root, "agent", dir), 0o700); }
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldCache === undefined) delete process.env.AGENT2TELEGRAM_DIR; else process.env.AGENT2TELEGRAM_DIR = oldCache;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  extension(pi);
  await emit("session_start", { type: "session_start", reason: "startup" });
  await vi.waitFor(() => expect(mock.gateway?.open).toBeDefined());
  const connect = async (threadId = 11) => {
    mock.gateway!.deps.onState({ kind: "connected", threadId });
    await vi.waitFor(() => expect(calls.some(c => c.method === "sendMessage" && c.body.text.includes("本话题对应目录"))).toBe(true), { timeout: 4000 });
  };
  if (!options.unpaired) await connect();
  return { root, cwd, uploads, token, bot, sessionManager, settingsManager, session, commands, hostUi, calls, prompts, emit, fetchMock,
    connect, pi, ctx, texts: () => calls.filter(c => c.method === "sendMessage").map(c => String(c.body.text)),
    // What the gateway hands this session (it already filtered the topic and the user).
    // Like the real client: hand over without waiting for the handling to finish.
    dispatch: async (update: any) => { void mock.gateway!.deps.onUpdate(update).catch(() => undefined); await new Promise(r => setTimeout(r, 10)); },
    gateway: () => mock.gateway!,
    blockFile: () => { blockFile = true; }, fileStarted: () => fileStarted, releaseFile: () => releaseFile?.(),
    shutdown: async (reason?: string) => { stopped = true; await emit("session_shutdown", { type: "session_shutdown", reason }); } };
}
const incoming = (update_id: number, text?: string, thread = 11, user = 7) => ({ update_id,
  message: { message_id: 1000 + update_id, from: { id: user }, chat: { id: -100123, type: "supergroup" },
    message_thread_id: thread, ...(text === undefined ? { document: { file_id: "fake-input", file_name: "../../input.txt" } } : { text }) } });

describe("without a user ID set by a2t setup (offline)", () => {
  it("still registers with the gateway but runs nothing from Telegram", async () => {
    const f = await setup({ unpaired: true });
    expect(f.gateway().open).toMatchObject({ cwd: f.cwd, pid: process.pid });
    await f.connect();
    await f.dispatch(incoming(1, "hello"));
    await new Promise(done => setTimeout(done, 50));
    expect(f.prompts).toEqual([]);
  });
});

describe("real extension entry wired to fake Pi and Telegram (offline)", () => {
  it("registers its directory, routes one prompt, sends the final answer to its topic, and rejects another user", async () => {
    const f = await setup();
    expect(f.gateway().open).toMatchObject({ cwd: f.cwd, pid: process.pid });
    await f.dispatch(incoming(1, "hello entry"));
    await vi.waitFor(() => expect(f.prompts).toEqual(["hello entry"]));
    await vi.waitFor(() => expect(f.calls.some(c => c.method === "sendMessage" && c.body.text.includes("final:hello entry"))).toBe(true));
    expect(f.calls.some(c => c.method === "editMessageText" && c.body.text.includes("hello entry"))).toBe(false);
    await f.dispatch(incoming(2, "wrong user", 11, 8));
    expect(f.prompts).toHaveLength(1);
    const messages = f.calls.filter(c => c.method === "sendMessage");
    expect(messages.every(c => c.body.chat_id === -100123 && c.body.message_thread_id === 11)).toBe(true);
    // The topic now belongs to the directory map, not to the Pi session file.
    expect(f.sessionManager.getEntries().some(e => e.type === "custom" && e.customType.includes("forum-binding"))).toBe(false);
  });
  it("exposes the budget command via the existing directory and accepts only the paired user's correct topic", async () => {
    const f = await setup(); expect(f.commands.has("context-budget")).toBe(true);
    f.hostUi.custom.mockResolvedValueOnce("fake/offline");
    f.hostUi.select.mockResolvedValueOnce("修改窗口 / 压缩阈值");
    f.hostUi.input.mockResolvedValueOnce("1050000").mockResolvedValueOnce("800000");
    f.hostUi.confirm.mockResolvedValue(true);
    await f.dispatch(incoming(1, "/context_budget", 11, 8));
    expect(f.hostUi.custom).not.toHaveBeenCalled(); expect(f.hostUi.select).not.toHaveBeenCalled();
    expect(readBudget(f.cwd).revision).toBeNull();
    await f.dispatch(incoming(3, "/context_budget"));
    await vi.waitFor(() => expect(readBudget(f.cwd).config.models["fake/offline"]?.compactAtTokens).toBe(800000));
    expect(f.session.model.contextWindow).toBe(1050000);
    expect(f.settingsManager.getCompactionSettings(f.session.model).reserveTokens).toBe(250000);
    f.settingsManager.setTheme("synthetic-night");
    expect(f.settingsManager.getCompactionSettings(f.session.model).reserveTokens).toBe(250000);
    await vi.waitFor(() => expect(f.calls.some(c => c.method === "sendMessage" && c.body.message_thread_id === 11
      && c.body.text.includes("trigger&gt;800000"))).toBe(true));
    expect(f.prompts).toEqual([]);
  });
  it("invalidates a delayed budget confirmation when its forum session shuts down", async () => {
    const f = await setup(); let answer!: (value: boolean) => void;
    f.hostUi.custom.mockResolvedValueOnce("fake/offline");
    f.hostUi.select.mockResolvedValueOnce("修改窗口 / 压缩阈值");
    f.hostUi.input.mockResolvedValueOnce("1050000").mockResolvedValueOnce("800000");
    f.hostUi.confirm.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    await f.dispatch(incoming(1, "/context_budget"));
    await vi.waitFor(() => expect(f.hostUi.confirm).toHaveBeenCalledTimes(1));
    await f.shutdown(); answer(true);
    await vi.waitFor(() => expect(f.hostUi.notify.mock.calls.some(c => String(c[0]).includes("已失效"))).toBe(true));
    expect(readBudget(f.cwd).revision).toBeNull(); expect(f.session.model.contextWindow).toBe(272000);
    expect(f.prompts).toEqual([]);
  });
  it("invalidates a delayed custom model choice after its forum session shuts down", async () => {
    const f = await setup(); let answer!: (value: string) => void;
    f.hostUi.custom.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    await f.dispatch(incoming(1, "/context_budget"));
    await vi.waitFor(() => expect(f.hostUi.custom).toHaveBeenCalledTimes(1));
    await f.shutdown(); answer("fake/offline");
    await vi.waitFor(() => expect(f.hostUi.notify.mock.calls.some(c => String(c[0]).includes("已失效"))).toBe(true));
    expect(readBudget(f.cwd).revision).toBeNull(); expect(f.hostUi.select).not.toHaveBeenCalled();
    expect(f.prompts).toEqual([]);
  });
  it("downloads only synthetic data to the upload cache with a sanitized randomized name and submits it to that session", async () => {
    const f = await setup(); await f.dispatch(incoming(1));
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    // Nothing is written into the project directory any more.
    expect((await readdir(f.cwd)).filter(name => name.endsWith(".txt"))).toEqual([]);
    const files = (await readdir(f.uploads)).filter(name => name.endsWith(".txt")); expect(files).toHaveLength(1);
    expect(files[0]).not.toMatch(/[\\/]/); expect(await readFile(join(f.uploads, files[0]!), "utf8")).toBe("synthetic incoming contents");
    expect(f.prompts[0]).toContain(join(f.uploads, files[0]!));
  });
  it("a delayed download completing after shutdown cannot save or submit into a replacement session", async () => {
    const f = await setup(); f.blockFile(); await f.dispatch(incoming(1));
    await vi.waitFor(() => expect(f.fileStarted()).toBe(true));
    await f.shutdown(); f.releaseFile(); await new Promise(resolve => setTimeout(resolve, 80));
    expect(f.prompts).toEqual([]); expect((await readdir(f.cwd)).filter(name => name.endsWith(".txt"))).toEqual([]);
    expect(await readdir(f.uploads).catch(() => [])).toEqual([]);
  });
  it("handles a text only after the file sent before it, and commands at once", async () => {
    const f = await setup(); f.blockFile();
    await f.dispatch(incoming(1));
    await vi.waitFor(() => expect(f.fileStarted()).toBe(true));
    await f.dispatch(incoming(2, "what is in it?"));
    await f.dispatch(incoming(3, "/cwd"));
    await vi.waitFor(() => expect(f.texts().some(text => text.includes(`cwd: ${f.cwd}`))).toBe(true));
    expect(f.prompts).toEqual([]);
    f.releaseFile();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    expect(f.prompts[0]).toContain(f.uploads);
    expect(f.prompts[1]).toBe("what is in it?");
  });
  it("drops a file that is still downloading at /stop, and goes on with what comes after it", async () => {
    const f = await setup(); f.blockFile();
    await f.dispatch(incoming(1));
    await vi.waitFor(() => expect(f.fileStarted()).toBe(true));
    await f.dispatch(incoming(2, "what is in it?"));
    await f.dispatch(incoming(3, "/stop"));
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("Interrupt requested"))).toBe(true));
    await f.dispatch(incoming(4, "something else"));
    await vi.waitFor(() => expect(f.prompts).toEqual(["something else"])); // though the download never ends
    expect(f.texts().some(text => text.includes("附件未保存"))).toBe(false);
  });
  it("gives up a file that takes too long, says so, and goes on with the text after it", async () => {
    const limit = new AbortController(); const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const f = await setup(); f.blockFile();
    await f.dispatch(incoming(1));
    await vi.waitFor(() => expect(f.fileStarted()).toBe(true));
    await f.dispatch(incoming(2, "what is in it?"));
    expect(timeout.mock.calls).toEqual([[120_000]]);
    expect(f.prompts).toEqual([]);
    limit.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    expect(f.texts().some(text => /附件未保存[^]*timeout/.test(text))).toBe(true);
    expect(f.prompts[0]).toContain("保存失败");
    expect(f.prompts[1]).toBe("what is in it?");
  });
  it("starts, receives and answers when nothing of its configuration can be saved", async () => {
    const f = await setup({ readOnly: true });
    await f.dispatch(incoming(1, "read-only hello"));
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("final:read-only hello"))).toBe(true));
    expect(f.prompts).toEqual(["read-only hello"]);
    expect(f.texts().some(text => text.includes("发生错误"))).toBe(false);
  });
  it("runs a session's first messages in order when they come in together, as after /new", async () => {
    const f = await setup(); // another chat is saved, so the first message has a new one to save
    for (const [index, text] of ["one", "two", "three"].entries()) void f.gateway().deps.onUpdate(incoming(index + 1, text));
    await vi.waitFor(() => expect(f.prompts).toHaveLength(3));
    expect(f.prompts).toEqual(["one", "two", "three"]);
  });
  it("leaves dialogs to the mirrored terminal when it is available", async () => {
    const f = await setup();
    await f.emit("ui_prompt_start", { type: "ui_prompt_start", kind: "select", title: "选择分支" });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.texts().some(text => text.includes("终端里有对话框"))).toBe(false);
  });
  it("sends local output to its topic, also while the gateway is away, and stops when the gateway drops it", async () => {
    const f = await setup();
    await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "local output" }] } });
    await vi.waitFor(() => expect(f.calls.some(c => c.method === "sendMessage" && c.body.text.includes("local output")
      && c.body.message_thread_id === 11)).toBe(true));
    f.gateway().deps.onState({ kind: "waiting", reason: "Telegram 网关未运行（a2t status）。", isDown: true });
    await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "meanwhile" }] } });
    await vi.waitFor(() => expect(f.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("meanwhile"))).toBe(true));
    f.gateway().deps.onState({ kind: "waiting", reason: "此目录未开启 Telegram", isDown: false });
    await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "while offline" }] } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("while offline"))).toBe(false);
  });
  it("gives the gateway an answer Telegram cannot take now, whole, and the next ones while it waits there", async () => {
    const f = await setup();
    const answer = (text: string) => f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }] } });
    const code = `\`\`\`ts\n${"let x = 1;\n".repeat(500)}\`\`\``;
    const down = async (): Promise<Response> => { throw new TypeError("fetch failed"); };
    const failing = async () => new Response("<html>502</html>", { status: 502 });
    const refused = async () => Response.json({ ok: false, description: "Bad Request: no" }, { status: 400 });
    f.fetchMock.mockImplementationOnce(down);
    await answer(`offline\n\n${code}`);
    f.fetchMock.mockImplementationOnce(failing).mockImplementationOnce(failing); // as HTML, then as plain text
    await answer("Telegram fails");
    f.fetchMock.mockImplementationOnce(refused).mockImplementationOnce(refused);
    await answer("refused");
    expect(f.gateway().answers).toEqual([`offline\n\n${code}`, "Telegram fails"]);
    f.gateway().isHolding = true;
    await answer("behind them");
    expect(f.gateway().answers.at(-1)).toBe("behind them");
    f.gateway().isHolding = false;
    await answer("direct again");
    expect(f.gateway().answers).toHaveLength(3);
    expect(f.texts().filter(text => !text.includes("本话题对应目录"))).toEqual(["direct again"]);
    expect(f.calls.some(c => c.method === "sendDocument")).toBe(false);
  });
  it.each([["a2t disable / enable", false], ["a restart of the gateway", true]])("announces itself again when it comes back after %s", async (_name, isDown) => {
    const f = await setup();
    const notices = () => f.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("本话题对应目录")).length;
    expect(notices()).toBe(1);
    // The notice names the directory (outside home: the absolute path).
    const notice = f.calls.find(c => c.method === "sendMessage" && String(c.body.text).includes("本话题对应目录"));
    expect(String(notice?.body.text)).toContain(`<code>${realpathSync(f.cwd)}</code>`);
    f.gateway().deps.onState({ kind: "waiting", reason: "此目录未开启 Telegram", isDown });
    f.gateway().deps.onState({ kind: "connected", threadId: 11 });
    await vi.waitFor(() => expect(notices()).toBe(2), { timeout: 4000 });
  });
  it("says goodbye to the gateway when the session shuts down, and lets Pi exit only once that is sent", async () => {
    const f = await setup();
    let delivered!: () => void;
    mock.goodbye = new Promise<void>(resolve => { delivered = resolve; });
    let exited = false;
    const exit = f.shutdown().then(() => { exited = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.gateway().stopped).toBe(true);
    expect(exited).toBe(false);
    delivered();
    await exit;
  });
  it.each([["new", true], ["reload", true], ["quit", false], [undefined, false]])(
    "tells the gateway whether another session follows: after %s %s", async (reason, replaced) => {
    const f = await setup();
    await f.shutdown(reason);
    expect(f.gateway()).toMatchObject({ stopped: true, replaced });
  });
  it("hands the topic on when a new runtime takes over from one that never heard a shutdown", async () => {
    const f = await setup(); const first = f.gateway();
    const next = new Map<string, (event: any, ctx: any) => unknown>();
    extension({ ...f.pi, on: (name: string, handler: any) => { next.set(name, handler); return () => undefined; } });
    await next.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
    expect(first).toMatchObject({ stopped: true, replaced: true });
    await vi.waitFor(() => expect(f.gateway()).not.toBe(first));
    await next.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
  });
  it("applies the saved budget to a session that /new from Telegram started", async () => {
    const f = await setup();
    await mkdir(join(f.cwd, ".pi"));
    await writeFile(join(f.cwd, ".pi", "context-budget.json"),
      JSON.stringify({ version: 1, models: { "fake/offline": { contextWindow: 1050000, compactAtTokens: 800000 } } }));
    const next = new Map<string, (event: any, ctx: any) => unknown>();
    extension({ ...f.pi, on: (name: string, handler: any) => { next.set(name, handler); return () => undefined; } });
    // Pi starts the new session from inside the command that asked for it.
    await runWithTelegramTurn({ chatId: -100123, messageThreadId: 11, queuedAttachments: [] },
      () => next.get("session_start")!({ type: "session_start", reason: "new" }, f.ctx));
    expect(f.hostUi.notify.mock.calls.map(call => call[0])).toEqual([]);
    expect(f.session.model.contextWindow).toBe(1050000);
    expect(f.settingsManager.getCompactionSettings(f.session.model).reserveTokens).toBe(250000);
    await next.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
  });
});

describe("on a Pi that hands over neither a session object nor its terminal (offline)", () => {
  const gap = "此 Pi（99.0.0）缺少接口 AgentSession";

  it("submits chat through the official API once, answers in the topic, and still refuses another user", async () => {
    const f = await setup({ gap });
    await f.dispatch(incoming(1, "hello official"));
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("final:hello official"))).toBe(true));
    await f.dispatch(incoming(2, "wrong user", 11, 8));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.pi.sendUserMessage.mock.calls).toEqual([["hello official", { deliverAs: "steer", expandPromptTemplates: true }]]);
    expect(f.calls.filter(c => c.method === "sendMessage").every(c => c.body.message_thread_id === 11)).toBe(true);
  });

  it("serves /status and /stop, refuses /new and /model with the missing interface, and shows it in the status bar", async () => {
    const f = await setup({ gap });
    await f.dispatch(incoming(1, "/status"));
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("TUI Status") && text.includes(f.cwd))).toBe(true));
    await f.dispatch(incoming(2, "/stop"));
    await vi.waitFor(() => expect(f.ctx.abort).toHaveBeenCalledTimes(1));
    for (const [id, name] of [[3, "new"], [4, "model"]] as const) {
      await f.dispatch(incoming(id, `/${name}`));
      await vi.waitFor(() => expect(f.texts().some(text => text.includes(`无法执行 /${name}：${gap}`))).toBe(true));
    }
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(f.hostUi.setStatus.mock.calls.at(-1)![1]).toContain(`终端命令和菜单不可用：${gap}；/new、/reload、/cd 不可用：${gap}`);
  });

  it("tells the topic that a dialog is waiting in the terminal, never the name of a credential one", async () => {
    const f = await setup({ gap });
    await f.emit("ui_prompt_start", { type: "ui_prompt_start", kind: "select", title: "选择 <分支>" });
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("终端里有对话框「选择 &lt;分支&gt;」在等待回答"))).toBe(true));
    await f.emit("ui_prompt_start", { type: "ui_prompt_start", kind: "input", title: "Enter API key for acme" });
    await vi.waitFor(() => expect(f.texts().some(text => text.includes("终端里有对话框在等待回答"))).toBe(true));
    expect(f.texts().some(text => text.includes("acme"))).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

const exit = vi.hoisted(() => ({ available: true, run: vi.fn(() => true) }));
const spawned = vi.hoisted(() => ({ calls: [] as unknown[][] }));
/** What the plugin itself asks of tmux, and the exit, in order. */
const order = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  // No real helper process and never the real tmux: the tests may run in a pane. The fake-tmux tests name their own program.
  return { ...real, spawn: (...args: unknown[]) => { spawned.calls.push(args); return { unref: () => {} }; },
    execFileSync: (file: string, args: string[], ...rest: unknown[]) => {
      if (file === "tmux") { order.push(args.join(" ")); return ""; }
      return (real.execFileSync as (...all: unknown[]) => unknown)(file, args, ...rest);
    } };
});
vi.mock("../session-capture.ts", () => ({
  canRequestHostShutdown: () => exit.available,
  requestHostShutdown: () => exit.available && exit.run(),
}));
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planRestart, registerLifecycleCommands } from "../commands/lifecycle.ts";
import { restartCommand, runRestart, shellQuote } from "../restart-helper.mjs";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
const tmux = { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%9" };
const sessionFile = fileURLToPath(import.meta.url); // any file that exists on disk
const ctx = (over: Record<string, unknown> = {}) => ({ cwd: "/home/u/tmp", isIdle: () => true, hasPendingMessages: () => false,
  sessionManager: { getSessionFile: () => sessionFile }, ...over }) as any;

describe("/restart planning", () => {
  it("builds a job for an idle tmux Pi with a session file", () => {
    const plan = planRestart(ctx(), tmux, () => true);
    expect(plan).toMatchObject({ job: { pid: process.pid, pane: "%9", cwd: "/home/u/tmp", sessionFile } });
  });
  it.each([
    ["outside tmux", ctx(), {}, /tmux/],
    ["a malformed pane id", ctx(), { ...tmux, TMUX_PANE: "%9; rm" }, /tmux/],
    ["--no-session", ctx({ sessionManager: { getSessionFile: () => undefined } }), tmux, /no-session/],
    ["a session not yet written to disk", ctx({ sessionManager: { getSessionFile: () => "/nonexistent/s.jsonl" } }), tmux, /尚未写入磁盘/],
    ["a running task", ctx({ isIdle: () => false }), tmux, /\/stop/],
    ["queued messages", ctx({ hasPendingMessages: () => true }), tmux, /\/stop/],
  ])("refuses %s", (_name, c, env, message) => {
    const plan = planRestart(c, env as NodeJS.ProcessEnv, () => true);
    expect("error" in plan && plan.error).toMatch(message);
  });
  it("refuses before starting the helper when Pi's real exit was not captured", () => {
    const plan = planRestart(ctx(), tmux, () => false);
    expect("error" in plan && plan.error).toMatch(/退出接口/);
  });
  it("restarts at once without a confirmation, and does not quit when refused", async () => {
    const handlers = new Map<string, any>();
    registerLifecycleCommands({ registerCommand: (name, o) => handlers.set(name, o.handler) });
    const shutdown = vi.fn(); const notify = vi.fn(); const confirm = vi.fn(async () => true);
    const agentDir = await mkdtemp(join(tmpdir(), "restart-agent-")); dirs.push(agentDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("TMUX", ""); vi.stubEnv("TMUX_PANE", "");
    exit.run.mockClear(); spawned.calls.length = 0;
    await handlers.get("restart")("", ctx({ ui: { notify, confirm }, shutdown }));
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/tmux/), "warning");
    expect(spawned.calls).toHaveLength(0); expect(exit.run).not.toHaveBeenCalled();
    vi.stubEnv("TMUX", tmux.TMUX); vi.stubEnv("TMUX_PANE", tmux.TMUX_PANE);
    expect(order).toEqual([]);
    exit.run.mockImplementationOnce(() => { order.push("exit"); return true; });
    await handlers.get("restart")("", ctx({ ui: { notify, confirm }, shutdown }));
    expect(order).toEqual(["set-option -p -t %9 remain-on-exit on", "exit"]); // or a pane of Pi's own closes with it
    expect(confirm).not.toHaveBeenCalled();
    expect(spawned.calls).toHaveLength(1);
    const helperArgs = spawned.calls[0]![1] as string[];
    expect(JSON.parse(helperArgs[1]!)).toMatchObject({ pane: "%9", cwd: "/home/u/tmp", sessionFile });
    expect(exit.run).toHaveBeenCalledTimes(1);
    expect(shutdown).not.toHaveBeenCalled(); // ctx.shutdown() only notifies; the real exit is used
    vi.unstubAllEnvs();
  });
  it("never registers a Telegram /quit or /exit", () => {
    const handlers = new Map<string, any>();
    registerLifecycleCommands({ registerCommand: (name, o) => handlers.set(name, o.handler) });
    expect(handlers.has("quit")).toBe(false); expect(handlers.has("exit")).toBe(false);
    expect(handlers.has("restart")).toBe(true);
  });
});

describe("/restart through a launcher (A2T_RESTART_FILE)", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); exit.available = true; exit.run.mockReset().mockReturnValue(true); });

  /** The plugin inside a container: no tmux, and a marker path its launcher gave it. */
  async function launched(marker?: string) {
    const dir = await mkdtemp(join(tmpdir(), "restart-marker-")); dirs.push(dir);
    const path = marker ?? join(dir, "restart.json");
    vi.stubEnv("TMUX", ""); vi.stubEnv("TMUX_PANE", ""); vi.stubEnv("A2T_RESTART_FILE", path);
    spawned.calls.length = 0; exit.run.mockReset().mockReturnValue(true);
    const handlers = new Map<string, any>();
    registerLifecycleCommands({ registerCommand: (name, o) => handlers.set(name, o.handler) });
    const notify = vi.fn();
    return { dir, path, notify, files: () => readdir(dir),
      restart: (over: Record<string, unknown> = {}) => handlers.get("restart")("", ctx({ ui: { notify }, ...over })) };
  }

  it("leaves exactly the agreed marker, readable by its owner only, before Pi exits; no tmux, no helper", async () => {
    const t = await launched();
    let atExit = "";
    exit.run.mockImplementation(() => { atExit = readFileSync(t.path, "utf8"); return true; });
    await t.restart();
    expect(exit.run).toHaveBeenCalledTimes(1);
    expect(atExit).toBe(`{"version":1,"sessionFile":${JSON.stringify(sessionFile)}}\n`);
    expect((await stat(t.path)).mode & 0o777).toBe(0o600);
    expect(await t.files()).toEqual(["restart.json"]);
    expect(spawned.calls).toHaveLength(0);
    expect(t.notify.mock.calls).toEqual([["正在重启 Pi…", "info"]]);
  });

  it("replaces a marker a crashed run left behind, and wins over tmux", async () => {
    const t = await launched();
    vi.stubEnv("TMUX", tmux.TMUX); vi.stubEnv("TMUX_PANE", tmux.TMUX_PANE);
    await writeFile(t.path, "old");
    await t.restart();
    expect(JSON.parse(await readFile(t.path, "utf8"))).toEqual({ version: 1, sessionFile });
    expect(spawned.calls).toHaveLength(0);
  });

  it.each([
    ["--no-session", { sessionManager: { getSessionFile: () => undefined } }, true, /no-session/],
    ["a session not yet written to disk", { sessionManager: { getSessionFile: () => "/nonexistent/s.jsonl" } }, true, /尚未写入磁盘/],
    ["a running task", { isIdle: () => false }, true, /\/stop/],
    ["queued messages", { hasPendingMessages: () => true }, true, /\/stop/],
    ["a Pi whose exit is out of reach", {}, false, /退出接口/],
  ])("leaves no marker and does not exit for %s", async (_name, over, canExit, message) => {
    const t = await launched();
    exit.available = canExit;
    await t.restart(over);
    expect(t.notify.mock.calls).toEqual([[expect.stringMatching(message), "warning"]]);
    expect(exit.run).not.toHaveBeenCalled();
    expect(await t.files()).toEqual([]);
  });

  it("refuses a marker path that is not absolute", async () => {
    const t = await launched("restart.json");
    await t.restart();
    expect(t.notify).toHaveBeenCalledWith(expect.stringContaining("绝对路径"), "warning");
    expect(exit.run).not.toHaveBeenCalled();
  });

  it("does not exit when the marker cannot be written", async () => {
    const t = await launched(join(tmpdir(), "restart-no-such-dir", "restart.json"));
    await t.restart();
    expect(t.notify.mock.calls).toEqual([[expect.stringMatching(/标记写入失败，Pi 未退出/), "error"]]);
    expect(exit.run).not.toHaveBeenCalled();
  });

  it("does not exit, and leaves no temporary file, when the marker cannot take its place", async () => {
    const t = await launched();
    await mkdir(join(t.path, "busy"), { recursive: true }); // a directory in the marker's place
    await t.restart();
    expect(exit.run).not.toHaveBeenCalled();
    expect(await t.files()).toEqual(["restart.json"]);
  });

  it.each([
    ["is unavailable after all", () => false],
    ["throws", () => { throw new Error("stale"); }],
  ])("takes the marker back when Pi's exit %s", async (_name, run) => {
    const t = await launched();
    exit.run.mockImplementation(run as () => boolean);
    await t.restart();
    expect(await t.files()).toEqual([]);
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("Pi 未退出，重启已取消"), "error");
  });

  it("takes the marker back when Pi is still running after 30 s", async () => {
    vi.useFakeTimers();
    const t = await launched();
    await t.restart();
    vi.advanceTimersByTime(29_999);
    expect(existsSync(t.path)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(existsSync(t.path)).toBe(false);
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("30 秒内没有退出"), "error");
  });
});

describe("restart helper", () => {
  it("quotes paths so the prompt cannot run injected text", () => {
    expect(shellQuote("a b's")).toBe(`'a b'\\''s'`);
    expect(restartCommand("/x y", "/s/$(id).jsonl")).toBe(`cd '/x y' && pi --session '/s/$(id).jsonl'`);
    expect(restartCommand("/x y")).toBe(`cd '/x y' && pi`);
  });

  /** `states`: what the pane is, one per question, the last one from then on. */
  async function fakeTmux(...states: string[]) {
    const dir = await mkdtemp(join(tmpdir(), "restart-")); dirs.push(dir);
    const bin = join(dir, "tmux"); const calls = join(dir, "calls");
    await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n[ "$1" = display-message ] || exit 0\nn=$(grep -c ^display-message "${calls}")\nprintf '%s\\n' ${states.map(s => `'${s}'`).join(" ")} | head -n "$n" | tail -n 1\n`);
    await chmod(bin, 0o700);
    const job = { pid: 4242, pane: "%9", cwd: "/x y", sessionFile: "/s/a.jsonl", logPath: join(dir, "log"), tmux: bin,
      exitWaitMs: 400, shellWaitMs: 400 };
    return { job, calls: () => readFile(calls, "utf8").catch(() => ""), log: async () => (await readFile(job.logPath, "utf8")).trim().split("\n").map(l => JSON.parse(l)) };
  }

  it("waits for the old Pi to exit, clears the prompt and types the exact command", async () => {
    const f = await fakeTmux("0 bash");
    let checks = 0;
    expect(await runRestart(f.job, { isAlive: () => ++checks < 3 })).toBe(true);
    const calls = (await f.calls()).trim().split("\n");
    expect(calls).toEqual(["display-message -p -t %9 #{pane_dead} #{pane_current_command}", "send-keys -t %9 C-u",
      `send-keys -t %9 -l -- cd '/x y' && pi --session '/s/a.jsonl'`, "send-keys -t %9 Enter", "set-option -p -u -t %9 remain-on-exit"]);
    expect((await f.log())[0]).toMatchObject({ status: "sent" });
  });
  it("opens a shell first when Pi was the pane's own command (tmux new pi)", async () => {
    const f = await fakeTmux("0 pi", "1 pi", "0 bash");
    expect(await runRestart({ ...f.job, shellWaitMs: 2_000 }, { isAlive: () => false })).toBe(true);
    const ask = "display-message -p -t %9 #{pane_dead} #{pane_current_command}";
    expect((await f.calls()).trim().split("\n")).toEqual([ask, ask, `respawn-pane -t %9 exec "$SHELL" -l`, ask, "send-keys -t %9 C-u",
      `send-keys -t %9 -l -- cd '/x y' && pi --session '/s/a.jsonl'`, "send-keys -t %9 Enter", "set-option -p -u -t %9 remain-on-exit"]);
  });
  it("types plain pi when the job has no session file (/tg-setup on an empty session)", async () => {
    const f = await fakeTmux("0 bash");
    const { sessionFile: _unused, ...job } = f.job;
    expect(await runRestart(job, { isAlive: () => false })).toBe(true);
    expect((await f.calls()).trim().split("\n")).toContain(`send-keys -t %9 -l -- cd '/x y' && pi`);
  });
  it("gives up without typing when the old Pi never exits", async () => {
    const f = await fakeTmux("0 bash");
    expect(await runRestart(f.job, { isAlive: () => true })).toBe(false);
    expect(await f.calls()).toBe("set-option -p -u -t %9 remain-on-exit\n");
    expect((await f.log())[0]).toMatchObject({ status: "failed", detail: expect.stringMatching(/still running/) });
  });
  it("gives up without typing when the pane is not back at a shell", async () => {
    const f = await fakeTmux("0 vim");
    expect(await runRestart(f.job, { isAlive: () => false })).toBe(false);
    expect(await f.calls()).not.toMatch(/send-keys/);
    expect((await f.log())[0]).toMatchObject({ status: "failed", detail: expect.stringMatching(/not a shell/) });
  });
});

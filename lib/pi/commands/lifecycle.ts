import { getCurrentTelegramTurn } from "../../core/turn-context.ts";
import { queuePendingNotice } from "../../core/pending-notices.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { CommandRegistry } from "./register.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "../../core/config.ts";
import { keepPane } from "../restart-helper.mjs";
import { canRequestHostShutdown, requestHostShutdown } from "../session-capture.ts";

export type RestartJob = { pid: number; pane: string; cwd: string; sessionFile: string; logPath: string };

/** What a launcher outside (a container's) reads after Pi has exited: start again with this session. */
export type RestartMarker = { path: string; sessionFile: string };

/** How long Pi may take to exit before a restart counts as failed (the tmux helper waits as long). */
const EXIT_WAIT_MS = 30_000;

/**
 * Why /restart cannot run here, or how it will: a marker for the launcher that set
 * A2T_RESTART_FILE, else the job for the detached tmux helper.
 */
export function planRestart(ctx: Pick<ExtensionCommandContext, "cwd" | "isIdle" | "hasPendingMessages" | "sessionManager">,
  env: NodeJS.ProcessEnv = process.env, canExit: () => boolean = canRequestHostShutdown,
): { error: string } | { job: RestartJob } | { marker: RestartMarker } {
  const marker = env.A2T_RESTART_FILE;
  const pane = env.TMUX_PANE ?? "";
  if (marker && !isAbsolute(marker)) return { error: "A2T_RESTART_FILE 不是绝对路径，无法自动重启。请检查启动脚本。" };
  if (!marker && (!env.TMUX || !/^%\d+$/.test(pane))) return { error: "此 Pi 不在 tmux 窗格里运行，也没有启动脚本接管重启，无法自动重启。请在 SSH 中手动重启。" };
  if (!canExit()) return { error: "未拿到 Pi 的退出接口（shutdownHandler），无法自动重启。请在 SSH 中手动重启。" };
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) return { error: "当前会话没有保存文件（--no-session），重启后无法恢复。" };
  // Pi 1.4.0 writes a new session file only after the first real message.
  if (!existsSync(sessionFile)) return { error: "当前会话还没有消息，尚未写入磁盘，重启后无法恢复。先发一条消息再 /restart。" };
  if (!ctx.isIdle() || ctx.hasPendingMessages()) return { error: "Pi 正在执行任务或有排队消息。请先 /stop 或等待完成后再 /restart。" };
  if (marker) return { marker: { path: marker, sessionFile } };
  return { job: { pid: process.pid, pane, cwd: ctx.cwd, sessionFile,
    logPath: join(getAgentDir(), "tg-runtime", "restart.jsonl") } };
}

/** One line of JSON, written beside its target and renamed, so the launcher never reads half of it. */
function writeRestartMarker({ path, sessionFile }: RestartMarker): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: 1, sessionFile })}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Restart through the launcher: leave the marker, then take Pi's normal exit. The marker
 * never outlives a failed exit, or the next normal one would start Pi again.
 */
function restartThroughLauncher(marker: RestartMarker, ui: ExtensionCommandContext["ui"]): void {
  try { writeRestartMarker(marker); }
  catch (error) {
    ui.notify(`重启标记写入失败，Pi 未退出：${error instanceof Error ? error.message : String(error)}`, "error");
    return;
  }
  const withdraw = (reason: string): void => {
    rmSync(marker.path, { force: true });
    ui.notify(`${reason}，重启已取消。请在终端里查看。`, "error");
  };
  ui.notify("正在重启 Pi…", "info");
  let exiting = false;
  try { exiting = requestHostShutdown(); } catch { /* reported below */ }
  if (!exiting) { withdraw("未能调用 Pi 的退出接口，Pi 未退出"); return; }
  // Reached only while Pi is still running; it never keeps the process alive.
  setTimeout(() => withdraw(`Pi 在 ${EXIT_WAIT_MS / 1000} 秒内没有退出`), EXIT_WAIT_MS).unref();
}

/**
 * All command handlers capture ctx.ui at entry and use the captured reference.
 * ctx.ui is a getter that reads runner.uiContext, which resets to the TUI UI
 * after a session replacement; the captured reference keeps the TelegramUi
 * alive via its closure over chatId + transport.
 */
export function registerLifecycleCommands(registry: CommandRegistry): void {

  // ── /reload ────────────────────────────────────────────────────────────
  registry.registerCommand("reload", {
    description: "Reload extensions, skills, prompts, and themes",
    handler: async (_args, ctx) => {
      const ui = ctx.ui;
      ui.notify("Reloading…", "info");
      // ctx.reload() re-activates the plugin in-process, so this runtime is no
      // longer the active one by the time the reload lands: its transport drops
      // anything queued after the lease changes. Queue the completion notice for
      // the replacement runtime instead. Only Telegram-originated reloads have a
      // turn scope; a terminal /reload has nothing to notify.
      const turn = getCurrentTelegramTurn();
      if (turn) {
        queuePendingNotice({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          replyTo: turn.sourceMessageId,
          html: "✅ Reloaded.",
          createdAt: Date.now(),
        });
      }
      // The gateway already committed this update before handing it over, so the
      // reloaded runtime is not served /reload again.
      await ctx.reload();
      return;
    },
  });

  // ── /stop ─────────────────────────────────────────────────────────────
  registry.registerCommand("stop", {
    description: "Stop the current agent turn",
    handler: async (_args, ctx) => {
      const ui = ctx.ui;
      ctx.abort();
      ui.notify("⏹ Stopped.", "info");
    },
  });

  // ── /quit, /exit ───────────────────────────────────────────────────────
  // Not offered from Telegram (the controller answers them with a notice). Quitting
  // stays a terminal action through Pi's own /quit.

  // ── /restart ─────────────────────────────────────────────────────────────────────
  // Only an online Pi can restart itself. With A2T_RESTART_FILE the launcher that started
  // it does (a container has no tmux); in a tmux pane a detached helper waits for this
  // process to exit, then types `pi --session <this file>` into the same pane.
  registry.registerCommand("restart", {
    description: "重启 Pi 并恢复当前会话（需 tmux 或启动脚本接管）",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      const ui = ctx.ui;
      // No confirmation by request; the refusals in planRestart (nobody to start it again,
      // unsaved session, busy or queued) still apply, so a running task is never cut off.
      const plan = planRestart(ctx);
      if ("error" in plan) { ui.notify(plan.error, "warning"); return; }
      if ("marker" in plan) { restartThroughLauncher(plan.marker, ui); return; }
      try {
        mkdirSync(join(getAgentDir(), "tg-runtime"), { recursive: true, mode: 0o700 });
        const helper = fileURLToPath(new URL("../restart-helper.mjs", import.meta.url));
        const child = spawn(process.execPath, [helper, JSON.stringify(plan.job)], { detached: true, stdio: "ignore" });
        child.unref();
      } catch {
        ui.notify("重启助手启动失败，Pi 未退出。", "error");
        return;
      }
      keepPane(plan.job.pane);
      ui.notify("正在重启 Pi…", "info");
      // ctx.shutdown() only notifies (session-capture replaces it); use the mode's real exit.
      if (!requestHostShutdown()) ui.notify("未能调用 Pi 的退出接口，Pi 未退出；重启助手会在 30 秒后放弃。", "error");
    },
  });

}
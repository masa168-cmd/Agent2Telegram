/**
 * A session object built only on Pi's official extension API.
 *
 * It stands in for the captured AgentSession when this Pi hands none over, so chat,
 * `/stop` and `/status` keep going through the same controller, with the same topic,
 * user and stale-session checks. The official API has limits this file works around:
 * `pi.sendUserMessage()` returns nothing and reports a refusal only in the terminal.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CapturedAgentSession } from "./captured-session.ts";

const POLL_MS = 100;
/** How long Pi may stay idle after a message was handed over before the chat is told. */
const START_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type OfficialSessionDeps = {
  /** False once the session was replaced: a waiting message must not reach its successor. */
  isCurrent(): boolean;
  /** A message was handed over but no run began; Pi does not say why. */
  onUnconfirmed(): void;
  startWaitMs?: number;
};

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };

/** The same totals as Pi's own `getSessionStats()`, from the public session entries. */
function sessionStats(sessionManager: ExtensionContext["sessionManager"]) {
  const stats = {
    sessionId: sessionManager.getSessionId(), sessionFile: sessionManager.getSessionFile(),
    userMessages: 0, assistantMessages: 0, toolCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0,
  };
  for (const raw of sessionManager.getEntries()) {
    const entry = raw as { message?: { role?: string; content?: unknown; usage?: Usage }; usage?: Usage };
    const { message } = entry;
    if (message?.role === "user") stats.userMessages += 1;
    if (message?.role === "assistant") {
      stats.assistantMessages += 1;
      if (Array.isArray(message.content)) {
        stats.toolCalls += message.content.filter((part: { type?: string }) => part.type === "toolCall").length;
      }
    }
    const usage = message?.usage ?? entry.usage;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      stats.tokens[key] += usage?.[key] ?? 0;
      stats.tokens.total += usage?.[key] ?? 0;
    }
    stats.cost += usage?.cost?.total ?? 0;
  }
  return stats;
}

/** Register the run tracking once per extension instance; the result builds a stand-in per session. */
export function officialSessions(pi: ExtensionAPI, deps: OfficialSessionDeps): (ctx: ExtensionContext) => CapturedAgentSession {
  let running = false;
  let runs = 0;
  pi.on("agent_start", () => { running = true; runs += 1; });
  pi.on("agent_settled", () => { running = false; });

  return (ctx) => {
    const waitForIdle = async () => { while (deps.isCurrent() && !ctx.isIdle()) await sleep(POLL_MS); };
    const session = {
      get isStreaming() { return running && !ctx.isIdle(); },
      get isCompacting() { return !running && !ctx.isIdle(); },
      // The official API only says whether anything is queued.
      get pendingMessageCount() { return ctx.hasPendingMessages() ? 1 : 0; },
      get model() { return ctx.model; },
      get thinkingLevel() { return ctx.thinkingLevel; },
      get sessionManager() { return ctx.sessionManager; },
      getContextUsage: () => ctx.getContextUsage(),
      getSessionStats: () => sessionStats(ctx.sessionManager),
      abort: async () => { ctx.abort(); },
      async prompt(text: string): Promise<void> {
        // Busy without a run is compaction: Pi refuses text then, and nobody would be told.
        while (deps.isCurrent() && !running && !ctx.isIdle()) await sleep(POLL_MS);
        if (!deps.isCurrent()) return;
        const before = runs;
        const queued = running;
        // `deliverAs` only matters while a run is active, where the message joins it.
        pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: true });
        if (queued) return;
        // Never send twice: without a run this reports instead of throwing, which would be retried.
        for (let idleMs = 0; deps.isCurrent() && runs === before; await sleep(POLL_MS)) {
          if (!ctx.isIdle()) continue;
          if (idleMs >= (deps.startWaitMs ?? START_WAIT_MS)) { deps.onUnconfirmed(); return; }
          idleMs += POLL_MS;
        }
        await waitForIdle();
      },
      extensionRunner: {
        getUIContext: () => ctx.ui,
        getCommand: () => undefined,
        // Fresh objects each time: callers replace `ui` on them, and `ctx` itself is Pi's.
        createContext: () => Object.create(ctx) as ExtensionContext,
        createCommandContext: () => Object.assign(Object.create(ctx) as ExtensionContext, { waitForIdle }),
      },
    };
    return session as unknown as CapturedAgentSession;
  };
}

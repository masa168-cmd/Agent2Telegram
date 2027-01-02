// What this plugin keeps in $.state. Claude Code only accepts keys declared here (plugin.json names this file).

/** A final answer on its way to Telegram. */
export type Answer = { answer: string; isAborted: boolean; at: number }

declare module 'claude-code' {
  interface PluginState {
    agent2telegram: {
      held: { prompts: string[]; answers: Answer[]; taken: number; turn?: string } | null
    }
  }
}

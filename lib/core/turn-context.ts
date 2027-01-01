import { AsyncLocalStorage } from "node:async_hooks";
import type { TelegramTurn } from "./types.ts";

const telegramTurnStorage = new AsyncLocalStorage<TelegramTurn | undefined>();

export function getCurrentTelegramTurn(): TelegramTurn | undefined {
  return telegramTurnStorage.getStore();
}

export function runWithTelegramTurn<T>(turn: TelegramTurn, run: () => T): T {
  return telegramTurnStorage.run(turn, run);
}

/** For work that a Telegram command sets off but that is not part of it, such as the next session. */
export function runOutsideTelegramTurn<T>(run: () => T): T {
  return telegramTurnStorage.run(undefined, run);
}

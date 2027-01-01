import { describe, expect, it } from "vitest";
import { formatTelegramStatusLine, TELEGRAM_STATUS_KEY } from "../status.ts";
import type { StatusLineTheme } from "../status.ts";

const theme: StatusLineTheme = {
  fg: (token, text) => `[${token}]${text}[/${token}]`,
};

describe("formatTelegramStatusLine", () => {
  it("shows the version gate refusal over every other state", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      error: "boom",
      unsupported: "Unsupported OMP version 18.13.0; requires 18.12.x",
      limited: "终端菜单不可用",
    });
    expect(result).toContain("Unsupported OMP version 18.13.0");
    expect(result).not.toContain("boom");
    expect(result).not.toContain("终端菜单不可用");
  });

  it("adds what this host cannot do after the normal state", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      connected: true,
      current: true,
      limited: "终端菜单不可用：此 Pi 缺少接口 TUI.setFocus",
    });
    expect(result).toContain("connected(current)");
    expect(result).toContain("[warning]终端菜单不可用：此 Pi 缺少接口 TUI.setFocus[/warning]");
  });

  it("shows error state", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      error: "timeout",
    });
    expect(result).toContain("timeout");
    expect(result).toContain("[error]");
  });

  it("shows 'not configured' without bot token", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: false,
      pollingActive: false,
      paired: false,
    });
    expect(result).toContain("not configured");
  });

  it("shows 'disconnected' when not polling", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: false,
      paired: false,
    });
    expect(result).toContain("disconnected");
  });

  it("shows 'connected' for a paired standby instance", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: false,
      paired: true,
      connected: true,
      current: false,
      botUsername: "mybot",
    });
    expect(result).toContain("connected");
    expect(result).not.toContain("connected(current)");
    expect(result).toContain("@mybot");
    expect(result).toContain("[success]");
  });

  it("shows 'connected(current)' for the current paired instance", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      connected: true,
      current: true,
      processing: false,
      botUsername: "mybot",
    });
    expect(result).toContain("connected(current)");
    expect(result).toContain("@mybot");
    expect(result).toContain("[success]");
  });

  it("says the user ID is not set when no user is allowed", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: false,
    });
    expect(result).toContain("user ID not set (a2t setup)");
  });

  it("shows 'active' when a non-current instance is processing", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      connected: true,
      current: false,
      processing: true,
    });
    expect(result).toContain("active");
    expect(result).not.toContain("active(current)");
    expect(result).toContain("[warning]");
  });

  it("shows 'active(current)' when the current instance is processing", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      connected: true,
      current: true,
      processing: true,
    });
    expect(result).toContain("active(current)");
    expect(result).toContain("[warning]");
  });

  it("shows 'connected' when idle", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      processing: false,
    });
    expect(result).toContain("connected");
    expect(result).toContain("[success]");
  });

  it("includes bot username when provided", () => {
    const result = formatTelegramStatusLine(theme, {
      hasBotToken: true,
      pollingActive: true,
      paired: true,
      botUsername: "mybot",
    });
    expect(result).toContain("@mybot");
  });
});

describe("TELEGRAM_STATUS_KEY", () => {
  it("is 'telegram-plus'", () => {
    expect(TELEGRAM_STATUS_KEY).toBe("telegram-plus");
  });
});
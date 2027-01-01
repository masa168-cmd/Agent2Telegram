/**
 * Adapter P1: pi's built-in list selectors, read from their own fields
 * (§4.1.4). The generic `filteredRows` guess produces JSON labels and wrong
 * titles here, so each known component is described exactly instead.
 *
 * pi does not minify, so the constructor name is a stable identity, and TS
 * `private` only exists at compile time: the lists, cursors and current
 * markers are plain properties we can read (pi 1.4.0
 * `packages/coding-agent/src/modes/interactive/components/`).
 */
import { stripAnsi } from "../../../core/ansi.ts";
import type { DialogAdapter, DialogItem, DialogModel } from "../model.ts";
import { constructorName, moveCursor, resolveRowKey, rowKey, selectRow } from "./utils.ts";

type HostRecord = Record<string, unknown>;

const readNumber = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const asRecord = (value: unknown): HostRecord => (typeof value === "object" && value !== null ? (value as HostRecord) : {});

/** `/fork` keeps whole messages; Telegram labels stay one readable line. */
const MESSAGE_LABEL_MAX = 60;

/** One known pi selector: how to reach its rows and how to present them. */
type PiListSpec = {
  items(component: HostRecord): unknown[];
  label(item: HostRecord, component?: HostRecord): string;
  /** The row the host itself marks as its current value. */
  current?(component: HostRecord, item: HostRecord): boolean;
  /** Multi-select checkbox state. */
  checked?(item: HostRecord): boolean;
  title(component: HostRecord): string;
  multi?: boolean;
  /** Terminal cursor when it lives on an inner list rather than the component. */
  cursor?(component: HostRecord): number;
  /** The host saves the focused row as its default on ctrl+s (`/model`, `/thinking`). */
  saveDefault?: boolean;
};

/** Footer toggle key for "tap saves as default"; short to fit the 64-byte callback. */
const SAVE_DEFAULT_KEY = "dflt";
const DEFAULT_MARK = " (默认)";
/** Per open dialog: whether a tap on a row saves it as the default (off when the dialog opens). */
const saveDefaultMode = new WeakMap<object, boolean>();

/** `/thinking` keeps its rows on an inner pi-tui `SelectList`. */
const thinkingList = (c: HostRecord): HostRecord => asRecord(c.selectList);

const messageLabel = (item: HostRecord): string => {
  const oneLine = text(item.text).replace(/\n/g, " ").trim();
  return oneLine.length > MESSAGE_LABEL_MAX ? `${oneLine.slice(0, MESSAGE_LABEL_MAX)}…` : oneLine;
};

const PI_LIST_SPECS: Record<string, PiListSpec> = {
  // `/model`: `filteredModels` rows are `{ provider, id, model }`. ctrl+s saves the
  // focused row as the default model; `defaultModel` marks the saved one.
  ModelSelectorComponent: {
    items: (c) => (Array.isArray(c.filteredModels) ? (c.filteredModels as unknown[]) : []),
    label: (item, c) => {
      const saved = asRecord(c?.defaultModel);
      const isDefault = saved.provider !== undefined && saved.provider === item.provider && saved.id === item.id;
      return `${text(item.provider)}/${text(item.id)}${isDefault ? DEFAULT_MARK : ""}`;
    },
    current: (c, item) => {
      const current = asRecord(c.currentModel);
      return current.provider !== undefined
        && current.provider === item.provider
        && current.id === item.id;
    },
    title: () => "Select model",
    saveDefault: true,
  },
  // `/thinking`: rows `{ value, label: "✓ high" | "  high", description }` on the inner
  // SelectList; the description ends in "· default" for the saved level. ctrl+s saves.
  ThinkingSelectorComponent: {
    items: (c) => {
      const list = thinkingList(c);
      return Array.isArray(list.filteredItems) ? (list.filteredItems as unknown[]) : [];
    },
    label: (item) => `${text(item.value)}${text(item.description).endsWith("· default") ? DEFAULT_MARK : ""}`,
    current: (_c, item) => text(item.label).startsWith("✓"),
    cursor: (c) => readNumber(thinkingList(c).selectedIndex),
    title: () => "Thinking level",
    saveDefault: true,
  },
  // `/scoped-models`: Enter toggles the row, ctrl+s persists, so it is a
  // multi-select on Telegram; `enabled` is the checkbox.
  ScopedModelsSelectorComponent: {
    items: (c) => (Array.isArray(c.filteredItems) ? (c.filteredItems as unknown[]) : []),
    label: (item) => text(item.fullId),
    checked: (item) => item.enabled === true,
    title: () => "Model Configuration",
    multi: true,
  },
  // `/login` and `/logout`: one provider list with two titles.
  OAuthSelectorComponent: {
    items: (c) => (Array.isArray(c.filteredProviders) ? (c.filteredProviders as unknown[]) : []),
    label: (item) => text(item.name),
    title: (c) => (c.mode === "login" ? "Select provider to configure" : "Select provider to logout"),
  },
  // `/trust`: the saved decision marks the current row.
  TrustSelectorComponent: {
    items: (c) => (Array.isArray(c.trustOptions) ? (c.trustOptions as unknown[]) : []),
    label: (item) => text(item.label),
    current: (c, item) => {
      const saved = asRecord(c.savedDecision);
      return item.trusted !== undefined && saved.decision === item.trusted && saved.path === item.savedPath;
    },
    title: () => "Project trust",
  },
  // `/fork` and `/clone`: the focus owner is the inner `UserMessageList`
  // (`UserMessageSelectorComponent.getMessageList()`).
  UserMessageList: {
    items: (c) => (Array.isArray(c.messages) ? (c.messages as unknown[]) : []),
    label: messageLabel,
    title: () => "Select message",
  },
};

const specFor = (component: object): PiListSpec | undefined => PI_LIST_SPECS[constructorName(component)];

/** Live rows plus the terminal cursor, or undefined once the shape is gone. */
function rowsOf(component: object, spec: PiListSpec): { raw: HostRecord[]; labels: string[]; cursor: number } | undefined {
  const record = component as HostRecord;
  const items = spec.items(record);
  if (!Array.isArray(items)) return undefined;
  const raw = items.map(asRecord);
  const cursor = spec.cursor ? spec.cursor(record) : readNumber(record.selectedIndex);
  return { raw, labels: raw.map((item) => spec.label(item, record)), cursor };
}

export const piListAdapter: DialogAdapter = {
  id: "pi-list",

  detect(component, ctx) {
    if (ctx.host !== "pi") return false;
    const spec = specFor(component);
    return spec !== undefined && Array.isArray(spec.items(component as HostRecord));
  },

  read(component, ctx): DialogModel {
    const spec = specFor(component);
    const rows = spec ? rowsOf(component, spec) : undefined;
    if (!spec || !rows) {
      return { kind: "unsupported", what: "pi-list: component shape is gone" };
    }
    const items: DialogItem[] = rows.raw.map((item, index) => ({
      key: rowKey(index, rows.labels[index]),
      label: rows.labels[index],
      focused: index === rows.cursor,
      ...(spec.current ? { current: spec.current(component as HostRecord, item) } : {}),
      ...(spec.multi && spec.checked ? { checked: spec.checked(item) } : {}),
    }));
    // The title stays fixed so toggling the mode keeps the current page; the button says the state.
    const saving = saveDefaultMode.get(component) === true;
    return {
      kind: "select",
      title: spec.title(component as HostRecord),
      items,
      total: items.length,
      ...(spec.multi ? { multi: true } : {}),
      ...(spec.saveDefault
        ? { extraActions: [{ label: saving ? "⭐ 设为默认：开（点选即保存）" : "⭐ 设为默认：关", key: SAVE_DEFAULT_KEY }] }
        : {}),
    };
  },

  act(component, action, ctx) {
    const spec = specFor(component);
    if (!spec) return false;
    if (action.type === "cancel") return ctx.sendKey("esc");

    if (action.type === "key") {
      // Only the advertised footer toggle; it changes no host state, just how the next tap acts.
      if (!spec.saveDefault || action.name !== SAVE_DEFAULT_KEY) return false;
      saveDefaultMode.set(component, saveDefaultMode.get(component) !== true);
      return true;
    }

    const multi = spec.multi === true;
    if (action.type === "submit") {
      // Scoped models: ctrl+s persists (the host's `app.models.save`), then
      // esc closes the dialog the way the terminal user leaves it.
      if (!multi) return false;
      if (!ctx.sendKey("ctrl-s")) return false;
      ctx.sendKey("esc");
      return true;
    }
    if (action.type !== "choose" && action.type !== "toggle") return false;
    // Enter means "pick" on a single-select and "tick" on a multi-select;
    // sending the wrong action would flip a checkbox or close the dialog.
    if ((action.type === "toggle") !== multi) return false;

    const rows = rowsOf(component, spec);
    if (!rows) return false;
    const target = resolveRowKey(rows.labels, action.key);
    if (target === undefined) return false;
    // Save mode: move to the row without Enter, then ctrl+s, the host's own "set as default"
    // (`app.models.save` / `app.thinking.save`), which also applies it to this session.
    if (spec.saveDefault && saveDefaultMode.get(component) === true) {
      return moveCursor(ctx.sendKey, rows.cursor, target) && ctx.sendKey("ctrl-s");
    }
    return selectRow(ctx.sendKey, rows.cursor, target);
  },
};

/**
 * `/resume` (P3): `SessionSelectorComponent` delegates keys to its inner
 * `SessionList`, whose rows are `{ session, depth }` tree nodes. The table
 * specs above cover flat components with a top-level cursor, so this one
 * adapter is dedicated: rows live one level down, labels concatenate two
 * fields, and Tab toggles the folder scope (§4.1.4).
 */
const SESSION_LABEL_MAX = 50;

const sessionLabel = (session: HostRecord): string => {
  let base = text(session.name);
  if (base === "") {
    base = text(session.firstMessage).replace(/\n/g, " ");
    if (base.length > SESSION_LABEL_MAX) base = `${base.slice(0, SESSION_LABEL_MAX)}…`;
  }
  return `${base} · ${readNumber(session.messageCount)} msgs`;
};

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** `modified` as local `YYYY-MM-DD HH:mm`; empty when the host has no date. */
const sessionTime = (session: HostRecord): string => {
  const modified = session.modified;
  if (!(modified instanceof Date) || Number.isNaN(modified.getTime())) return "";
  return `${modified.getFullYear()}-${pad2(modified.getMonth() + 1)}-${pad2(modified.getDate())}`
    + ` ${pad2(modified.getHours())}:${pad2(modified.getMinutes())}`;
};

/** The inner `SessionList`, or undefined once the shape is gone. */
function sessionListOf(component: object): HostRecord | undefined {
  const list = asRecord((component as HostRecord).sessionList);
  return Array.isArray(list.filteredSessions) ? list : undefined;
}

/** Live rows: tree nodes flattened to their sessions, plus the terminal cursor. */
function sessionRows(list: HostRecord): { raw: HostRecord[]; labels: string[]; cursor: number } {
  const raw = (list.filteredSessions as unknown[]).map((node) => asRecord(asRecord(node).session));
  return { raw, labels: raw.map(sessionLabel), cursor: readNumber(list.selectedIndex) };
}

/** The list's own answer: the field behind it was renamed in Pi 1.5.0. */
function isCurrentSession(list: HostRecord, path: unknown): boolean {
  const check = list.isCurrentSessionPath;
  return typeof check === "function" && typeof path === "string"
    && (check as (path: string) => unknown).call(list, path) === true;
}

export const piSessionAdapter: DialogAdapter = {
  id: "pi-session",

  detect(component, ctx) {
    if (ctx.host !== "pi") return false;
    if (constructorName(component) !== "SessionSelectorComponent") return false;
    // Rename mode swaps a text input in front of the list; the select model
    // would offer rows the user cannot pick.
    return (component as HostRecord).mode !== "rename" && sessionListOf(component) !== undefined;
  },

  read(component, ctx): DialogModel {
    const record = component as HostRecord;
    const list = sessionListOf(record);
    if (!list) {
      return { kind: "unsupported", what: "pi-session: component shape is gone" };
    }
    const { raw, labels, cursor } = sessionRows(list);
    const items: DialogItem[] = raw.map((session, index) => ({
      key: rowKey(index, labels[index]),
      label: labels[index],
      description: sessionTime(session),
      current: isCurrentSession(list, session.path),
      focused: index === cursor,
    }));
    const all = record.scope === "all";
    return {
      kind: "select",
      title: all ? "Resume session (all)" : "Resume session (this folder)",
      items,
      total: items.length,
      extraActions: [{ label: all ? "This folder only" : "Show all", key: "tab" }],
    };
  },

  act(component, action, ctx) {
    const list = sessionListOf(component);
    if (!list) return false;
    if (action.type === "cancel") return ctx.sendKey("esc");
    // Tab is the only advertised key: it flips current-folder / all scopes.
    if (action.type === "key") return action.name === "tab" ? ctx.sendKey("tab") : false;
    if (action.type !== "choose") return false;
    const { labels, cursor } = sessionRows(list);
    const target = resolveRowKey(labels, action.key);
    if (target === undefined) return false;
    return selectRow(ctx.sendKey, cursor, target);
  },
};

/**
 * `/tree` (P4): `TreeSelectorComponent` delegates keys to its inner `TreeList`
 * (`filteredNodes` rows of `{ node, indent }`). Row text comes from the host's
 * own `getEntryDisplayText(node, false)` minus colors - the call is per entry,
 * not a screen read.
 */
const TREE_LABEL_MAX = 60;

/** The inner `TreeList`, or undefined once the shape is gone. */
function treeListOf(component: object): HostRecord | undefined {
  const list = asRecord((component as HostRecord).treeList);
  return Array.isArray(list.filteredNodes) ? list : undefined;
}

/** The host's own row text, one trimmed line; falls back to the entry type. */
function treeRowText(list: HostRecord, node: HostRecord): string {
  const display = list.getEntryDisplayText;
  if (typeof display === "function") {
    try {
      const raw = (display as (n: HostRecord, selected: boolean) => unknown).call(list, node, false);
      if (typeof raw === "string") {
        const oneLine = stripAnsi(raw).trim();
        return oneLine.length > TREE_LABEL_MAX ? `${oneLine.slice(0, TREE_LABEL_MAX)}…` : oneLine;
      }
    } catch {
      // Host text unavailable; the entry type still identifies the row.
    }
  }
  return text(asRecord(node.entry).type);
}

/** Live rows: the tree nodes, their indent-prefixed labels, plus the terminal cursor. */
function treeRows(list: HostRecord): { nodes: HostRecord[]; labels: string[]; cursor: number } {
  const rows = (list.filteredNodes as unknown[]).map(asRecord);
  const nodes = rows.map((row) => asRecord(row.node));
  const labels = rows.map((row, index) => {
    const indent = Math.min(readNumber(row.indent), 6);
    return "· ".repeat(indent) + treeRowText(list, nodes[index]);
  });
  return { nodes, labels, cursor: readNumber(list.selectedIndex) };
}

export const piTreeAdapter: DialogAdapter = {
  id: "pi-tree",

  detect(component, ctx) {
    if (ctx.host !== "pi") return false;
    if (constructorName(component) !== "TreeSelectorComponent") return false;
    // Renaming swaps a text input in front of the list; it owns the keys then.
    const labelInput = (component as HostRecord).labelInput;
    if (labelInput !== null && labelInput !== undefined) return false;
    return treeListOf(component) !== undefined;
  },

  read(component, ctx): DialogModel {
    const list = treeListOf(component);
    if (!list) {
      return { kind: "unsupported", what: "pi-tree: component shape is gone" };
    }
    const { nodes, labels, cursor } = treeRows(list);
    const leafId = typeof list.currentLeafId === "string" ? list.currentLeafId : "";
    const items: DialogItem[] = nodes.map((node, index) => ({
      key: rowKey(index, labels[index]),
      label: labels[index],
      current: leafId !== "" && text(asRecord(node.entry).id) === leafId,
      focused: index === cursor,
    }));
    return { kind: "select", title: "Session tree", items, total: items.length };
  },

  act(component, action, ctx) {
    const list = treeListOf(component);
    if (!list) return false;
    if (action.type === "cancel") return ctx.sendKey("esc");
    if (action.type !== "choose") return false;
    const { labels, cursor } = treeRows(list);
    const target = resolveRowKey(labels, action.key);
    if (target === undefined) return false;
    return selectRow(ctx.sendKey, cursor, target);
  },
};

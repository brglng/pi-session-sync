/// <reference types="node" />
/// <reference path="./vitest-shim.d.ts" />

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import extension, { SYNC_LOG_INFO_WINDOW, SYNC_LOG_WIDGET_KEY } from "../src/index.ts";

const colors: Record<string, number> = { dim: 90, warning: 33, error: 31, accent: 36 };
const theme = { fg: (color: string, text: string) => `\x1b[${colors[color]}m${text}\x1b[0m` };

async function withSyncHost(
  test: (host: Awaited<ReturnType<typeof createHost>>) => Promise<void>,
  mode?: ExtensionCommandContext["mode"],
): Promise<void> {
  const root = await mkdtemp(join(await realpath("/tmp"), "pi-session-sync-widget-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    await test(await createHost(root, mode));
  } finally {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    await rm(root, { recursive: true, force: true });
  }
}

async function createHost(root: string, mode?: ExtensionCommandContext["mode"]) {
  const agentDir = join(root, "agent");
  const sessionsRoot = join(root, "sessions");
  const targetDir = join(root, "target");
  const cwd = join(root, "project");
  const configFile = join(agentDir, "extensions", "pi-session-sync", "config.json");
  await mkdir(join(agentDir, "extensions", "pi-session-sync"), { recursive: true });
  await mkdir(sessionsRoot);
  await mkdir(join(targetDir, "sessions"), { recursive: true });
  await writeFile(configFile, JSON.stringify({ targetDir }));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;

  type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const commands = new Map<string, CommandHandler>();
  extension({
    on() {},
    registerCommand(name: string, command: { handler: CommandHandler }) {
      commands.set(name, command.handler);
    },
  } as unknown as ExtensionAPI);
  const tui = { terminal: { rows: 36 }, requestRender() {} };
  const notifications: Array<{ message: string; type: string | undefined }> = [];
  const widgetCalls: Array<{ key: string; component: Component | undefined }> = [];
  let overlay: { component: Component; options: unknown } | undefined;
  let onWidget: (() => void) | undefined;
  const ctx = {
    cwd,
    mode,
    waitForIdle: async () => {},
    sessionManager: { getSessionDir: () => sessionsRoot, usesDefaultSessionDir: () => false },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget(key: string, factory?: (tui: unknown, theme: unknown) => Component) {
        widgetCalls.push({ key, component: factory?.(tui, theme) });
        if (factory) onWidget?.();
      },
      custom(
        factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Component,
        options: unknown,
      ) {
        return new Promise<void>((done) => {
          overlay = { component: factory(tui, theme, {}, done), options };
        });
      },
    },
  };
  const run = (command = "session-sync") => {
    const handler = commands.get(command);
    if (!handler) throw new Error(`Missing command: ${command}`);
    return handler("", ctx as unknown as ExtensionCommandContext);
  };
  return {
    ctx,
    cwd,
    sessionsRoot,
    targetDir,
    configFile,
    notifications,
    widgetCalls,
    tui,
    run,
    get overlay() {
      return overlay;
    },
    set onWidget(callback: (() => void) | undefined) {
      onWidget = callback;
    },
  };
}

describe("realtime sync log widget", () => {
  it("renders the latest five info rows before diagnostics with no redundant notifications", async () => {
    await withSyncHost(async ({ sessionsRoot, cwd, run, notifications, widgetCalls }) => {
      for (const name of ["a.jsonl", "b.jsonl", "c.jsonl", "d.jsonl"]) {
        await writeFile(
          join(sessionsRoot, name),
          `${JSON.stringify({ type: "session", id: name, cwd })}\n`,
        );
      }
      await writeFile(join(sessionsRoot, "notes.txt"), "unknown\n");
      await run();
      expect(notifications).toEqual([]);
      expect(widgetCalls[0]?.component).toBeUndefined();
      expect(widgetCalls.every((call) => call.key === SYNC_LOG_WIDGET_KEY)).toBe(true);
      expect(widgetCalls.length).toBeGreaterThan(SYNC_LOG_INFO_WINDOW + 1);
      const lines = widgetCalls.at(-1)?.component?.render(240) ?? [];
      expect(
        lines.slice(0, SYNC_LOG_INFO_WINDOW).every((line) => line.startsWith("\x1b[90m")),
      ).toBe(true);
      expect(lines.filter((line) => line.startsWith("\x1b[90m")).length).toBe(SYNC_LOG_INFO_WINDOW);
      expect(
        lines
          .slice(SYNC_LOG_INFO_WINDOW)
          .some((line) => line.startsWith("\x1b[33m") && line.includes("notes.txt")),
      ).toBe(true);
    });
  });

  it("bounds physical rows on resize, retains the fatal error, and exposes all diagnostics in the overlay", async () => {
    await withSyncHost(async (host) => {
      const { configFile, targetDir, sessionsRoot, tui, run, notifications, widgetCalls } = host;
      const longKey = `start-${"界".repeat(80)}\x1b[2J\t-END-OF-LONG-KEY`;
      const keys = [longKey, ...Array.from({ length: 25 }, (_, i) => `unknown-key-${i}!`)];
      await writeFile(
        configFile,
        JSON.stringify({ targetDir, ...Object.fromEntries(keys.map((key) => [key, true])) }),
      );
      await writeFile(join(sessionsRoot, "broken.json"), "{\n");
      let busyRun: Promise<void> | undefined;
      host.onWidget = () => {
        host.onWidget = undefined;
        busyRun = run();
      };
      await run();
      await busyRun;
      expect(notifications).toEqual([]);
      expect(widgetCalls.filter((call) => call.component === undefined).length).toBe(1);
      expect(widgetCalls.every((call) => call.key === SYNC_LOG_WIDGET_KEY)).toBe(true);
      const widget = widgetCalls.at(-1)?.component;
      if (!widget) throw new Error("Missing sync widget");
      for (const [rows, width, budget] of [
        [60, 35, 12],
        [9, 24, 3],
        [3, 1, 1],
        [2, 1, 0],
      ] as const) {
        tui.terminal.rows = rows;
        const preview = widget.render(width);
        expect(preview.length).toBe(budget);
        expect(preview.every((line) => visibleWidth(line) <= width && !/[\n\r\t]/.test(line))).toBe(
          true,
        );
        if (budget > 2) expect(preview[0]?.startsWith("\x1b[90m")).toBe(true);
        if (budget > 0) expect(preview.some((line) => line.startsWith("\x1b[31m"))).toBe(true);
        if (budget > 1)
          expect(preview.some((line) => line.includes("/session-sync-log"))).toBe(true);
      }

      // Page through the actual overlay opened by the registered command.
      tui.terminal.rows = 5;
      const viewing = run("session-sync-log");
      if (!host.overlay) throw new Error("Missing log overlay");
      const { component, options } = host.overlay;
      expect(options).toEqual({ overlay: true, overlayOptions: { width: "90%" } });
      const narrow = component.render(1);
      expect(narrow.every((line) => visibleWidth(line) <= 1)).toBe(true);
      const fullLog: string[] = [];
      for (let i = 0; i < 70; i++) {
        const page = component.render(28);
        expect(page.length <= tui.terminal.rows).toBe(true);
        expect(page.every((line) => visibleWidth(line) <= 28 && !line.includes("\x1b[2J"))).toBe(
          true,
        );
        fullLog.push(...page.slice(1).map(stripTerminalSequences));
        component.handleInput?.("\x1b[6~");
      }
      const text = fullLog.join("");
      for (const key of keys.slice(1)) expect(text).toContain(key);
      expect(text).toContain(`start-${"界".repeat(80)}\\u{1b}[2J\\u{9}-END-OF-LONG-KEY`);
      expect(text).toContain("synchronization already in progress");
      expect(text).toContain("broken.json");
      component.handleInput?.("\x1b");
      await viewing;

      // A new accepted run replaces the retained diagnostics, even on early failure.
      host.ctx.waitForIdle = async () => {
        throw new Error("idle-timed-out");
      };
      await run();
      tui.terminal.rows = 36;
      expect(widgetCalls.at(-1)?.component?.render(100).map(stripTerminalSequences)).toEqual([
        "pi-session-sync: could not wait for Pi to become idle",
        "idle-timed-out",
      ]);
      const reopened = run("session-sync-log");
      const newViewer = host.overlay?.component;
      expect(newViewer?.render(100).map(stripTerminalSequences).slice(1)).toEqual([
        "error: pi-session-sync: could not wait for Pi to become idle",
        "idle-timed-out",
      ]);
      newViewer?.handleInput?.("\x1b");
      await reopened;
      expect(notifications).toEqual([]);
    }, "tui");
  });

  it("uses realtime notifications on RPC even when setWidget exists", async () => {
    await withSyncHost(async ({ ctx, run, notifications, widgetCalls }) => {
      ctx.waitForIdle = async () => {
        throw new Error("idle-timed-out");
      };
      await run();
      expect(widgetCalls).toEqual([]);
      expect(notifications).toEqual([
        {
          message: "pi-session-sync: could not wait for Pi to become idle\nidle-timed-out",
          type: "error",
        },
      ]);
    }, "rpc");
  });
});

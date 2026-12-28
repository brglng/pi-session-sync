/// <reference types="node" />
/// <reference path="./vitest-shim.d.ts" />

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionWidgetOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import extension, {
  createSyncUiLog,
  SYNC_LOG_INFO_WINDOW,
  SYNC_LOG_WIDGET_KEY,
  SYNC_LOG_WIDGET_PLACEMENT,
} from "../src/index.ts";

const colors: Record<string, number> = {
  dim: 90,
  warning: 33,
  error: 31,
  accent: 36,
  border: 37,
};
const minimalTheme = {
  fg: (color: string, text: string) => `\x1b[${colors[color]}m${text}\x1b[0m`,
};
const fullTheme = {
  ...minimalTheme,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};

async function withSyncHost(
  test: (host: Awaited<ReturnType<typeof createHost>>) => Promise<void>,
  mode?: ExtensionCommandContext["mode"],
  theme: typeof minimalTheme = minimalTheme,
): Promise<void> {
  const root = await mkdtemp(join(await realpath("/tmp"), "pi-session-sync-widget-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    await test(await createHost(root, mode, theme));
  } finally {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    await rm(root, { recursive: true, force: true });
  }
}

interface RegisteredCommandMock {
  description?: string;
  getArgumentCompletions?: (
    argumentPrefix: string,
  ) => Array<{ value: string; label: string; description?: string }> | null;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

async function createHost(
  root: string,
  mode?: ExtensionCommandContext["mode"],
  theme: typeof minimalTheme = minimalTheme,
) {
  const agentDir = join(root, "agent");
  const sessionsRoot = join(root, "sessions");
  const targetDir = join(root, "target");
  const cwd = join(root, "project");
  const configFile = join(agentDir, "extensions", "pi-session-sync", "config.json");
  await mkdir(join(agentDir, "extensions", "pi-session-sync"), { recursive: true });
  await mkdir(join(agentDir, "missions"), { recursive: true });
  await mkdir(sessionsRoot);
  await mkdir(join(targetDir, "sessions"), { recursive: true });
  await writeFile(configFile, JSON.stringify({ targetDir }));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;

  const commands = new Map<string, RegisteredCommandMock>();
  extension({
    on() {},
    registerCommand(name: string, command: RegisteredCommandMock) {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI);
  const tui = { terminal: { rows: 36 }, requestRender() {} };
  const notifications: Array<{ message: string; type: string | undefined }> = [];
  const widgetCalls: Array<{
    key: string;
    component: Component | undefined;
    options: ExtensionWidgetOptions | undefined;
  }> = [];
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
      setWidget(
        key: string,
        factory?: (tui: unknown, theme: unknown) => Component,
        options?: ExtensionWidgetOptions,
      ) {
        widgetCalls.push({ key, component: factory?.(tui, theme), options });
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
  const run = (args = "") => {
    const command = commands.get("session-sync");
    if (!command) throw new Error("Missing command: session-sync");
    return command.handler(args, ctx as unknown as ExtensionCommandContext);
  };
  return {
    commands,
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

function overlayMaxRows(termRows: number): number {
  const availHeight = Math.max(1, termRows - 2);
  return Math.max(1, Math.min(Math.floor((termRows * 80) / 100), availHeight));
}

describe("realtime sync log widget", () => {
  it("renders up to 10 info rows above the editor, hides warnings with a hint, and emits no redundant notifications", async () => {
    expect(SYNC_LOG_INFO_WINDOW).toBe(10);
    expect(SYNC_LOG_WIDGET_PLACEMENT).toBe("aboveEditor");
    await withSyncHost(async ({ commands, sessionsRoot, cwd, run, notifications, widgetCalls }) => {
      expect([...commands.keys()]).toEqual(["session-sync"]);
      expect(commands.has("session-sync-log")).toBe(false);
      for (const name of ["a.jsonl", "b.jsonl", "c.jsonl", "d.jsonl", "e.jsonl"]) {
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
      const renderedCalls = widgetCalls.filter((call) => call.component !== undefined);
      expect(renderedCalls.length).toBeGreaterThan(SYNC_LOG_INFO_WINDOW);
      expect(
        renderedCalls.every((call) => call.options?.placement === SYNC_LOG_WIDGET_PLACEMENT),
      ).toBe(true);
      const lines = widgetCalls.at(-1)?.component?.render(240) ?? [];
      // 10 info lines + 1 dim hint line; warnings are never rendered in the widget.
      expect(lines.length).toBe(SYNC_LOG_INFO_WINDOW + 1);
      expect(lines.every((line) => line.startsWith("\x1b[90m"))).toBe(true);
      expect(lines.some((line) => line.startsWith("\x1b[33m"))).toBe(false);
      expect(lines.some((line) => line.includes("notes.txt"))).toBe(false);
      expect(stripTerminalSequences(lines.at(-1) ?? "")).toBe("/session-sync log — 1 warning");
    });
  });

  it("bounds physical rows above the editor, hides warnings, and prioritizes errors", () => {
    const tui = { terminal: { rows: 60 }, requestRender() {} };
    let latestWidget: Component | undefined;
    let latestPlacement: ExtensionWidgetOptions | undefined;
    const ui = {
      notify() {},
      setWidget(
        _key: string,
        factory?: (tui: unknown, theme: unknown) => Component,
        options?: ExtensionWidgetOptions,
      ) {
        latestWidget = factory?.(tui, fullTheme);
        latestPlacement = options;
      },
    } as unknown as ExtensionCommandContext["ui"];

    const log = createSyncUiLog(ui, "tui");
    for (let i = 0; i < 15; i++) log.notify(`info-${i}`, "info");
    for (let i = 0; i < 3; i++) log.notify(`warn-${i}`, "warning");
    for (let i = 0; i < 15; i++) {
      log.notify(`error-${i}-${"x".repeat(i === 14 ? 40 : 4)}`, "error");
    }

    expect(latestPlacement).toEqual({ placement: "aboveEditor" });
    if (!latestWidget) throw new Error("Missing sync widget");
    // At 60 rows (budget = 20): 4 latest info lines + all 15 error lines + 1 hint.
    const tall = latestWidget.render(120);
    expect(tall.length).toBe(20);
    expect(tall.slice(0, 4).map(stripTerminalSequences)).toEqual([
      "info-11",
      "info-12",
      "info-13",
      "info-14",
    ]);
    expect(tall.slice(0, 4).every((line) => line.startsWith("\x1b[90m"))).toBe(true);
    expect(tall.slice(4, 19).every((line) => line.startsWith("\x1b[31m"))).toBe(true);
    expect(tall.slice(4, 19).map(stripTerminalSequences)[0]).toBe("error-0-xxxx");
    expect(tall.slice(4, 19).map(stripTerminalSequences)[14]).toBe(`error-14-${"x".repeat(40)}`);
    expect(tall.some((line) => line.startsWith("\x1b[33m"))).toBe(false);
    expect(stripTerminalSequences(tall[19] ?? "")).toBe("/session-sync log — 3 warnings");

    // At 24 rows (budget = 8): capped strictly to 8 rows so the editor is not pushed down.
    tui.terminal.rows = 24;
    const compact = latestWidget.render(120);
    expect(compact.length).toBe(8);
    expect(compact.slice(0, 7).every((line) => line.startsWith("\x1b[31m"))).toBe(true);
    expect(compact.slice(0, 7).map(stripTerminalSequences)[0]).toBe("error-8-xxxx");
    expect(compact.slice(0, 7).map(stripTerminalSequences)[6]).toBe(`error-14-${"x".repeat(40)}`);
    expect(stripTerminalSequences(compact[7] ?? "")).toBe(
      "/session-sync log — 8 more errors, 3 warnings",
    );

    const narrow = latestWidget.render(24);
    expect(narrow.length).toBe(8);
    expect(narrow.every((line) => visibleWidth(line) <= 24)).toBe(true);
    expect(stripTerminalSequences(narrow[7] ?? "")).toContain("/session-sync log");

    // Tiny terminals stay bounded without overflowing width or rows.
    for (const [rows, width, budget] of [
      [9, 32, 3],
      [3, 40, 1],
      [3, 1, 1],
      [2, 40, 0],
    ] as const) {
      tui.terminal.rows = rows;
      const preview = latestWidget.render(width);
      expect(preview.length).toBe(budget);
      expect(preview.every((line) => visibleWidth(line) <= width)).toBe(true);
      if (budget > 0) expect(preview.some((line) => line.startsWith("\x1b[31m"))).toBe(true);
    }

    // Truncated error without warnings still emits the full-diagnostics hint.
    tui.terminal.rows = 36;
    log.reset();
    log.notify(`fatal-${"y".repeat(60)}`, "error");
    if (!latestWidget) throw new Error("Missing sync widget after reset");
    expect(latestWidget.render(100).map(stripTerminalSequences)).toEqual([
      `fatal-${"y".repeat(60)}`,
    ]);
    expect(latestWidget.render(30).map(stripTerminalSequences)).toEqual([
      `fatal-${"y".repeat(23)}…`,
      "/session-sync log — full diag…",
    ]);
  });

  it("supports /session-sync log command, completions, usage warning, busy preservation, and bordered modal overlay", async () => {
    await withSyncHost(
      async (host) => {
        const { commands, configFile, targetDir, sessionsRoot, tui, run, notifications } = host;
        const command = commands.get("session-sync");
        expect(command?.getArgumentCompletions?.("")).toEqual([
          {
            value: "log",
            label: "log",
            description: "View warnings and errors from the latest session sync",
          },
        ]);
        expect(command?.getArgumentCompletions?.("lo")).toEqual([
          {
            value: "log",
            label: "log",
            description: "View warnings and errors from the latest session sync",
          },
        ]);
        expect(command?.getArgumentCompletions?.("unknown")).toBeNull();
        expect(command?.getArgumentCompletions?.("log extra")).toBeNull();

        // Unknown arguments show updated usage without touching logs.
        await run("bogus");
        expect(notifications).toEqual([{ message: "Usage: /session-sync [log]", type: "warning" }]);
        notifications.length = 0;

        // Opening /session-sync log before any sync renders an empty compact modal.
        tui.terminal.rows = 30;
        const emptyViewing = run("log");
        const emptyOverlay = host.overlay;
        if (!emptyOverlay) throw new Error("Missing empty log overlay");
        expect(emptyOverlay.options).toEqual({
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "80%",
            maxHeight: "80%",
            margin: { top: 1, bottom: 1, left: 2, right: 2 },
          },
        });
        const emptyLines = emptyOverlay.component.render(64);
        // Short empty log shrinks to fit instead of expanding to 24 rows.
        expect(emptyLines.length < 10).toBe(true);
        expect(emptyLines.every((line) => visibleWidth(line) === 64)).toBe(true);
        const strippedEmpty = emptyLines.map(stripTerminalSequences);
        expect(strippedEmpty[0]?.startsWith("╭─ Sync Diagnostics")).toBe(true);
        expect(strippedEmpty[0]?.includes("0 issues")).toBe(true);
        expect(strippedEmpty[0]?.endsWith("─╮")).toBe(true);
        expect(
          strippedEmpty.some((line) => line.includes("No diagnostics from the latest sync.")),
        ).toBe(true);
        expect(strippedEmpty.some((line) => line.includes("0/0"))).toBe(true);
        expect(strippedEmpty.at(-1)).toBe(`╰${"─".repeat(62)}╯`);
        emptyOverlay.component.handleInput?.("q");
        await emptyViewing;

        // Trigger a sync with many warnings (including CJK & control chars), a busy
        // rejection, and a fatal JSON parse error.
        const longKey = `start-${"界".repeat(80)}\x1b[2J\t-END-OF-LONG-KEY`;
        const keys = [longKey, ...Array.from({ length: 25 }, (_, i) => `unknown-key-${i}!`)];
        await writeFile(
          configFile,
          JSON.stringify({ targetDir, ...Object.fromEntries(keys.map((key) => [key, true])) }),
        );
        await writeFile(join(sessionsRoot, "broken.json"), "{\n");
        let busyRun: Promise<void> | undefined;
        let midSyncLog: Promise<void> | undefined;
        host.onWidget = () => {
          host.onWidget = undefined;
          busyRun = run();
          midSyncLog = run("log");
          const midOverlay = host.overlay?.component;
          if (!midOverlay) throw new Error("Missing mid-sync log overlay");
          const midPlain = midOverlay.render(80).map(stripTerminalSequences);
          expect(midPlain[0]).toContain("Sync Diagnostics");
          expect(
            midPlain.some((line) => line.includes("synchronization already in progress")),
          ).toBe(true);
          midOverlay.handleInput?.("\x1b");
        };
        await run();
        await busyRun;
        await midSyncLog;
        expect(notifications).toEqual([]);
        expect(host.widgetCalls.filter((call) => call.component === undefined).length).toBe(1);
        const widget = host.widgetCalls.at(-1)?.component;
        if (!widget) throw new Error("Missing sync widget");
        const widgetPreview = widget.render(50);
        expect(
          widgetPreview.every((line) => visibleWidth(line) <= 50 && !/[\n\r\t]/.test(line)),
        ).toBe(true);
        expect(widgetPreview.some((line) => line.startsWith("\x1b[33m"))).toBe(false);
        expect(widgetPreview.some((line) => line.startsWith("\x1b[31m"))).toBe(true);
        expect(widgetPreview.at(-1)).toContain("/session-sync log —");

        // Verify bordered modal across multiple terminal dimensions and scroll keys.
        const viewing = run("log");
        if (!host.overlay) throw new Error("Missing log overlay");
        const { component, options } = host.overlay;
        expect(options).toEqual({
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "80%",
            maxHeight: "80%",
            margin: { top: 1, bottom: 1, left: 2, right: 2 },
          },
        });

        // Tiny widths and heights fall back cleanly without crashing or overflowing.
        for (const [rows, width] of [
          [1, 1],
          [3, 5],
          [4, 6],
          [10, 12],
          [24, 64],
          [40, 96],
        ] as const) {
          tui.terminal.rows = rows;
          const rendered = component.render(width);
          const maxRows = overlayMaxRows(rows);
          expect(rendered.length).toBeGreaterThan(0);
          expect(rendered.length <= maxRows).toBe(true);
          expect(rendered.every((line) => visibleWidth(line) <= width)).toBe(true);
          if (width >= 6 && maxRows >= 4) {
            expect(rendered.every((line) => visibleWidth(line) === width)).toBe(true);
            const plain = rendered.map(stripTerminalSequences);
            expect(plain[0]?.startsWith("╭") && plain[0]?.endsWith("╮")).toBe(true);
            expect(plain.at(-1)?.startsWith("╰") && plain.at(-1)?.endsWith("╯")).toBe(true);
            if (maxRows >= 5) {
              expect(plain.at(-3)).toBe(`├${"─".repeat(width - 2)}┤`);
            }
          }
        }

        // Scroll through the entire log using j/k, PageDown/PageUp, Home/End.
        tui.terminal.rows = 12;
        // Narrower than title + badge threshold falls back to title-only cleanly.
        const narrowTop = component.render(44).map(stripTerminalSequences)[0] ?? "";
        expect(narrowTop).toContain("Sync Diagnostics");
        expect(visibleWidth(narrowTop)).toBe(44);
        expect(narrowTop.includes("warnings")).toBe(false);

        const pageWidth = 56;
        const firstPage = component.render(pageWidth).map(stripTerminalSequences);
        expect(firstPage[0]).toContain("Sync Diagnostics");
        expect(firstPage[0]).toContain("2 errors");
        expect(firstPage[0]).toContain("27 warnings");
        expect(/\d+-\d+\/\d+/.test(firstPage.at(-2) ?? "")).toBe(true);

        component.handleInput?.("j");
        const afterDown = component.render(pageWidth).map(stripTerminalSequences);
        expect(afterDown.at(-2)).not.toEqual(firstPage.at(-2));
        component.handleInput?.("k");
        expect(component.render(pageWidth).map(stripTerminalSequences).at(-2)).toEqual(
          firstPage.at(-2),
        );

        const fullLog: string[] = [];
        for (let i = 0; i < 60; i++) {
          const page = component.render(pageWidth);
          expect(page.length <= overlayMaxRows(tui.terminal.rows)).toBe(true);
          expect(
            page.every((line) => visibleWidth(line) === pageWidth && !line.includes("\x1b[2J")),
          ).toBe(true);
          // Body rows sit between top border (+ optional pad) and footer divider.
          const plain = page.map(stripTerminalSequences);
          const dividerIndex = plain.findIndex((line) => line.startsWith("├"));
          const bodyLines = plain.slice(1, dividerIndex).map((line) => line.slice(2, -2).trimEnd());
          fullLog.push(...bodyLines);
          component.handleInput?.("\x1b[6~");
        }
        const joined = fullLog.join("");
        for (const key of keys.slice(1)) expect(joined).toContain(key);
        expect(joined).toContain(`start-${"界".repeat(80)}\\u{1b}[2J\\u{9}-END-OF-LONG-KEY`);
        expect(joined).toContain("synchronization already in progress");
        expect(joined).toContain("broken.json");

        // Home returns to line 1; End jumps to the bottom; Q closes.
        component.handleInput?.("\x1b[H");
        expect(
          /1-\d+\/\d+/.test(component.render(pageWidth).map(stripTerminalSequences).at(-2) ?? ""),
        ).toBe(true);
        component.handleInput?.("\x1b[F");
        expect(
          /(\d+)-(\d+)\/\2/.test(
            component.render(pageWidth).map(stripTerminalSequences).at(-2) ?? "",
          ),
        ).toBe(true);
        component.handleInput?.("Q");
        await viewing;

        // A new accepted run replaces the retained diagnostics, even on early failure.
        host.ctx.waitForIdle = async () => {
          throw new Error("idle-timed-out");
        };
        await run();
        tui.terminal.rows = 36;
        const afterReset = host.widgetCalls
          .at(-1)
          ?.component?.render(100)
          .map(stripTerminalSequences);
        expect(afterReset).toEqual([
          "pi-session-sync: could not wait for Pi to become idle",
          "idle-timed-out",
        ]);
        const reopened = run("log");
        const newViewer = host.overlay?.component;
        const reopenedPlain = newViewer?.render(80).map(stripTerminalSequences) ?? [];
        expect(reopenedPlain.some((line) => line.includes("1 error"))).toBe(true);
        expect(
          reopenedPlain.some((line) =>
            line.includes("error: pi-session-sync: could not wait for Pi to become idle"),
          ),
        ).toBe(true);
        expect(reopenedPlain.some((line) => line.includes("idle-timed-out"))).toBe(true);
        expect(reopenedPlain.some((line) => line.includes("broken.json"))).toBe(false);
        newViewer?.handleInput?.("\x1b");
        await reopened;
        expect(notifications).toEqual([]);
      },
      "tui",
      fullTheme,
    );
  });

  it("renders cleanly when theme lacks bold", async () => {
    await withSyncHost(
      async (host) => {
        host.ctx.waitForIdle = async () => {
          throw new Error("minimal-theme-failure");
        };
        await host.run();
        const viewing = host.run("log");
        const viewer = host.overlay?.component;
        if (!viewer) throw new Error("Missing overlay");
        const rendered = viewer.render(60);
        expect(rendered.every((line) => visibleWidth(line) === 60)).toBe(true);
        expect(rendered.map(stripTerminalSequences)[0]).toContain("Sync Diagnostics");
        viewer.handleInput?.("\x1b");
        await viewing;
      },
      "tui",
      minimalTheme,
    );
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
      notifications.length = 0;
      await run("log");
      expect(notifications).toEqual([
        {
          message: "/session-sync log requires Pi's interactive terminal UI",
          type: "warning",
        },
      ]);
    }, "rpc");
  });
});

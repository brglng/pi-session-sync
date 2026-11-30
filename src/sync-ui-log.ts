import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const SYNC_LOG_WIDGET_KEY = "pi-session-sync-log";
export const SYNC_LOG_INFO_WINDOW = 5;
const MAX_PREVIEW_ROWS = 12;
export const SYNC_LOG_COMMAND = "session-sync-log";
const LOG_COMMAND = `/${SYNC_LOG_COMMAND}`;
type Ui = ExtensionCommandContext["ui"];
type Mode = ExtensionCommandContext["mode"];

type DiagnosticLevel = "warning" | "error";
interface Diagnostic {
  level: DiagnosticLevel;
  text: string;
}

export type Notify = (message: string, type?: "info" | DiagnosticLevel) => void;

export interface SyncUiLog {
  notify: Notify;
  reset: () => void;
  open: (ui: Ui, mode?: Mode) => Promise<void>;
}

function displayLine(text: string): string {
  // Keep untrusted terminal controls readable without letting them act on the TUI.
  return text.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, escapeCharacter);
}

function escapeCharacter(char: string): string {
  return `\\u{${char.codePointAt(0)?.toString(16)}}`;
}

function appendTail(tail: string[], lines: string[], limit: number): void {
  tail.push(...lines.slice(-limit).map(displayLine));
  if (tail.length > limit) tail.splice(0, tail.length - limit);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Hard wrap without dropping whitespace or the tail of a long path. */
function wrapLine(line: string, width: number): string[] {
  if (visibleWidth(line) <= width) return [line];
  const rows: string[] = [];
  let row = "";
  let columns = 0;
  const append = (text: string, size: number): void => {
    if (columns + size > width) {
      rows.push(row);
      row = "";
      columns = 0;
    }
    row += text;
    columns += size;
  };
  for (const { segment } of graphemes.segment(line)) {
    const size = visibleWidth(segment);
    if (size <= width) append(segment, size);
    else {
      // A wide grapheme cannot fit at one column; show its code points instead.
      for (const char of [...segment].map(escapeCharacter).join("")) append(char, 1);
    }
  }
  rows.push(row);
  return rows;
}

function hasTui(ui: Ui, mode?: Mode): boolean {
  // RPC exposes setWidget but ignores component factories. The capability check
  // also supports callers/mocks that do not supply a mode.
  return mode === undefined ? typeof ui.setWidget === "function" : mode === "tui";
}

export function createSyncUiLog(ui: Ui, mode?: Mode): SyncUiLog {
  const diagnostics: Diagnostic[] = [];
  const info: string[] = [];
  const tails: Record<DiagnosticLevel, string[]> = { warning: [], error: [] };
  let diagnosticRows = 0;
  const setWidget =
    hasTui(ui, mode) && typeof ui.setWidget === "function" ? ui.setWidget.bind(ui) : undefined;

  const selectDiagnostics = (limit: number): Diagnostic[] => {
    const errors = tails.error.slice(Math.max(0, tails.error.length - limit));
    const warnings = tails.warning.slice(
      Math.max(0, tails.warning.length - (limit - errors.length)),
    );
    return [
      ...warnings.map((text): Diagnostic => ({ level: "warning", text })),
      ...errors.map((text): Diagnostic => ({ level: "error", text })),
    ];
  };

  const notify: Notify = (message, level = "info") => {
    if (level !== "info") diagnostics.push({ level, text: message });
    if (setWidget === undefined) {
      ui.notify(message, level);
      return;
    }
    const lines = message.split(/\r?\n/);
    if (level === "info") appendTail(info, lines, SYNC_LOG_INFO_WINDOW);
    else {
      diagnosticRows += lines.length;
      appendTail(tails[level], lines, MAX_PREVIEW_ROWS);
    }

    setWidget(SYNC_LOG_WIDGET_KEY, (tui, theme) => ({
      render(width) {
        const budget = Math.min(MAX_PREVIEW_ROWS, Math.floor((tui.terminal?.rows ?? 36) / 3));
        if (budget < 1 || width < 1) return [];
        // Keep live progress visible even after diagnostics fill their preview.
        // Leave room for at least one diagnostic and the log command hint.
        const progressRows = Math.min(info.length, Math.max(0, budget - 2));
        const diagnosticBudget = budget - progressRows;
        let preview = selectDiagnostics(diagnosticBudget);
        const overflow =
          diagnosticRows > preview.length || preview.some(({ text }) => visibleWidth(text) > width);
        if (overflow && budget > 1) preview = selectDiagnostics(diagnosticBudget - 1);
        const hint = LOG_COMMAND;
        const dim = (text: string): string => theme.fg("dim", truncateToWidth(text, width, "…"));
        if (overflow && budget === 1) {
          const entry = preview[0];
          if (!entry) return [dim(hint)];
          // When only one row is available, keep the diagnostic visible and
          // share the row with the command if it can fit.
          const remaining = width - hint.length - 2;
          if (remaining < 2)
            return [theme.fg(entry.level, truncateToWidth(entry.text, width, "…"))];
          return [
            theme.fg(entry.level, truncateToWidth(entry.text, remaining, "…")) + dim(`  ${hint}`),
          ];
        }
        return [
          ...info
            .slice(Math.max(0, info.length - (budget - preview.length - Number(overflow))))
            .map(dim),
          ...preview.map(({ level, text }) => theme.fg(level, truncateToWidth(text, width, "…"))),
          ...(overflow ? [dim(`${hint} — full diagnostics`)] : []),
        ];
      },
      invalidate() {},
    }));
  };

  const reset = (): void => {
    diagnostics.length = 0;
    info.length = 0;
    tails.warning.length = 0;
    tails.error.length = 0;
    diagnosticRows = 0;
    setWidget?.(SYNC_LOG_WIDGET_KEY, undefined);
  };

  const open = async (ui: Ui, mode?: Mode): Promise<void> => {
    if (!hasTui(ui, mode) || typeof ui.custom !== "function") {
      ui.notify(`${LOG_COMMAND} requires Pi's interactive terminal UI`, "warning");
      return;
    }
    const snapshot = diagnostics.slice();
    await ui.custom<void>(
      (tui, theme, _keybindings, done) => {
        let offset = 0;
        let pageSize = 1;
        let cachedWidth = 0;
        let wrapped: Diagnostic[] = [];
        const text = snapshot.flatMap(({ level, text }) =>
          `${level}: ${text}`.split(/\r?\n/).map((line) => ({ level, text: displayLine(line) })),
        );
        return {
          render(width) {
            const rows = tui.terminal.rows;
            if (width < 1 || rows < 1) return [];
            if (cachedWidth !== width) {
              wrapped = text.flatMap(({ level, text }) =>
                wrapLine(text, width).map((line) => ({ level, text: line })),
              );
              cachedWidth = width;
            }
            const header = rows > 1;
            pageSize = Math.max(1, rows - (header ? 2 : 0));
            offset = Math.max(0, Math.min(offset, wrapped.length - pageSize));
            const title = "Sync diagnostics (↑/↓, PgUp/PgDn, Esc to close)";
            return [
              ...(header ? [theme.fg("accent", truncateToWidth(title, width, "…"))] : []),
              ...(wrapped.length === 0
                ? [
                    theme.fg(
                      "dim",
                      truncateToWidth("No diagnostics from the latest sync.", width, "…"),
                    ),
                  ]
                : wrapped
                    .slice(offset, offset + pageSize)
                    .map(({ level, text }) => theme.fg(level, text))),
            ];
          },
          handleInput(data) {
            if (matchesKey(data, "escape")) return done();
            if (matchesKey(data, "up")) offset--;
            else if (matchesKey(data, "down")) offset++;
            else if (matchesKey(data, "pageUp")) offset -= pageSize;
            else if (matchesKey(data, "pageDown")) offset += pageSize;
            else if (matchesKey(data, "home")) offset = 0;
            else if (matchesKey(data, "end")) offset = wrapped.length;
            else return;
            tui.requestRender();
          },
          invalidate() {},
        };
      },
      { overlay: true, overlayOptions: { width: "90%" } },
    );
  };

  return { notify, reset, open };
}

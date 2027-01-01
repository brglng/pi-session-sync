import type {
  ExtensionCommandContext,
  ExtensionRows,
  ExtensionTheme,
  ExtensionUiHost,
  WidgetPlacement,
} from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

export const SYNC_LOG_WIDGET_KEY = "pi-session-sync-log";
export const SYNC_LOG_INFO_WINDOW = 10;
export const SYNC_LOG_WIDGET_PLACEMENT: WidgetPlacement = "aboveEditor";
const SYNC_LOG_COMMAND = "session-sync log";
const LOG_COMMAND = `/${SYNC_LOG_COMMAND}`;
const OVERLAY_TITLE = "Sync Diagnostics";
const EMPTY_DIAGNOSTICS_TEXT = "No diagnostics from the latest sync.";
const FOOTER_HINTS = [
  "↑/↓ Scroll · PgUp/PgDn Page · Home/End · Esc Close",
  "↑/↓ · PgUp/PgDn · Home/End · Esc",
  "↑/↓ · PgUp/PgDn · Esc",
  "↑/↓ · Esc",
  "Esc",
] as const;

type Ui = ExtensionCommandContext["ui"];
type Mode = ExtensionCommandContext["mode"];
type ThemeLike = ExtensionTheme;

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

function applyBold(theme: ThemeLike, text: string): string {
  return typeof theme.bold === "function" ? theme.bold(text) : text;
}

function formatSummaryBadge(
  errorCount: number,
  warningCount: number,
  theme: ThemeLike,
): { styled: string; width: number } {
  const errorLabel = `${errorCount} ${errorCount === 1 ? "error" : "errors"}`;
  const warningLabel = `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`;
  if (errorCount > 0 && warningCount > 0) {
    const plain = `${errorLabel} · ${warningLabel}`;
    const styled = `${theme.fg("error", errorLabel)}${theme.fg("dim", " · ")}${theme.fg("warning", warningLabel)}`;
    return { styled, width: visibleWidth(plain) };
  }
  if (errorCount > 0) {
    return { styled: theme.fg("error", errorLabel), width: visibleWidth(errorLabel) };
  }
  if (warningCount > 0) {
    return { styled: theme.fg("warning", warningLabel), width: visibleWidth(warningLabel) };
  }
  const empty = "0 issues";
  return { styled: theme.fg("dim", empty), width: visibleWidth(empty) };
}

function buildTopBorder(
  innerWidth: number,
  errorCount: number,
  warningCount: number,
  theme: ThemeLike,
): string {
  const border = (value: string): string => theme.fg("border", value);
  const titleWidth = visibleWidth(OVERLAY_TITLE);
  const styledTitle = theme.fg("accent", applyBold(theme, OVERLAY_TITLE));
  const badge = formatSummaryBadge(errorCount, warningCount, theme);
  if (innerWidth >= titleWidth + badge.width + 7) {
    const fill = innerWidth - titleWidth - badge.width - 6;
    return `${border("╭─")} ${styledTitle} ${border("─".repeat(fill))} ${badge.styled} ${border("─╮")}`;
  }
  if (innerWidth >= titleWidth + 4) {
    const fill = innerWidth - titleWidth - 3;
    return `${border("╭─")} ${styledTitle} ${border(`${"─".repeat(fill)}╮`)}`;
  }
  if (innerWidth >= 5) {
    const truncated = truncate(OVERLAY_TITLE, innerWidth - 4, "…");
    const fill = innerWidth - visibleWidth(truncated) - 3;
    return `${border("╭─")} ${theme.fg("accent", applyBold(theme, truncated))} ${border(`${"─".repeat(fill)}╮`)}`;
  }
  return border(`╭${"─".repeat(innerWidth)}╮`);
}

function buildFooterContent(contentWidth: number, rangeText: string, theme: ThemeLike): string {
  const rangeWidth = visibleWidth(rangeText);
  for (const hint of FOOTER_HINTS) {
    const hintWidth = visibleWidth(hint);
    if (hintWidth + 2 + rangeWidth <= contentWidth) {
      const gap = contentWidth - hintWidth - rangeWidth;
      return `${theme.fg("dim", hint)}${" ".repeat(gap)}${theme.fg("dim", rangeText)}`;
    }
  }
  if (rangeWidth <= contentWidth) {
    return `${" ".repeat(contentWidth - rangeWidth)}${theme.fg("dim", rangeText)}`;
  }
  return theme.fg("dim", truncate(rangeText, contentWidth, "…"));
}

function buildWidgetHint(
  warningCount: number,
  omittedErrors: number,
  errorTruncated: boolean,
): string {
  const parts: string[] = [];
  if (omittedErrors > 0) {
    parts.push(`${omittedErrors} more ${omittedErrors === 1 ? "error" : "errors"}`);
  }
  if (warningCount > 0) {
    parts.push(`${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`);
  }
  if (parts.length === 0 || (omittedErrors === 0 && errorTruncated)) {
    parts.push("full diagnostics");
  }
  return `${LOG_COMMAND} — ${parts.join(", ")}`;
}

// Raw terminal input as delivered to rows objects by ctx.ui.custom.
const KEY_UP: Record<string, true> = { "\x1b[A": true, "\x1bOA": true };
const KEY_DOWN: Record<string, true> = { "\x1b[B": true, "\x1bOB": true };
const KEY_PAGE_UP: Record<string, true> = { "\x1b[5~": true };
const KEY_PAGE_DOWN: Record<string, true> = { "\x1b[6~": true };
const KEY_HOME: Record<string, true> = {
  "\x1b[H": true,
  "\x1bOH": true,
  "\x1b[1~": true,
  "\x1b[7~": true,
};
const KEY_END: Record<string, true> = {
  "\x1b[F": true,
  "\x1bOF": true,
  "\x1b[4~": true,
  "\x1b[8~": true,
};

function computeNextOffset(
  data: string,
  offset: number,
  pageSize: number,
  totalLines: number,
): number | undefined {
  if (KEY_UP[data] === true || data === "k") return offset - 1;
  if (KEY_DOWN[data] === true || data === "j") return offset + 1;
  if (KEY_PAGE_UP[data] === true) return offset - pageSize;
  if (KEY_PAGE_DOWN[data] === true) return offset + pageSize;
  if (KEY_HOME[data] === true) return 0;
  if (KEY_END[data] === true) return totalLines;
  return undefined;
}

function renderCompactOverlay(
  wrapped: readonly Diagnostic[],
  offset: number,
  width: number,
  maxRows: number,
  theme: ThemeLike,
): string[] {
  const showHeader = maxRows >= 2;
  const bodyRows = Math.max(1, maxRows - (showHeader ? 1 : 0));
  const body =
    wrapped.length === 0
      ? [theme.fg("dim", truncate(EMPTY_DIAGNOSTICS_TEXT, width, "…"))]
      : wrapped.slice(offset, offset + bodyRows).map(({ level, text }) => theme.fg(level, text));
  return [
    ...(showHeader ? [theme.fg("accent", truncate(OVERLAY_TITLE, width, "…"))] : []),
    ...body.slice(0, bodyRows),
  ];
}

function createDiagnosticsOverlay(
  snapshot: readonly Diagnostic[],
  uiHost: ExtensionUiHost,
  theme: ThemeLike,
  done: () => void,
): ExtensionRows {
  const errorCount = snapshot.filter((entry) => entry.level === "error").length;
  const warningCount = snapshot.filter((entry) => entry.level === "warning").length;
  const text = snapshot.flatMap(({ level, text }) =>
    `${level}: ${text}`.split(/\r?\n/).map((line) => ({ level, text: displayLine(line) })),
  );
  let offset = 0;
  let pageSize = 1;
  let cachedWidth = 0;
  let wrapped: Diagnostic[] = [];

  const wrapForWidth = (contentWidth: number): void => {
    if (cachedWidth === contentWidth) return;
    wrapped = text.flatMap(({ level, text }) =>
      wrapLine(text, contentWidth).map((line) => ({ level, text: line })),
    );
    cachedWidth = contentWidth;
  };

  const clampOffset = (): void => {
    offset = Math.max(0, Math.min(offset, Math.max(0, wrapped.length - pageSize)));
  };

  return {
    render(width) {
      const termRows = uiHost.size().rows || 24;
      if (width < 1 || termRows < 1) return [];
      // Match pi-tui's resolveOverlayLayout maxHeight calculation so the
      // bottom border is never sliced off by compositeOverlays.
      const availHeight = Math.max(1, termRows - 2);
      const maxRows = Math.max(1, Math.min(Math.floor((termRows * 80) / 100), availHeight));

      if (width < 6 || maxRows < 4) {
        wrapForWidth(width);
        pageSize = Math.max(1, maxRows - (maxRows >= 2 ? 1 : 0));
        clampOffset();
        return renderCompactOverlay(wrapped, offset, width, maxRows, theme);
      }

      const innerWidth = width - 2;
      const padX = width >= 12 ? 1 : 0;
      const contentWidth = innerWidth - padX * 2;
      wrapForWidth(contentWidth);

      const hasFooter = maxRows >= 5;
      const padY = maxRows >= 10 ? 1 : 0;
      const chromeRows = 2 + (hasFooter ? 2 : 0) + padY * 2;
      const maxBodyRows = Math.max(1, maxRows - chromeRows);
      pageSize = maxBodyRows;
      clampOffset();

      const border = (value: string): string => theme.fg("border", value);
      const padStr = " ".repeat(padX);
      const frameRow = (styledContent: string): string => {
        const rightFill = Math.max(0, contentWidth - visibleWidth(styledContent));
        return `${border("│")}${padStr}${styledContent}${" ".repeat(rightFill)}${padStr}${border("│")}`;
      };

      const visibleSlice = wrapped.slice(offset, offset + maxBodyRows);
      const bodyRows =
        wrapped.length === 0
          ? [frameRow(theme.fg("dim", truncate(EMPTY_DIAGNOSTICS_TEXT, contentWidth, "…")))]
          : visibleSlice.map(({ level, text }) => frameRow(theme.fg(level, text)));

      const blankRow = frameRow("");
      const rows: string[] = [buildTopBorder(innerWidth, errorCount, warningCount, theme)];
      if (padY > 0) rows.push(blankRow);
      rows.push(...bodyRows);
      if (padY > 0) rows.push(blankRow);
      if (hasFooter) {
        const rangeText =
          wrapped.length === 0
            ? "0/0"
            : `${offset + 1}-${offset + visibleSlice.length}/${wrapped.length}`;
        rows.push(
          border(`├${"─".repeat(innerWidth)}┤`),
          frameRow(buildFooterContent(contentWidth, rangeText, theme)),
        );
      }
      rows.push(border(`╰${"─".repeat(innerWidth)}╯`));
      return rows;
    },
    handleInput(data) {
      if (data === "\x1b" || data === "q" || data === "Q") {
        done();
        return;
      }
      const next = computeNextOffset(data, offset, pageSize, wrapped.length);
      if (next === undefined) return;
      offset = next;
      clampOffset();
      uiHost.requestRender();
    },
  };
}

export function createSyncUiLog(ui: Ui, mode?: Mode): SyncUiLog {
  const diagnostics: Diagnostic[] = [];
  const info: string[] = [];
  const errors: string[] = [];
  let warningCount = 0;
  const setWidget =
    hasTui(ui, mode) && typeof ui.setWidget === "function" ? ui.setWidget.bind(ui) : undefined;

  const notify: Notify = (message, level = "info") => {
    if (level !== "info") diagnostics.push({ level, text: message });
    if (setWidget === undefined) {
      ui.notify(message, level);
      return;
    }
    const lines = message.split(/\r?\n/);
    if (level === "info") appendTail(info, lines, SYNC_LOG_INFO_WINDOW);
    else if (level === "warning") warningCount += 1;
    else errors.push(...lines.map(displayLine));

    setWidget(
      SYNC_LOG_WIDGET_KEY,
      (uiHost, theme) => ({
        render(width) {
          // Cap physical rows to one third of the terminal height so an
          // above-editor widget never pushes or squeezes the editor downward.
          const budget = Math.floor((uiHost.size().rows || 36) / 3);
          if (budget < 1 || width < 1) return [];
          const dim = (text: string): string => theme.fg("dim", truncate(text, width, "…"));
          const renderError = (text: string): string =>
            theme.fg("error", truncate(text, width, "…"));
          const initialErrors = errors.slice(Math.max(0, errors.length - budget));
          const hasOverflow =
            warningCount > 0 ||
            errors.length > initialErrors.length ||
            initialErrors.some((text) => visibleWidth(text) > width);
          if (hasOverflow && budget === 1) {
            const latestError = errors.at(-1);
            if (latestError === undefined) return [dim(LOG_COMMAND)];
            const remaining = width - visibleWidth(LOG_COMMAND) - 2;
            if (remaining < 2) return [renderError(latestError)];
            return [
              theme.fg("error", truncate(latestError, remaining, "…")) + dim(`  ${LOG_COMMAND}`),
            ];
          }
          const contentBudget = budget - (hasOverflow ? 1 : 0);
          const visibleErrors = errors.slice(Math.max(0, errors.length - contentBudget));
          const omittedErrors = errors.length - visibleErrors.length;
          const errorTruncated = visibleErrors.some((text) => visibleWidth(text) > width);
          const infoLimit = Math.min(SYNC_LOG_INFO_WINDOW, contentBudget - visibleErrors.length);
          const visibleInfo = infoLimit > 0 ? info.slice(Math.max(0, info.length - infoLimit)) : [];
          const rows: string[] = [...visibleInfo.map(dim), ...visibleErrors.map(renderError)];
          if (hasOverflow) {
            rows.push(dim(buildWidgetHint(warningCount, omittedErrors, errorTruncated)));
          }
          return rows;
        },
      }),
      { placement: SYNC_LOG_WIDGET_PLACEMENT },
    );
  };

  const reset = (): void => {
    diagnostics.length = 0;
    info.length = 0;
    errors.length = 0;
    warningCount = 0;
    setWidget?.(SYNC_LOG_WIDGET_KEY, undefined);
  };

  const open = async (ui: Ui, mode?: Mode): Promise<void> => {
    if (!hasTui(ui, mode) || typeof ui.custom !== "function") {
      ui.notify(`${LOG_COMMAND} requires omp's interactive terminal UI`, "warning");
      return;
    }
    const snapshot = [...diagnostics];
    await ui.custom<void>(
      (uiHost, theme, _keybindings, done) =>
        createDiagnosticsOverlay(snapshot, uiHost, theme, done),
      { overlay: true },
    );
  };

  return { notify, reset, open };
}

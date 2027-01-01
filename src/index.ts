/// <reference types="node" />

import { basename, dirname, join, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SessionBeforeSwitchEvent,
  ToolCallEventResult,
  UserBashEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile, getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import {
  ConfigFailure,
  getCliSessionDirArgument,
  getSessionRootInfoWithProvenance,
  isCliSessionDirProvenanceAvailable,
  loadConfig,
  resolveSessionDirValue,
  type SessionRootInfo,
  type SessionRootInfoWithProvenance,
} from "./config.ts";
import { loadMachineId } from "./machine.ts";
import { defaultSessionDirName, isDefaultSessionDirName } from "./portable-name.ts";
import { formatSyncEvent, SyncFailure, validateSyncRoots } from "./sync.ts";
import { syncSessionsWithValidatedRoots } from "./sync-internal.ts";
import { createSyncUiLog, type Notify, type SyncUiLog } from "./sync-ui-log.ts";

export {
  createSyncUiLog,
  SYNC_LOG_INFO_WINDOW,
  SYNC_LOG_WIDGET_KEY,
  SYNC_LOG_WIDGET_PLACEMENT,
  type SyncUiLog,
} from "./sync-ui-log.ts";

interface RuntimeSyncLock {
  /**
   * Set before the first await of a sync run so no new session lifecycle
   * operation or user input can begin while the run waits for idle.
   */
  reserved: boolean;
  active: boolean;
  refreshSessionFile?: string;
}

const RUNTIME_LOCK_KEY = Symbol.for("brglng.pi-session-sync.runtime-lock");

type GlobalWithRuntimeLock = typeof globalThis & {
  [key: symbol]: RuntimeSyncLock | undefined;
};

interface SessionManagerDirectoryAccess {
  getSessionDir(): string;
  getSessionFile?(): string | undefined;
  usesDefaultSessionDir?(): boolean;
}

interface CapturedSessionContext {
  cwd: string;
  /** omp process cwd captured before /resume can change ctx.cwd. */
  startupCwd: string;
  sessionDir?: string;
  hasSessionManagerDirectory: boolean;
  usesDefaultSessionDir?: boolean;
  cliSessionDir?: string;
  cliSessionDirProvenanceAvailable: boolean;
  currentSessionFile?: string;
  switchSession?: (sessionPath: string) => Promise<{ cancelled: boolean }>;
}

function getRuntimeSyncLock(): RuntimeSyncLock {
  const global = globalThis as GlobalWithRuntimeLock;
  const existing = global[RUNTIME_LOCK_KEY];
  if (existing !== undefined) return existing;
  const created: RuntimeSyncLock = { reserved: false, active: false };
  global[RUNTIME_LOCK_KEY] = created;
  return created;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueWarnings(warnings: string[]): string[] {
  return [...new Set(warnings)];
}

function captureSessionContext(
  ctx: ExtensionCommandContext,
  startupCwd: string = process.cwd(),
): CapturedSessionContext {
  const cliSessionDirProvenanceAvailable = isCliSessionDirProvenanceAvailable(
    undefined,
    startupCwd,
  );
  const cliSessionDir = getCliSessionDirArgument(undefined, startupCwd);
  const captured: CapturedSessionContext = {
    cwd: ctx.cwd,
    startupCwd,
    hasSessionManagerDirectory: false,
    cliSessionDirProvenanceAvailable,
  };
  if (cliSessionDir !== undefined) captured.cliSessionDir = cliSessionDir;
  const manager = ctx.sessionManager as typeof ctx.sessionManager & SessionManagerDirectoryAccess;
  if (typeof manager?.getSessionDir === "function") {
    captured.hasSessionManagerDirectory = true;
    const sessionDir = manager.getSessionDir();
    if (typeof sessionDir === "string" && sessionDir.length > 0) {
      captured.sessionDir = resolveSessionDirValue(sessionDir, startupCwd);
    }
  }
  if (typeof manager?.usesDefaultSessionDir === "function") {
    captured.usesDefaultSessionDir = manager.usesDefaultSessionDir();
  }
  if (typeof manager?.getSessionFile === "function") {
    const currentSessionFile = manager.getSessionFile();
    if (typeof currentSessionFile === "string" && currentSessionFile.length > 0) {
      captured.currentSessionFile = currentSessionFile;
    }
  }
  if (typeof ctx.switchSession === "function") {
    captured.switchSession = ctx.switchSession.bind(ctx);
  }
  return captured;
}

function nativePathEquals(first: string, second: string): boolean {
  const left = resolve(first);
  const right = resolve(second);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function nativePathIsWithin(parent: string, child: string): boolean {
  const left = resolve(parent);
  const right = resolve(child);
  if (process.platform === "win32") {
    return (
      right.toLowerCase() === left.toLowerCase() ||
      right.toLowerCase().startsWith(`${left.toLowerCase()}${sep}`)
    );
  }
  return right === left || right.startsWith(`${left}${sep}`);
}

function sessionRootFromCaptured(
  agentDir: string,
  captured: CapturedSessionContext,
  fallback: SessionRootInfoWithProvenance,
): SessionRootInfo | undefined {
  if (captured.sessionDir === undefined) return undefined;
  const actualSessionDir = resolve(captured.sessionDir);
  const sessionsRoot = resolve(getSessionsDir(agentDir));
  const expectedDefaultDir = resolve(
    join(sessionsRoot, defaultSessionDirName(captured.startupCwd)),
  );
  const actualMatchesExpectedDefault = nativePathEquals(actualSessionDir, expectedDefaultDir);
  const actualIsManagedBucket =
    nativePathIsWithin(sessionsRoot, actualSessionDir) &&
    isDefaultSessionDirName(basename(actualSessionDir));
  const explicitCliSessionDirMatches =
    captured.cliSessionDir !== undefined &&
    nativePathEquals(actualSessionDir, captured.cliSessionDir);
  const explicitConfiguredSessionDirMatches =
    fallback.provenance !== "default" &&
    fallback.provenance !== "unknown" &&
    nativePathEquals(actualSessionDir, fallback.path);
  // An explicit --session-dir / env override that happens to equal omp's
  // computed default bucket is still a flat root. Otherwise a session
  // directory under omp's sessions root is one project bucket of the nested
  // layout (even after a resumed session moved into another project bucket).
  const isDefault =
    !explicitCliSessionDirMatches &&
    !explicitConfiguredSessionDirMatches &&
    (actualMatchesExpectedDefault ||
      captured.usesDefaultSessionDir === true ||
      (actualIsManagedBucket && actualSessionDir !== sessionsRoot));
  if (isDefault) {
    return { path: dirname(actualSessionDir), layout: "nested" };
  }
  return { path: actualSessionDir, layout: "flat" };
}

async function runSync(
  agentDir: string,
  lock: RuntimeSyncLock,
  captured: CapturedSessionContext,
  waitForIdle: () => Promise<void>,
  notify: Notify,
): Promise<void> {
  if (captured.hasSessionManagerDirectory && captured.sessionDir === undefined) {
    notify("pi-session-sync: cannot synchronize an in-memory or --no-session omp session", "error");
    return;
  }
  if (lock.active || lock.reserved) {
    notify("pi-session-sync: synchronization already in progress", "warning");
    return;
  }
  // Reserve before the first await so new session switches, forks, tree and
  // compact operations, input, and user bash cannot begin while this run
  // waits for idle and computes the fallback session root.
  lock.reserved = true;
  let fallbackSessionRoot: SessionRootInfoWithProvenance;
  try {
    try {
      fallbackSessionRoot = await getSessionRootInfoWithProvenance(agentDir, captured.startupCwd, {
        cliSessionDir: captured.cliSessionDir,
        cliSessionDirProvenanceAvailable: captured.cliSessionDirProvenanceAvailable,
        processCwd: captured.startupCwd,
      });
    } catch (error) {
      notify(
        `pi-session-sync: could not determine omp's effective session directory\n${errorMessage(error)}`,
        "error",
      );
      return;
    }
    try {
      await waitForIdle();
    } catch (error) {
      notify(
        `pi-session-sync: could not wait for omp to become idle\n${errorMessage(error)}`,
        "error",
      );
      return;
    }
  } finally {
    lock.reserved = false;
  }
  // Promote the reservation to active without an intervening await so no
  // other operation can start between idle and the guarded sync window.
  if (lock.active) {
    notify("pi-session-sync: synchronization already in progress", "warning");
    return;
  }
  lock.active = true;
  try {
    const fallbackDefaultChild = resolve(
      join(getSessionsDir(agentDir), defaultSessionDirName(captured.startupCwd)),
    );
    const fallbackSessions =
      fallbackSessionRoot.provenance === "unknown" &&
      fallbackSessionRoot.layout === "flat" &&
      nativePathEquals(fallbackSessionRoot.path, fallbackDefaultChild)
        ? { path: dirname(fallbackDefaultChild), layout: "nested" as const }
        : fallbackSessionRoot;
    const sessions =
      sessionRootFromCaptured(agentDir, captured, fallbackSessionRoot) ?? fallbackSessions;
    if (
      captured.sessionDir === undefined &&
      fallbackSessionRoot.provenance === "unknown" &&
      sessions.layout === "flat"
    ) {
      throw new Error("Cannot determine omp's effective session directory provenance");
    }
    const loaded = await loadConfig(agentDir);
    const configWarnings = loaded.warnings;
    // Configuration warnings (for example ignored unknown config fields) are
    // realtime events: they are already known when the configuration loads, so
    // each is published individually instead of being folded into a final
    // summary (v0.4.2).
    for (const warning of configWarnings) notify(warning, "warning");
    // Validate exactly once: syncSessions re-runs overlap checks only when
    // this pass is not threaded through. Re-validating after this call already
    // created the target child directories would turn a forbidden source-root
    // symlink race (its target resolves into a just-created child) into a hard
    // command failure instead of the scanner's nonfatal blocked-source error.
    const validatedRoots = await validateSyncRoots(
      sessions.path,
      loaded.config.targetDir,
      join(agentDir, "missions"),
    );
    const machineId = await loadMachineId(agentDir);
    const summary = await syncSessionsWithValidatedRoots(
      {
        sessionsRoot: sessions.path,
        targetDir: loaded.config.targetDir,
        missionsRoot: join(agentDir, "missions"),
        namingOptions: loaded.config,
        layout: sessions.layout,
        machineId,
        ...(captured.currentSessionFile === undefined
          ? {}
          : { activeSessionFile: captured.currentSessionFile }),
        ...(captured.sessionDir === undefined ? {} : { activeSessionDir: captured.sessionDir }),
        // Realtime progress and diagnostics: every staged file write (its start
        // and its success), every committed copy, and every warning/error is
        // shown while the sync runs (v0.4.2). The command publishes no
        // aggregate summary afterwards.
        onEvent: (event) => notify(formatSyncEvent(event), event.level),
      },
      validatedRoots,
    );
    if (summary.refreshSessionFile !== undefined) {
      // No aggregate summary is published (v0.4.2): everything the run produced
      // was already reported by the realtime events while it worked. The active
      // session is still reopened so omp's in-memory SessionManager matches the
      // file this run just wrote.
      if (captured.switchSession === undefined) {
        notify(
          "pi-session-sync: synchronization committed, but active session refresh is unavailable; in-memory state may be stale",
          "error",
        );
        return;
      }
      lock.refreshSessionFile = summary.refreshSessionFile;
      try {
        const result = await captured.switchSession(summary.refreshSessionFile);
        if (result.cancelled) {
          notify(
            "pi-session-sync: active session refresh was cancelled; in-memory state may be stale",
            "error",
          );
        }
      } catch (error) {
        notify(
          `pi-session-sync: active session refresh failed; in-memory state may be stale\n${errorMessage(error)}`,
          "error",
        );
      } finally {
        delete lock.refreshSessionFile;
      }
      return;
    }
  } catch (error) {
    // No aggregate summary is published (v0.4.2): the collected warnings are
    // each reported as their own warning event, followed by one non-aggregate
    // error event naming the failure. Nonfatal security errors (forbidden
    // source symlinks into targetDir) were already reported at error severity
    // by the sync's own realtime events while it ran.
    const warnings = uniqueWarnings(
      error instanceof ConfigFailure || error instanceof SyncFailure ? error.warnings : [],
    );
    for (const warning of warnings) notify(warning, "warning");
    notify(`pi-session-sync: ${errorMessage(error)}`, "error");
  } finally {
    lock.active = false;
    lock.reserved = false;
    delete lock.refreshSessionFile;
  }
}

export default function piSessionSyncExtension(pi: ExtensionAPI): void {
  const envAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = resolve(
    envAgentDir !== undefined && envAgentDir.length > 0 && !getActiveProfile()
      ? envAgentDir
      : getAgentDir(),
  );
  const startupCwd = process.cwd();
  const lock = getRuntimeSyncLock();

  const syncBusy = (): boolean => lock.reserved || lock.active;
  const cancelWhileSyncing = (): { cancel: true } | undefined =>
    syncBusy() ? { cancel: true } : undefined;
  const cancelUnrelatedSwitchWhileSyncing = (
    event?: SessionBeforeSwitchEvent,
  ): { cancel: true } | undefined => {
    if (!syncBusy()) return undefined;
    if (
      lock.refreshSessionFile !== undefined &&
      event?.targetSessionFile !== undefined &&
      nativePathEquals(event.targetSessionFile, lock.refreshSessionFile)
    ) {
      return undefined;
    }
    return { cancel: true };
  };
  pi.on("session_before_switch", cancelUnrelatedSwitchWhileSyncing);
  pi.on("session_before_branch", cancelWhileSyncing);
  pi.on("session_before_tree", cancelWhileSyncing);
  pi.on("session_before_compact", cancelWhileSyncing);

  pi.on("input", (_event, ctx) => {
    if (!syncBusy()) return undefined;
    ctx.ui.notify("pi-session-sync: input ignored while synchronization is in progress", "warning");
    return { handled: true as const };
  });

  pi.on("tool_call", (): ToolCallEventResult | undefined => {
    // While only reserved, in-flight agent tool calls must be allowed to
    // finish so waitForIdle can settle; blocking resumes once active.
    if (!lock.active) return undefined;
    return {
      block: true,
      reason: "pi-session-sync: synchronization is in progress",
    };
  });

  pi.on("user_bash", (): UserBashEventResult | undefined => {
    if (!syncBusy()) return undefined;
    const output = "pi-session-sync: user bash ignored while synchronization is in progress";
    const bytes = Buffer.byteLength(output);
    return {
      result: {
        output,
        exitCode: 1,
        cancelled: false,
        truncated: false,
        totalLines: 1,
        totalBytes: bytes,
        outputLines: 1,
        outputBytes: bytes,
      },
    };
  });

  let latestLog: SyncUiLog | undefined;
  pi.registerCommand("session-sync", {
    description:
      "Synchronize omp session files with the configured target directory (or '/session-sync log' to view diagnostics)",
    getArgumentCompletions(argumentPrefix) {
      const trimmed = argumentPrefix.trimStart().toLowerCase();
      if (trimmed === "" || (!/\s/.test(trimmed) && "log".startsWith(trimmed))) {
        return [
          {
            value: "log",
            label: "log",
            description: "View warnings and errors from the latest session sync",
          },
        ];
      }
      return null;
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "log") {
        await (latestLog ?? createSyncUiLog(ctx.ui, ctx.mode)).open(ctx.ui, ctx.mode);
        return;
      }
      if (trimmed !== "") {
        ctx.ui.notify("Usage: /session-sync [log]", "warning");
        return;
      }
      if (syncBusy()) {
        const message = "pi-session-sync: synchronization already in progress";
        if (latestLog) latestLog.notify(message, "warning");
        else ctx.ui.notify(message, "warning");
        return;
      }
      const captured = captureSessionContext(ctx, startupCwd);
      const waitForIdle = ctx.waitForIdle.bind(ctx);
      const log = createSyncUiLog(ctx.ui, ctx.mode);
      latestLog = log;
      log.reset();
      await runSync(agentDir, lock, captured, waitForIdle, log.notify);
    },
  });
}

export * from "./config.ts";
export * from "./machine.ts";
export * from "./portable-name.ts";
export * from "./session-paths.ts";
export * from "./state.ts";
export * from "./sync.ts";
export * from "./transform.ts";

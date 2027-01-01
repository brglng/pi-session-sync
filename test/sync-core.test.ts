/// <reference types="node" />
/// <reference path="./vitest-shim.d.ts" />

import { lstat, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  defaultSessionDirName,
  portableSessionDirName,
  toPosixAbsolute,
} from "../src/portable-name.ts";
import { STATE_FILE_NAME, syncSessions } from "../src/sync.ts";

import { cleanup, makeFixture } from "./sync-fixture.ts";

describe("bidirectional session sync core", () => {
  it("copies both directions and rewrites session paths", async () => {
    const fixture = await makeFixture();
    try {
      const source = join(fixture.localTree, "session.jsonl");
      const parent = join(fixture.localTree, "parent.jsonl");
      const markdown = join(fixture.localTree, "notes.md");
      await writeFile(
        source,
        `${JSON.stringify({
          type: "session",
          cwd: fixture.cwd,
          parentSession: parent,
          nested: { cwd: fixture.cwd },
        })}\n`,
      );
      await writeFile(markdown, `---\nmeta:\n  cwd: ${fixture.cwd}\n---\nbody\n`);
      await utimes(source, 100, 100);
      await utimes(markdown, 110, 110);

      const first = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 1_000,
      });
      expect(first.copied).toBe(2);
      const targetTree = join(fixture.targetDir, "sessions", fixture.portableName);
      const targetSource = join(targetTree, "session.jsonl");
      const targetMarkdown = join(targetTree, "notes.md");
      const targetEntry = JSON.parse(await readFile(targetSource, "utf8")) as Record<
        string,
        unknown
      >;
      expect(targetEntry.cwd).toBe(`pi-session-sync://${fixture.portableName}`);
      expect(targetEntry.parentSession).toBe(
        `pi-session-sync://sessions/${fixture.portableName}/parent.jsonl`,
      );
      expect(await readFile(targetMarkdown, "utf8")).toContain(
        `cwd: pi-session-sync://${fixture.portableName}`,
      );
      expect((await lstat(targetSource)).mtimeMs).toBeCloseTo(100_000, -1);

      await writeFile(
        targetSource,
        `${JSON.stringify({ type: "session", cwd: `pi-session-sync://${fixture.portableName}`, message: "target" })}\n`,
      );
      await utimes(targetSource, 2, 2);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 3_000,
      });
      const restored = JSON.parse(await readFile(source, "utf8")) as Record<string, unknown>;
      expect(restored.cwd).toBe(fixture.cwd);
      expect(restored.message).toBe("target");

      await rm(markdown);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 4_000,
      });
      await expect(readFile(targetMarkdown, "utf8")).rejects.toThrow();
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 4_500,
      });
      const stateAfterEmptySync = JSON.parse(
        await readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8"),
      ) as { entries: Record<string, { tombstone: unknown }> };
      expect(
        stateAfterEmptySync.entries[`sessions/${fixture.portableName}/notes.md`]?.tombstone ===
          null ||
          stateAfterEmptySync.entries[`sessions/${fixture.portableName}/notes.md`]?.tombstone ===
            undefined,
      ).toBe(false);

      await writeFile(markdown, "notes recreated\n");
      await utimes(markdown, 3.5, 3.5);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 5_000,
      });
      await expect(readFile(markdown, "utf8")).rejects.toThrow();

      await writeFile(markdown, "notes new\n");
      await utimes(markdown, 6, 6);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 7_000,
      });
      expect(await readFile(targetMarkdown, "utf8")).toBe("notes new\n");

      await writeFile(
        source,
        `${JSON.stringify({ type: "session", cwd: fixture.cwd, message: "local conflict" })}\n`,
      );
      await writeFile(
        targetSource,
        `${JSON.stringify({ type: "session", cwd: `pi-session-sync://${fixture.portableName}`, message: "target conflict" })}\n`,
      );
      await utimes(source, 8, 8);
      await utimes(targetSource, 8, 8);
      await expect(
        syncSessions({
          missionsRoot: fixture.missionsRoot,

          sessionsRoot: fixture.sessionsRoot,
          targetDir: fixture.targetDir,
          now: 9_000,
        }),
      ).rejects.toThrow(/equal mtime/);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("uses one canonical hash for Markdown parentSession path representations", async () => {
    const fixture = await makeFixture();
    const source = join(fixture.localTree, "notes.md");
    const parentPath = join(fixture.localTree, "parent.jsonl");
    const target = join(fixture.targetDir, "sessions", fixture.portableName, "notes.md");
    const localText = [
      "---",
      `cwd: ${fixture.cwd}`,
      `parentSession: ${parentPath}`,
      "description: unchanged",
      "---",
      "body",
      "",
    ].join("\n");
    try {
      await writeFile(source, localText);
      await utimes(source, 1, 1);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        machineId: "markdown-parent-hash-machine",
        now: 1_000,
      });
      // Markdown paths convert together and share the portable canonical hash.
      expect(await readFile(target, "utf8")).toBe(
        localText
          .replace(`cwd: ${fixture.cwd}`, `cwd: pi-session-sync://${fixture.portableName}`)
          .replace(parentPath, `pi-session-sync://sessions/${fixture.portableName}/parent.jsonl`),
      );

      const unchanged = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        machineId: "markdown-parent-hash-machine",
        now: 2_000,
      });
      expect(unchanged.copied).toBe(0);
      expect(unchanged.deleted).toBe(0);

      const syncParent = `pi-session-sync://sessions/${fixture.portableName}/parent.jsonl`;
      await writeFile(
        target,
        localText
          .replace(`cwd: ${fixture.cwd}`, `cwd: pi-session-sync://${fixture.portableName}`)
          .replace(parentPath, syncParent),
      );
      await utimes(target, 2, 2);
      const equivalent = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        machineId: "markdown-parent-hash-machine",
        now: 3_000,
      });
      expect(equivalent.copied).toBe(0);
      expect(await readFile(target, "utf8")).toContain(`parentSession: ${syncParent}`);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("preserves an out-of-root Markdown parentSession verbatim with a warning", async () => {
    const fixture = await makeFixture();
    const source = join(fixture.localTree, "notes.md");
    const rawParent = "/machine-specific/session.jsonl";
    const localText = [
      "---",
      `cwd: ${fixture.cwd}`,
      `parentSession: ${rawParent}`,
      "---",
      "body",
      "",
    ].join("\n");
    try {
      await writeFile(source, localText);
      await utimes(source, 1, 1);
      // v0.4.1: an out-of-root absolute parentSession cannot be encoded as a
      // portable path, so it is copied verbatim with a warning instead of
      // stopping the sync.
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 1_000,
      });
      expect(summary.copied).toBe(1);
      expect(
        summary.warnings.some((warning) =>
          warning.includes("Invalid local parentSession preserved verbatim"),
        ),
      ).toBe(true);
      const target = join(fixture.targetDir, "sessions", fixture.portableName, "notes.md");
      expect(await readFile(target, "utf8")).toContain(`parentSession: ${rawParent}`);
      // The local source keeps its own bytes; only canonical hashing normalizes
      // the equivalent representations.
      expect(await readFile(source, "utf8")).toBe(localText);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("accepts legal sync-URI Markdown parentSession in local files and preserves its bytes", async () => {
    const fixture = await makeFixture();
    const source = join(fixture.localTree, "notes.md");
    const syncParent = `pi-session-sync://sessions/${fixture.portableName}/parent.jsonl`;
    const localText = [
      "---",
      `cwd: ${fixture.cwd}`,
      `parentSession: ${syncParent}`,
      "description: keep-local-bytes",
      "---",
      "body",
      "",
    ].join("\n");
    try {
      await writeFile(source, localText);
      await utimes(source, 1, 1);
      const first = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 1_000,
      });
      expect(first.copied).toBe(1);
      const target = join(fixture.targetDir, "sessions", fixture.portableName, "notes.md");
      expect(await readFile(target, "utf8")).toContain(`parentSession: ${syncParent}`);
      // Idempotent second sync: the canonical hash made both sides equal, so
      // the preserved URI does not cause a rewrite or a deletion.
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 2_000,
      });
      expect(await readFile(target, "utf8")).toContain(`parentSession: ${syncParent}`);
      expect(await readFile(source, "utf8")).toBe(localText);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("re-encodes local Markdown parentSession using the current label for the same CWD", async () => {
    const fixture = await makeFixture();
    const cwd = join(homedir(), `pi-sync-md-alt-label-${Date.now()}`);
    const localTree = join(fixture.sessionsRoot, defaultSessionDirName(cwd));
    const treeName = portableSessionDirName(cwd);
    const alternateName = `ROOT${encodeURIComponent(toPosixAbsolute(cwd))}`;
    const source = join(localTree, "notes.md");
    const localText = [
      "---",
      `cwd: ${cwd}`,
      `parentSession: pi-session-sync://sessions/${alternateName}/parent.jsonl`,
      "description: keep-bytes",
      "---",
      "body",
      "",
    ].join("\n");
    try {
      expect(treeName === alternateName).toBe(false);
      await mkdir(localTree, { recursive: true });
      await writeFile(source, localText);
      await utimes(source, 1, 1);
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,
        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 1_000,
      });
      expect(summary.copied).toBe(1);
      expect(await readFile(source, "utf8")).toBe(localText);
      expect(
        await readFile(join(fixture.targetDir, "sessions", treeName, "notes.md"), "utf8"),
      ).toContain(`parentSession: pi-session-sync://sessions/${treeName}/parent.jsonl`);
    } finally {
      await cleanup(fixture.root);
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("resolves target-only absolute parentSession via nested target tree mappings", async () => {
    const fixture = await makeFixture();
    const parentCwd = join(fixture.root, "target-tree-parent");
    const parentLocalName = defaultSessionDirName(parentCwd);
    const parentName = portableSessionDirName(parentCwd);
    const parentPath = join(fixture.sessionsRoot, parentLocalName, "missing-parent.jsonl");
    const targetParentDir = join(fixture.targetDir, "sessions", parentName);
    const targetSourceDir = join(fixture.targetDir, "sessions", fixture.portableName);
    try {
      // The local sessions root is empty: every file below is target-only.
      await mkdir(targetParentDir, { recursive: true });
      await writeFile(
        join(targetParentDir, "session.jsonl"),
        `${JSON.stringify({ cwd: `pi-session-sync://${parentName}` })}\n`,
      );
      await mkdir(targetSourceDir, { recursive: true });
      const targetMarkdown = [
        "---",
        `cwd: pi-session-sync://${fixture.portableName}`,
        `parentSession: ${parentPath}`,
        "description: keep-absolute-bytes",
        "---",
        "body",
        "",
      ].join("\n");
      await writeFile(join(targetSourceDir, "notes.md"), targetMarkdown);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 1_000,
      });
      // Markdown output keeps the absolute bytes; validation resolved the
      // mapping from the target tree without any local parent file.
      expect(await readFile(join(targetSourceDir, "notes.md"), "utf8")).toContain(
        `parentSession: ${parentPath}`,
      );
      const localSource = join(fixture.localTree, "notes.md");
      expect(await readFile(localSource, "utf8")).toContain(`parentSession: ${parentPath}`);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("resolves target-only JSONL absolute parentSession via target flat directory mappings", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    const flatRoot = join(fixture.root, "target-flat-parent-sessions");
    const sourceCwd = join(fixture.root, "target-flat-source");
    const sourceName = portableSessionDirName(sourceCwd);
    const missingParent = join(flatRoot, "nested", "missing.jsonl");
    const targetFile = join(fixture.targetDir, "sessions", sourceName, "nested", "main.jsonl");
    try {
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(
        targetFile,
        `${JSON.stringify({
          cwd: `pi-session-sync://${sourceName}`,
          parentSession: missingParent,
        })}\n`,
      );
      await mkdir(flatRoot);
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        machineId: "target-flat-parent-machine",
        now: 1_000,
      });
      expect(summary.copied).toBe(1);
      // The parent file never exists locally; the URI resolved from the target
      // flat directory mapping and round-trips to an absolute local spelling.
      expect(JSON.parse(await readFile(targetFile, "utf8")).parentSession).toBe(missingParent);
      const localFile = join(flatRoot, "nested", "main.jsonl");
      expect(JSON.parse(await readFile(localFile, "utf8")).parentSession).toBe(missingParent);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("lets a live flat containing-directory mapping win over a stale exact mapping", async () => {
    const fixture = await makeFixture();
    const flatRoot = join(fixture.root, "stale-flat-exact-sessions");
    const liveCwd = join(fixture.root, "live-flat-project");
    const staleCwd = join(fixture.root, "stale-flat-project");
    const liveName = portableSessionDirName(liveCwd);
    const staleName = portableSessionDirName(staleCwd);
    const mainFile = join(flatRoot, "nested", "main.jsonl");
    const staleFile = join(flatRoot, "nested", "stale.jsonl");
    const secondFile = join(flatRoot, "nested", "second.jsonl");
    try {
      await mkdir(dirname(mainFile), { recursive: true });
      await writeFile(mainFile, `${JSON.stringify({ cwd: liveCwd })}\n`);
      await utimes(mainFile, 1, 1);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        machineId: "stale-flat-exact-machine",
        now: 1_000,
      });

      await writeFile(staleFile, `${JSON.stringify({ cwd: staleCwd })}\n`);
      await utimes(staleFile, 2, 2);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        machineId: "stale-flat-exact-machine",
        now: 2_000,
      });

      // Delete the stale file on both sides; its exact mapping stays in state
      // with a tombstone.
      await rm(staleFile);
      await rm(join(fixture.targetDir, "sessions", staleName, "nested", "stale.jsonl"));
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        machineId: "stale-flat-exact-machine",
        now: 3_000,
      });

      // A new live file in the same directory references the old path.
      await writeFile(
        secondFile,
        `${JSON.stringify({
          cwd: liveCwd,
          parentSession: join(flatRoot, "nested", "stale.jsonl"),
        })}\n`,
      );
      await utimes(secondFile, 4, 4);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        machineId: "stale-flat-exact-machine",
        now: 4_000,
      });

      // The current unambiguous live containing-directory mapping (liveName)
      // wins; the tombstoned exact mapping must not override it.
      expect(
        JSON.parse(
          await readFile(
            join(fixture.targetDir, "sessions", liveName, "nested", "second.jsonl"),
            "utf8",
          ),
        ).parentSession,
      ).toBe(`pi-session-sync://sessions/${liveName}/nested/stale.jsonl`);
      await expect(
        readFile(join(fixture.targetDir, "sessions", staleName, "nested", "second.jsonl"), "utf8"),
      ).rejects.toThrow();
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("ignores empty and unknown-only alternate target trees for the same CWD", async () => {
    const fixture = await makeFixture();
    const cwd = join(homedir(), `pi-sync-empty-alt-tree-${Date.now()}`);
    const localTree = join(fixture.sessionsRoot, defaultSessionDirName(cwd));
    const localFile = join(localTree, "session.jsonl");
    const localMarkdown = join(localTree, "notes.md");
    const liveName = portableSessionDirName(cwd);
    const alternateName = `ROOT${encodeURIComponent(toPosixAbsolute(cwd))}`;
    const secondaryCwd = join(homedir(), `pi-sync-empty-alt-secondary-${Date.now()}`);
    const secondaryTree = join(fixture.sessionsRoot, defaultSessionDirName(secondaryCwd));
    const secondaryFile = join(secondaryTree, "session.jsonl");
    const options = {
      sessionsRoot: fixture.sessionsRoot,
      targetDir: fixture.targetDir,
      machineId: "empty-alt-tree-machine",
    };
    try {
      expect(liveName === alternateName).toBe(false);
      await mkdir(localTree, { recursive: true });
      await writeFile(localFile, `${JSON.stringify({ cwd, value: "base" })}\n`);
      await utimes(localFile, 1, 1);
      await writeFile(localMarkdown, ["---", `cwd: ${cwd}`, "---", "body", ""].join("\n"));
      await utimes(localMarkdown, 1, 1);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,
        ...options,
        now: 2_000,
      });

      // An empty alternate-label tree must not block an unrelated sync.
      await mkdir(join(fixture.targetDir, "sessions", alternateName), { recursive: true });
      await mkdir(join(fixture.targetDir, "sessions", `${alternateName}-unknown`), {
        recursive: true,
      });
      await writeFile(
        join(fixture.targetDir, "sessions", `${alternateName}-unknown`, "ignored.txt"),
        "x\n",
      );
      await mkdir(secondaryTree, { recursive: true });
      await writeFile(secondaryFile, `${JSON.stringify({ cwd: secondaryCwd, value: "other" })}\n`);
      await utimes(secondaryFile, 3, 3);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,
        ...options,
        now: 4_000,
      });

      // The same alternate root becomes unknown-only; it must still stay
      // outside mapping and cleanup, including when a live file is deleted.
      const ignoredAlternateFile = join(
        fixture.targetDir,
        "sessions",
        alternateName,
        "ignored.txt",
      );
      await writeFile(ignoredAlternateFile, "untouched alternate content\n");
      await rm(localMarkdown);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,
        ...options,
        now: 5_000,
      });
      expect((await lstat(join(fixture.targetDir, "sessions", alternateName))).isDirectory()).toBe(
        true,
      );
      expect(
        JSON.parse(
          await readFile(join(fixture.targetDir, "sessions", liveName, "session.jsonl"), "utf8"),
        ).cwd,
      ).toBe(`pi-session-sync://${liveName}`);
      expect(await readFile(ignoredAlternateFile, "utf8")).toBe("untouched alternate content\n");
      // The unrelated unknown-only tree with content stays ignored too.
      expect(
        await readFile(
          join(fixture.targetDir, "sessions", `${alternateName}-unknown`, "ignored.txt"),
          "utf8",
        ),
      ).toBe("x\n");
    } finally {
      await cleanup(fixture.root);
      await rm(cwd, { recursive: true, force: true });
      await rm(secondaryCwd, { recursive: true, force: true });
    }
  });

  it("rejects cross-platform-unsafe local files before writing anything", async () => {
    const fixture = await makeFixture();
    const unsafe = join(fixture.localTree, "con.md");
    const safe = join(fixture.localTree, "notes.md");
    try {
      await writeFile(unsafe, "unsafe\n");
      await utimes(unsafe, 1, 1);
      await writeFile(safe, ["---", `cwd: ${fixture.cwd}`, "---", "body", ""].join("\n"));
      await utimes(safe, 1, 1);
      await expect(
        syncSessions({
          missionsRoot: fixture.missionsRoot,

          sessionsRoot: fixture.sessionsRoot,
          targetDir: fixture.targetDir,
          now: 1_000,
        }),
      ).rejects.toThrow(/Unsafe cross-platform/);
      // The whole sync aborts before writes: the safe sibling was not copied
      // and no state file was created.
      await expect(
        readFile(join(fixture.targetDir, "sessions", fixture.portableName, "notes.md"), "utf8"),
      ).rejects.toThrow();
      await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).rejects.toThrow();
      expect(await readFile(safe, "utf8")).toBe(
        ["---", `cwd: ${fixture.cwd}`, "---", "body", ""].join("\n"),
      );
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("rejects Windows-invalid printable characters in POSIX session paths", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    try {
      for (const unsafeCharacter of ["<", ">", '"', "|", "?", "*", "\\"]) {
        await rm(fixture.localTree, { recursive: true, force: true });
        await mkdir(fixture.localTree, { recursive: true });
        const unsafe = join(fixture.localTree, `bad${unsafeCharacter}name.jsonl`);
        await writeFile(unsafe, `${JSON.stringify({ cwd: fixture.cwd })}\n`);
        await utimes(unsafe, 1, 1);
        await expect(
          syncSessions({
            missionsRoot: fixture.missionsRoot,

            sessionsRoot: fixture.sessionsRoot,
            targetDir: fixture.targetDir,
            now: 1_000,
          }),
        ).rejects.toThrow(/Unsafe cross-platform/);
      }
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("rejects POSIX backslashes in synchronized filenames before any writes", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    try {
      const filename = "literal\\name.jsonl";
      await writeFile(
        join(fixture.localTree, filename),
        `${JSON.stringify({ cwd: fixture.cwd })}\n`,
      );
      // Synchronized child relative filenames may not carry a literal
      // backslash; the sync must fail before staging or writing anything.
      await expect(
        syncSessions({
          missionsRoot: fixture.missionsRoot,

          sessionsRoot: fixture.sessionsRoot,
          targetDir: fixture.targetDir,
          now: 9_500,
        }),
      ).rejects.toThrow(/Unsafe cross-platform/);
      await expect(
        readFile(join(fixture.targetDir, "sessions", fixture.portableName, filename), "utf8"),
      ).rejects.toThrow();
      await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).rejects.toThrow();
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("round-trips literal POSIX backslashes in cwd values", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    const cwd = join(fixture.root, "literal\\cwd");
    const localTree = join(fixture.sessionsRoot, defaultSessionDirName(cwd));
    const localFile = join(localTree, "session.jsonl");
    const portableName = portableSessionDirName(cwd);
    const targetFile = join(fixture.targetDir, "sessions", portableName, "session.jsonl");
    try {
      await mkdir(localTree, { recursive: true });
      await writeFile(localFile, `${JSON.stringify({ cwd, value: "local" })}\n`);
      await utimes(localFile, 1, 1);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 2_000,
      });
      expect(JSON.parse(await readFile(targetFile, "utf8"))).toEqual({
        cwd: `pi-session-sync://${portableName}`,
        value: "local",
      });

      await writeFile(
        targetFile,
        `${JSON.stringify({ cwd: `pi-session-sync://${portableName}`, value: "target" })}\n`,
      );
      await utimes(targetFile, 2, 2);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 3_000,
      });
      expect(JSON.parse(await readFile(localFile, "utf8"))).toEqual({ cwd, value: "target" });
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("syncs POSIX-only cwd characters in generated local roots to safe portable names", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    for (const unsafeCharacter of ["?", "*"]) {
      const cwd = join(fixture.root, `unsafe${unsafeCharacter}dir`);
      const localTree = join(fixture.sessionsRoot, defaultSessionDirName(cwd));
      try {
        await mkdir(localTree, { recursive: true });
        await writeFile(join(localTree, "session.jsonl"), `${JSON.stringify({ cwd })}\n`);
        const summary = await syncSessions({
          missionsRoot: fixture.missionsRoot,
          sessionsRoot: fixture.sessionsRoot,
          targetDir: fixture.targetDir,
          now: 1_000,
        });
        expect(summary.copied).toBe(1);
        const targetName = portableSessionDirName(cwd);
        expect(/[?*]/.test(targetName)).toBe(false);
        const target = JSON.parse(
          await readFile(join(fixture.targetDir, "sessions", targetName, "session.jsonl"), "utf8"),
        ) as { cwd: string };
        expect(target.cwd).toBe(`pi-session-sync://${targetName}`);
      } finally {
        await rm(localTree, { recursive: true, force: true });
      }
    }
    await cleanup(fixture.root);
  });

  it("uses target tree names for target-only sessions and warns on ignored entries", async () => {
    const fixture = await makeFixture();
    try {
      const targetTree = join(fixture.targetDir, "sessions", fixture.portableName);
      await mkdir(targetTree);
      await writeFile(
        join(targetTree, "target.jsonl"),
        `${JSON.stringify({ type: "session", cwd: `pi-session-sync://${fixture.portableName}` })}\n`,
      );
      await writeFile(join(fixture.targetDir, "sessions", "README.txt"), "ignored\n");
      await symlink(targetTree, join(fixture.targetDir, "sessions", "linked"), "dir");
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 10_000,
      });
      expect(summary.warnings.some((warning) => warning.includes("README.txt"))).toBe(true);
      expect(summary.warnings.some((warning) => warning.includes("linked"))).toBe(true);
      const localFile = join(
        fixture.sessionsRoot,
        defaultSessionDirName(fixture.cwd),
        "target.jsonl",
      );
      expect(JSON.parse(await readFile(localFile, "utf8")).cwd).toBe(fixture.cwd);
      await writeFile(join(targetTree, "plain.md"), "target-only plain\n");
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 10_001_000,
      });
      expect(await readFile(join(fixture.localTree, "plain.md"), "utf8")).toBe(
        "target-only plain\n",
      );
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("rejects reserved state filename labels before first sync writes", async () => {
    const fixture = await makeFixture();
    try {
      await writeFile(
        join(fixture.localTree, "session.jsonl"),
        `${JSON.stringify({ cwd: fixture.cwd })}\n`,
      );
      await expect(
        syncSessions({
          missionsRoot: fixture.missionsRoot,

          sessionsRoot: fixture.sessionsRoot,
          targetDir: fixture.targetDir,
          namingOptions: { homeLabel: STATE_FILE_NAME },
          now: 9_999,
        }),
      ).rejects.toThrow(/reserved/);
      await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).rejects.toThrow();
      expect(await readdir(join(fixture.targetDir, "sessions"))).toEqual([]);
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("ignores malformed and unknown default-layout roots during unrelated cleanup", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    const malformedRoot = join(fixture.sessionsRoot, "--malformed:name--");
    const malformedFile = join(malformedRoot, "ignored.jsonl");
    const unknownRoot = join(fixture.sessionsRoot, "--unknown--");
    const validFile = join(fixture.localTree, "valid.jsonl");
    try {
      await mkdir(malformedRoot, { recursive: true });
      await writeFile(malformedFile, `${JSON.stringify({ cwd: fixture.cwd })}\n`);
      await mkdir(unknownRoot);
      await writeFile(validFile, `${JSON.stringify({ cwd: fixture.cwd })}\n`);
      const first = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 10_000,
      });
      expect(first.warnings.some((warning) => warning.includes(malformedRoot))).toBe(true);
      // An empty (or hidden-only) unknown directory is not an unknown entry:
      // it holds nothing to ignore, so it stays silent (v0.4.1).
      expect(first.warnings.some((warning) => warning.includes(unknownRoot))).toBe(false);
      await expect(
        readFile(
          join(fixture.targetDir, "sessions", fixture.portableName, "ignored.jsonl"),
          "utf8",
        ),
      ).rejects.toThrow();

      await rm(validFile);
      await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 11_000,
      });
      expect((await lstat(malformedRoot)).isDirectory()).toBe(true);
      expect((await lstat(unknownRoot)).isDirectory()).toBe(true);
      expect(await readFile(malformedFile, "utf8")).toContain(fixture.cwd);
      // Unknown roots are not represented in the mapping-free state schema.
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("preserves malformed target cwd with a warning during nested staging", async () => {
    const fixture = await makeFixture();
    try {
      const targetTree = join(fixture.targetDir, "sessions", fixture.portableName);
      const targetFile = join(targetTree, "malformed.jsonl");
      await mkdir(targetTree);
      const malformedCwd = `pi-session-sync://${fixture.portableName}%00cwd`;
      const original = `${JSON.stringify({ cwd: malformedCwd })}\n`;
      await writeFile(targetFile, original);
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 10_000,
      });
      expect(summary.copied).toBe(1);
      expect(
        summary.warnings.some((warning) =>
          warning.includes("Invalid target cwd value preserved verbatim"),
        ),
      ).toBe(true);
      // Placement comes from the target tree's portable name (nested).
      const localFile = join(fixture.localTree, "malformed.jsonl");
      const localContent = await readFile(localFile, "utf8");
      expect(localContent).toBe(original);
      expect((JSON.parse(localContent) as { cwd: string }).cwd).toBe(malformedCwd);
      await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).resolves.toContain(
        "malformed.jsonl",
      );
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("preserves malformed target cwd with a warning during flat staging", async () => {
    const fixture = await makeFixture();
    const flatRoot = join(fixture.root, "malformed-flat-sessions");
    try {
      await mkdir(flatRoot);
      const targetTree = join(fixture.targetDir, "sessions", fixture.portableName);
      const targetFile = join(targetTree, "malformed.jsonl");
      await mkdir(targetTree);
      const malformedCwd = `pi-session-sync://${fixture.portableName}%01cwd`;
      const original = `${JSON.stringify({ cwd: malformedCwd })}\n`;
      await writeFile(targetFile, original);
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,

        sessionsRoot: flatRoot,
        targetDir: fixture.targetDir,
        layout: "flat",
        now: 10_001,
      });
      expect(summary.copied).toBe(1);
      expect(
        summary.warnings.some((warning) =>
          warning.includes("Invalid target cwd value preserved verbatim"),
        ),
      ).toBe(true);
      // Flat placement uses the tree's portable mapping: sessionsRoot/<rel>.
      const localFile = join(flatRoot, "malformed.jsonl");
      expect(await readFile(localFile, "utf8")).toBe(original);
      await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).resolves.toContain(
        "malformed.jsonl",
      );
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("preserves unsafe parent URI segments on target source with a warning", async () => {
    const fixture = await makeFixture();
    const targetFile = join(
      fixture.targetDir,
      "sessions",
      fixture.portableName,
      "bad-parent.jsonl",
    );
    const original = `${JSON.stringify({
      type: "session",
      id: "bad-parent",
      cwd: `pi-session-sync://${fixture.portableName}`,
      parentSession: `pi-session-sync://sessions/${fixture.portableName}/bad%01name.jsonl`,
    })}\n`;
    try {
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, original);
      // v0.4.2: a relative segment that percent-decodes to a control character
      // is malformed current-format content preserved verbatim with a bounded
      // warning instead of stopping the sync.
      const summary = await syncSessions({
        missionsRoot: fixture.missionsRoot,
        sessionsRoot: fixture.sessionsRoot,
        targetDir: fixture.targetDir,
        now: 10_002,
      });
      expect(summary.copied).toBe(1);
      expect(
        summary.warnings.some((warning) =>
          warning.includes("Malformed pi-session-sync value preserved verbatim"),
        ),
      ).toBe(true);
      expect(await readFile(targetFile, "utf8")).toBe(original);
      const local = JSON.parse(
        await readFile(join(fixture.localTree, "bad-parent.jsonl"), "utf8"),
      ) as { cwd: string; parentSession: string };
      expect(local.cwd).toBe(fixture.cwd);
      expect(local.parentSession).toBe(
        `pi-session-sync://sessions/${fixture.portableName}/bad%01name.jsonl`,
      );
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("rejects foreign Windows ROOT target names before nested and flat staging", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    const flatRoot = join(fixture.root, "foreign-flat-sessions");
    const foreignNames = ["ROOTD%3A%2Frepo", "ROOT%2F%2Fserver%2Fshare%2Frepo"];
    try {
      await mkdir(flatRoot);
      for (const layout of ["nested", "flat"] as const) {
        const sessionsRoot = layout === "nested" ? fixture.sessionsRoot : flatRoot;
        for (const foreignName of foreignNames) {
          const targetTree = join(fixture.targetDir, "sessions", foreignName);
          const targetFile = join(targetTree, "foreign.jsonl");
          await mkdir(targetTree);
          await writeFile(
            targetFile,
            `${JSON.stringify({ type: "session", id: "foreign", cwd: `pi-session-sync://${foreignName}` })}\n`,
          );
          await expect(
            syncSessions({
              missionsRoot: fixture.missionsRoot,

              sessionsRoot,
              targetDir: fixture.targetDir,
              layout,
              now: 10_100,
            }),
          ).rejects.toThrow(/native local absolute path/);
          expect(await readFile(targetFile, "utf8")).toContain(foreignName);
          await expect(
            readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8"),
          ).rejects.toThrow();
          await rm(targetTree, { recursive: true, force: true });
        }
      }
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("rejects foreign Windows-shaped extra ROOT target names but preserves file-level cwd", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeFixture();
    const flatRoot = join(fixture.root, "foreign-extra-flat-sessions");
    const namingOptions = {
      homeLabel: "HOME",
      rootLabel: "ROOT",
      extraPrefixes: { "C:/foreign/repo": "WIN" },
    };
    try {
      await mkdir(flatRoot);
      // A target TREE whose own name decodes to foreign Windows syntax is
      // rejected before any write; a file-level cwd that cannot decode under
      // the configured labels is preserved verbatim with the new
      // target-to-local leniency and copied back via the tree mapping.
      const foreignTree = {
        rootName: "WIN%2Fproject",
        content: `${JSON.stringify({ type: "session", id: "foreign" })}\n`,
      };
      const decodableTree = {
        rootName: "ROOT%2Ftmp%2Fforeign-tree",
        content: `${JSON.stringify({
          type: "session",
          id: "foreign",
          cwd: "pi-session-sync://WIN%2Fproject",
        })}\n`,
      };
      for (const layout of ["nested", "flat"] as const) {
        const sessionsRoot = layout === "nested" ? fixture.sessionsRoot : flatRoot;

        const foreignTreePath = join(fixture.targetDir, "sessions", foreignTree.rootName);
        const foreignFile = join(foreignTreePath, "foreign.jsonl");
        await mkdir(foreignTreePath);
        await writeFile(foreignFile, foreignTree.content);
        await expect(
          syncSessions({
            missionsRoot: fixture.missionsRoot,

            sessionsRoot,
            targetDir: fixture.targetDir,
            layout,
            namingOptions,
            now: 10_200,
          }),
        ).rejects.toThrow(/native local absolute path/);
        expect(await readFile(foreignFile, "utf8")).toBe(foreignTree.content);
        await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).rejects.toThrow();
        await rm(foreignTreePath, { recursive: true, force: true });

        const decodableTreePath = join(fixture.targetDir, "sessions", decodableTree.rootName);
        const decodableFile = join(decodableTreePath, "foreign.jsonl");
        await mkdir(decodableTreePath);
        await writeFile(decodableFile, decodableTree.content);
        const summary = await syncSessions({
          missionsRoot: fixture.missionsRoot,

          sessionsRoot,
          targetDir: fixture.targetDir,
          layout,
          namingOptions,
          now: 10_201,
        });
        expect(summary.copied).toBe(1);
        expect(
          summary.warnings.some((warning) =>
            warning.includes("Invalid target cwd value preserved verbatim"),
          ),
        ).toBe(true);
        const localFile = join(
          layout === "nested"
            ? join(fixture.sessionsRoot, defaultSessionDirName("/tmp/foreign-tree"))
            : flatRoot,
          "foreign.jsonl",
        );
        expect(await readFile(localFile, "utf8")).toBe(decodableTree.content);
        await expect(readFile(join(fixture.targetDir, STATE_FILE_NAME), "utf8")).resolves.toContain(
          "foreign.jsonl",
        );
        await rm(decodableTreePath, { recursive: true, force: true });
        // Reset the shared state file so the next layout starts clean again.
        await rm(join(fixture.targetDir, STATE_FILE_NAME), { force: true });
      }
    } finally {
      await cleanup(fixture.root);
    }
  });
});

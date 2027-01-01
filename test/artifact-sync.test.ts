/// <reference types="node" />
/// <reference path="./vitest-shim.d.ts" />

import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { portableSessionDirName } from "../src/portable-name.ts";
import { syncSessions } from "../src/sync.ts";

import { cleanup, makeFixture } from "./sync-fixture.ts";

const BLOB_A = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x80, 0x7f]);
const BLOB_B = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);

async function writeSession(path: string, cwd: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify({ type: "session", id: "s1", cwd })}\n`);
}

async function makeNestedFixture() {
  const fixture = await makeFixture();
  const sessionDir = join(fixture.localTree, "session");
  await writeSession(join(fixture.localTree, "session.jsonl"), fixture.cwd);
  await mkdir(join(sessionDir, "local"), { recursive: true });
  await mkdir(join(sessionDir, "blobs"), { recursive: true });
  const localLog = join(sessionDir, "local", "0.log");
  const blob = join(sessionDir, "blobs", "b1");
  await writeFile(localLog, `full output\n${fixture.cwd}/project.txt\n`);
  await writeFile(blob, BLOB_A);
  return { ...fixture, sessionDir, localLog, blob };
}

function artifactSyncPromise(
  fixture: Awaited<ReturnType<typeof makeFixture>>,
  now: number,
  layout: "nested" | "flat" = "nested",
  sessionsRoot = fixture.sessionsRoot,
) {
  return syncSessions({
    missionsRoot: fixture.missionsRoot,
    sessionsRoot,
    targetDir: fixture.targetDir,
    layout,
    now,
  });
}

describe("omp session artifact sync", () => {
  it("copies local/ and blobs/ byte-for-byte in both directions without rewriting", async () => {
    const fixture = await makeNestedFixture();
    try {
      const logBytes = await readFile(fixture.localLog);
      const first = await artifactSyncPromise(fixture, 1_000);
      expect(first.copied).toBe(3);
      expect(
        first.warnings.some((warning) => warning.includes("Ignored unknown session file")),
      ).toBe(false);

      const targetTree = join(fixture.targetDir, "sessions", fixture.portableName);
      const targetLog = join(targetTree, "session", "local", "0.log");
      const targetBlob = join(targetTree, "session", "blobs", "b1");
      expect(await readFile(targetLog)).toEqual(logBytes);
      expect(await readFile(targetBlob)).toEqual(BLOB_A);

      await writeFile(targetBlob, BLOB_B);
      await utimes(targetBlob, 2, 2);
      const second = await artifactSyncPromise(fixture, 3_000);
      expect(second.copied).toBe(1);
      expect(await readFile(fixture.blob)).toEqual(BLOB_B);

      const localLogUpdate = "updated full output\n";
      await writeFile(fixture.localLog, localLogUpdate);
      await utimes(fixture.localLog, 4, 4);
      const third = await artifactSyncPromise(fixture, 5_000);
      expect(third.copied).toBe(1);
      expect(await readFile(targetLog, "utf8")).toBe(localLogUpdate);

      await rm(fixture.blob);
      await artifactSyncPromise(fixture, 6_000);
      await expect(readFile(targetBlob)).rejects.toThrow();
    } finally {
      await cleanup(fixture.root);
    }
  });

  it("syncs flat-layout session artifacts using their owning session mapping", async () => {
    const fixture = await makeFixture();
    try {
      const sessionsRoot = join(fixture.root, "flat-sessions");
      const stem = "2027-01-01T00-00-00-000Z_flat-session";
      const sessionFile = join(sessionsRoot, `${stem}.jsonl`);
      const localLog = join(sessionsRoot, stem, "local", "0.log");
      const blob = join(sessionsRoot, stem, "blobs", "b1");
      await mkdir(join(sessionsRoot, stem, "local"), { recursive: true });
      await mkdir(join(sessionsRoot, stem, "blobs"), { recursive: true });
      await writeSession(sessionFile, fixture.cwd);
      await writeFile(localLog, "flat full output\n");
      await writeFile(blob, BLOB_A);

      const first = await artifactSyncPromise(fixture, 1_000, "flat", sessionsRoot);
      expect(first.copied).toBe(3);
      expect(
        first.warnings.some((warning) => warning.includes("Ignored unknown session file")),
      ).toBe(false);

      const targetTree = join(fixture.targetDir, "sessions", portableSessionDirName(fixture.cwd));
      const targetLog = join(targetTree, stem, "local", "0.log");
      const targetBlob = join(targetTree, stem, "blobs", "b1");
      expect(await readFile(targetLog, "utf8")).toBe("flat full output\n");
      expect(await readFile(targetBlob)).toEqual(BLOB_A);

      await writeFile(targetLog, "flat updated\n");
      await utimes(targetLog, 2, 2);
      const second = await artifactSyncPromise(fixture, 3_000, "flat", sessionsRoot);
      expect(second.copied).toBe(1);
      expect(await readFile(localLog, "utf8")).toBe("flat updated\n");
    } finally {
      await cleanup(fixture.root);
    }
  });
});

import { test, expect, describe } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellsLog } from "../src/shells";

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "supergit-shells-"));
  await writeFile(
    join(dir, "peer-identity.json"),
    JSON.stringify({ id: "test-shell-identity", label: "Test" }),
  );
  return dir;
}

describe("ShellsLog", () => {
  test("creates the shells/ directory on open and starts empty", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    const entries = await readdir(log.dir);
    expect(entries).toEqual([]);
    expect(log.dir).toBe(join(ws, "shells"));
  });

  test("open is idempotent — second call doesn't throw if the dir exists", async () => {
    const ws = await tempWorkspace();
    await ShellsLog.open(ws);
    // The second open MUST NOT error out — daemon restart hits this path.
    const again = await ShellsLog.open(ws);
    expect(again.dir).toBe(join(ws, "shells"));
  });

  test("writeHeader persists a header line in <termId>.jsonl", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t-abc-123",
      wt: "/Users/me/git/foo",
      spawnCwd: "/Users/me/git/foo",
      createdAt: "2026-05-13T01:00:00Z",
    });
    const file = await readFile(join(log.dir, "t-abc-123.jsonl"), "utf-8");
    const parsed = JSON.parse(file.trim());
    expect(parsed.kind).toBe("header");
    expect(parsed.termId).toBe("t-abc-123");
    expect(parsed.wt).toBe("/Users/me/git/foo");
  });

  test("readHeader round-trips the written header", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    const h = {
      kind: "header" as const,
      termId: "t-abc-123",
      wt: "/x",
      spawnCwd: "/x",
      createdAt: "2026-05-13T01:00:00Z",
    };
    await log.writeHeader(h);
    expect(await log.readHeader("t-abc-123")).toEqual(h);
  });

  test("readHeader returns null for an unknown termId", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    expect(await log.readHeader("not-there")).toBeNull();
  });

  test("listHeaders enumerates every shell file in the dir", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "a",
      wt: "/x",
      spawnCwd: "/x",
      createdAt: "t1",
    });
    await log.writeHeader({
      kind: "header",
      termId: "b",
      wt: "/y",
      spawnCwd: "/y",
      createdAt: "t2",
    });
    const all = await log.listHeaders();
    expect(all.map((h) => h.termId).sort()).toEqual(["a", "b"]);
  });

  test("shell picker summaries track appends, replacements, and removals after a warm read", async () => {
    const log = await ShellsLog.open(await tempWorkspace());
    const header = { kind: "header", termId: "picker", wt: "/work", spawnCwd: "/work", createdAt: "t0" } as const;
    const path = join(log.dir, "picker.jsonl");
    const list = () => log.listSummaries();
    await log.writeHeader(header);
    expect(await list()).toEqual([{ header, summary: { count: 0 } }]);
    await log.append(header.termId, { kind: "cmd", ts: "t1", line: "npm run dev", cwd: "/work" });
    const populated = [{ header, summary: { count: 1, lastLine: "npm run dev", lastTs: "t1" } }];
    expect(await list()).toEqual(populated);
    expect(await list()).toEqual(populated);
    const replacement = { ...header, wt: "/next", spawnCwd: "/next" };
    await writeFile(path, JSON.stringify(replacement) + "\n");
    expect(await list()).toEqual([{ header: replacement, summary: { count: 0 } }]);
    await unlink(path);
    expect(await list()).toEqual([]);
    await log.writeHeader(header);
    expect(await list()).toEqual([{ header, summary: { count: 0 } }]);
  });

  test("listHeaders ignores files whose first line isn't a valid header", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    // Direct write of garbage so we don't go through writeHeader.
    await (
      await import("node:fs/promises")
    ).writeFile(join(log.dir, "garbage.jsonl"), "not json\n");
    await writeFile(join(log.dir, "invalid..name.jsonl"), "not json\n");
    expect(await log.listHeaders()).toEqual([]);
  });

  test("rejects path-traversal termIds", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await expect(
      log.writeHeader({
        kind: "header",
        termId: "../escape",
        wt: "/x",
        spawnCwd: "/x",
        createdAt: "t",
      }),
    ).rejects.toThrow(/invalid termId/);
  });

  test("append writes exit entries that survive alongside the header", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t",
      wt: "/x",
      spawnCwd: "/x",
      createdAt: "t-now",
    });
    await log.append("t", { kind: "exit", ts: "t-later", code: 0 });
    const text = await readFile(join(log.dir, "t.jsonl"), "utf-8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).kind).toBe("header");
    expect(JSON.parse(lines[1]!).kind).toBe("exit");
  });

  test("readTranscript reconstructs header + commands + exit + lastCwd", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t",
      wt: "/wt",
      spawnCwd: "/wt",
      createdAt: "t0",
    });
    await log.append("t", { kind: "cmd", ts: "t1", line: "ls", cwd: "/wt" });
    await log.append("t", {
      kind: "cmd",
      ts: "t2",
      line: "cd sub && echo hi",
      cwd: "/wt/sub",
    });
    await log.append("t", { kind: "exit", ts: "t3", code: 0 });

    const tr = await log.readTranscript("t");
    expect(tr).not.toBeNull();
    expect(tr!.header.termId).toBe("t");
    expect(tr!.cmds.map((c) => c.line)).toEqual(["ls", "cd sub && echo hi"]);
    expect(tr!.exit?.code).toBe(0);
    // Last cwd should reflect where the user `cd`-ed to, not the spawn dir.
    expect(tr!.lastCwd).toBe("/wt/sub");
  });

  test("readTranscript falls back to spawnCwd when no cmds were captured", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t",
      wt: "/wt",
      spawnCwd: "/wt",
      createdAt: "t0",
    });
    const tr = await log.readTranscript("t");
    expect(tr).not.toBeNull();
    expect(tr!.cmds).toEqual([]);
    expect(tr!.lastCwd).toBe("/wt");
  });

  test("readTranscript returns null for an unknown termId", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    expect(await log.readTranscript("nope")).toBeNull();
  });

  test("cmdSummary reports count plus the latest cmd line and timestamp", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t",
      wt: "/wt",
      spawnCwd: "/wt",
      createdAt: "t0",
    });
    expect(await log.cmdSummary("t")).toEqual({ count: 0 });
    await log.append("t", { kind: "cmd", ts: "t1", line: "ls", cwd: "/wt" });
    await log.append("t", { kind: "cmd", ts: "t2", line: "pwd", cwd: "/wt" });
    await log.append("t", { kind: "exit", ts: "t3", code: 0 });
    expect(await log.cmdSummary("t")).toEqual({
      count: 2,
      lastLine: "pwd",
      lastTs: "t2",
    });
  });

  test("cmdSummary returns count 0 for an unknown termId", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    expect(await log.cmdSummary("nope")).toEqual({ count: 0 });
  });

  test("cmdSummary reflects newly-appended cmd entries (cache invalidates on file change)", async () => {
    const ws = await tempWorkspace();
    const log = await ShellsLog.open(ws);
    await log.writeHeader({
      kind: "header",
      termId: "t",
      wt: "/wt",
      spawnCwd: "/wt",
      createdAt: "t0",
    });
    expect(await log.cmdSummary("t")).toEqual({ count: 0 });
    // Same termId is requested again after an append — the cached
    // result MUST NOT be returned (we'd miss the new cmd line otherwise).
    // Filesystem mtime resolution can be coarse (1s on some filesystems),
    // so we wait a tick to guarantee the new mtime differs.
    await new Promise((r) => setTimeout(r, 10));
    await log.append("t", { kind: "cmd", ts: "t1", line: "ls", cwd: "/wt" });
    expect(await log.cmdSummary("t")).toEqual({
      count: 1,
      lastLine: "ls",
      lastTs: "t1",
    });
    await new Promise((r) => setTimeout(r, 10));
    await log.append("t", { kind: "cmd", ts: "t2", line: "pwd", cwd: "/wt" });
    expect(await log.cmdSummary("t")).toEqual({
      count: 2,
      lastLine: "pwd",
      lastTs: "t2",
    });
  });

  describe("Resume carry-over (writeHeader with previousTermId)", () => {
    test("new file contains prior cmd lines + a resume marker + new header", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      // Seed prior session: header + two cmds + exit
      await log.writeHeader({
        kind: "header",
        termId: "t-prev",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      await log.append("t-prev", {
        kind: "cmd",
        ts: "t1",
        line: "ls",
        cwd: "/w",
      });
      await log.append("t-prev", {
        kind: "cmd",
        ts: "t2",
        line: "pwd",
        cwd: "/w",
      });
      await log.append("t-prev", { kind: "exit", ts: "t3", code: 0 });

      // Resume into a new shell, passing the prior termId.
      await log.writeHeader(
        {
          kind: "header",
          termId: "t-new",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "2026-05-13T01:00:00Z",
        },
        "t-prev",
      );

      const content = await readFile(join(log.dir, "t-new.jsonl"), "utf-8");
      const lines = content
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      // Expected order: carried cmds → resume marker → new header.
      // Prior header and exit are NOT carried (would confuse readTranscript).
      expect(lines.map((l) => l.kind)).toEqual([
        "cmd",
        "cmd",
        "resume",
        "header",
      ]);
      expect(lines[0].line).toStartWith("enc:v1:");
      expect(lines[1].line).toStartWith("enc:v1:");
      expect(lines[2].fromTermId).toBe("t-prev");
      expect(lines[3].termId).toBe("t-new");
    });

    test("readTranscript on the resumed file shows carried cmds under the new header", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t-prev",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      await log.append("t-prev", {
        kind: "cmd",
        ts: "t1",
        line: "ls",
        cwd: "/w",
      });
      await log.writeHeader(
        {
          kind: "header",
          termId: "t-new",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "2026-05-13T01:00:00Z",
        },
        "t-prev",
      );
      await log.append("t-new", {
        kind: "cmd",
        ts: "t2",
        line: "pwd",
        cwd: "/w",
      });

      const t = await log.readTranscript("t-new");
      expect(t).not.toBeNull();
      expect(t!.header.termId).toBe("t-new"); // new header wins, not carried
      expect(t!.cmds.map((c) => c.line)).toEqual(["ls", "pwd"]);
      expect(t!.exit).toBeNull(); // no exit yet — resume is still alive
      expect(t!.lastCwd).toBe("/w");
    });

    test("chains across multiple resumes — order preserved", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      // Session A
      await log.writeHeader({
        kind: "header",
        termId: "A",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      await log.append("A", {
        kind: "cmd",
        ts: "a1",
        line: "echo A",
        cwd: "/w",
      });
      // Resume → Session B
      await log.writeHeader(
        {
          kind: "header",
          termId: "B",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "2026-05-13T01:00:00Z",
        },
        "A",
      );
      await log.append("B", {
        kind: "cmd",
        ts: "b1",
        line: "echo B",
        cwd: "/w",
      });
      // Resume → Session C
      await log.writeHeader(
        {
          kind: "header",
          termId: "C",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "2026-05-13T02:00:00Z",
        },
        "B",
      );
      await log.append("C", {
        kind: "cmd",
        ts: "c1",
        line: "echo C",
        cwd: "/w",
      });

      const t = await log.readTranscript("C");
      expect(t).not.toBeNull();
      expect(t!.cmds.map((c) => c.line)).toEqual([
        "echo A",
        "echo B",
        "echo C",
      ]);
      expect(t!.header.termId).toBe("C");
    });

    test("missing prior file is a no-op (just writes the new header)", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader(
        {
          kind: "header",
          termId: "t-new",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "2026-05-13T00:00:00Z",
        },
        "t-does-not-exist",
      );
      const t = await log.readTranscript("t-new");
      expect(t).not.toBeNull();
      expect(t!.header.termId).toBe("t-new");
      expect(t!.cmds).toEqual([]);
    });

    test("undefined previousTermId behaves like the no-resume path", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t-fresh",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      const t = await log.readTranscript("t-fresh");
      expect(t!.cmds).toEqual([]);
    });
  });

  describe("getCarryOverCmdLines (HISTFILE seeding source)", () => {
    test("returns only cmd line strings in order", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t-a",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      await log.append("t-a", { kind: "cmd", ts: "t1", line: "ls", cwd: "/w" });
      await log.append("t-a", {
        kind: "cmd",
        ts: "t2",
        line: "pwd",
        cwd: "/w",
      });
      await log.append("t-a", { kind: "exit", ts: "t3", code: 0 });
      expect(await log.getCarryOverCmdLines("t-a")).toEqual(["ls", "pwd"]);
    });

    test("missing file returns []", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      expect(await log.getCarryOverCmdLines("nope")).toEqual([]);
    });

    test("traverses a resume chain so the seed reflects every prior session", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "A",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-13T00:00:00Z",
      });
      await log.append("A", {
        kind: "cmd",
        ts: "a1",
        line: "echo A",
        cwd: "/w",
      });
      await log.writeHeader(
        {
          kind: "header",
          termId: "B",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "x",
        },
        "A",
      );
      await log.append("B", {
        kind: "cmd",
        ts: "b1",
        line: "echo B",
        cwd: "/w",
      });
      // Seeding C from B should yield A's + B's commands.
      expect(await log.getCarryOverCmdLines("B")).toEqual(["echo A", "echo B"]);
    });
  });

  describe("encryption at rest", () => {
    test("cmd lines are encrypted on disk, not plaintext", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t",
        wt: "/wt",
        spawnCwd: "/wt",
        createdAt: "t0",
      });
      await log.append("t", {
        kind: "cmd",
        ts: "t1",
        line: "secret-command --key=abc123",
        cwd: "/wt",
      });
      const raw = await readFile(join(log.dir, "t.jsonl"), "utf-8");
      expect(raw).not.toContain("secret-command");
      expect(raw).toContain("enc:v1:");
    });

    test("encrypted cmd lines are decrypted on readTranscript", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t",
        wt: "/wt",
        spawnCwd: "/wt",
        createdAt: "t0",
      });
      await log.append("t", {
        kind: "cmd",
        ts: "t1",
        line: "secret-command",
        cwd: "/wt",
      });
      const tr = await log.readTranscript("t");
      expect(tr!.cmds[0]!.line).toBe("secret-command");
    });

    test("encrypted cmd lines are decrypted in cmdSummary", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t",
        wt: "/wt",
        spawnCwd: "/wt",
        createdAt: "t0",
      });
      await log.append("t", {
        kind: "cmd",
        ts: "t1",
        line: "my-secret-cmd",
        cwd: "/wt",
      });
      const sum = await log.cmdSummary("t");
      expect(sum.lastLine).toBe("my-secret-cmd");
    });

    test("legacy plaintext cmd lines are still readable", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await writeFile(
        join(log.dir, "legacy.jsonl"),
        [
          JSON.stringify({
            kind: "header",
            termId: "legacy",
            wt: "/w",
            spawnCwd: "/w",
            createdAt: "t0",
          }),
          JSON.stringify({
            kind: "cmd",
            ts: "t1",
            line: "old-plaintext-cmd",
            cwd: "/w",
          }),
        ].join("\n") + "\n",
      );
      const tr = await log.readTranscript("legacy");
      expect(tr!.cmds[0]!.line).toBe("old-plaintext-cmd");
    });

    test("resume carry-over re-encrypts cmd lines in the new file", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      await log.writeHeader({
        kind: "header",
        termId: "t-prev",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "t0",
      });
      await log.append("t-prev", {
        kind: "cmd",
        ts: "t1",
        line: "carried-secret",
        cwd: "/w",
      });
      await log.writeHeader(
        {
          kind: "header",
          termId: "t-new",
          wt: "/w",
          spawnCwd: "/w",
          createdAt: "t2",
        },
        "t-prev",
      );
      const raw = await readFile(join(log.dir, "t-new.jsonl"), "utf-8");
      expect(raw).not.toContain("carried-secret");
      expect(raw).toContain("enc:v1:");
      const tr = await log.readTranscript("t-new");
      expect(tr!.cmds[0]!.line).toBe("carried-secret");
    });
  });

  describe("command PTYs must not pollute the shells list", () => {
    test("a termId without a writeHeader call is invisible to listHeaders", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      // Simulate a normal shell that DOES write a header.
      await log.writeHeader({
        kind: "header",
        termId: "shell-1",
        wt: "/w",
        spawnCwd: "/w",
        createdAt: "2026-05-20T00:00:00Z",
      });
      // A command PTY (internal mode) should NOT call writeHeader.
      // Verify only the real shell appears.
      const headers = await log.listHeaders();
      expect(headers.map((h) => h.termId)).toEqual(["shell-1"]);
    });

    test("readTranscript returns null for a command PTY that never wrote a header", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      expect(await log.readTranscript("cmd-pty-abc")).toBeNull();
    });

    test("readHeader returns null for a command PTY that never wrote a header", async () => {
      const ws = await tempWorkspace();
      const log = await ShellsLog.open(ws);
      expect(await log.readHeader("cmd-pty-abc")).toBeNull();
    });
  });
});

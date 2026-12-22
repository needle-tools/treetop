import { test, expect, describe } from "bun:test";
import {
  parseSshArgs,
  detectSshChildren,
  sshSessionsFromPs,
  detectSshFromCmd,
} from "../src/ssh-detect";

describe("parseSshArgs", () => {
  test("user@host", () => {
    expect(parseSshArgs("ssh needle@100.71.105.118")).toEqual({
      user: "needle",
      host: "100.71.105.118",
      port: 22,
    });
  });

  test("host only (no user)", () => {
    expect(parseSshArgs("ssh myserver.com")).toEqual({
      user: undefined,
      host: "myserver.com",
      port: 22,
    });
  });

  test("explicit port with -p", () => {
    expect(parseSshArgs("ssh -p 2222 deploy@staging.example.com")).toEqual({
      user: "deploy",
      host: "staging.example.com",
      port: 2222,
    });
  });

  test("port after host", () => {
    expect(parseSshArgs("ssh deploy@staging.example.com -p 2222")).toEqual({
      user: "deploy",
      host: "staging.example.com",
      port: 2222,
    });
  });

  test("full path to ssh binary", () => {
    expect(parseSshArgs("/usr/bin/ssh root@10.0.0.1")).toEqual({
      user: "root",
      host: "10.0.0.1",
      port: 22,
    });
  });

  test("with flags before host", () => {
    expect(
      parseSshArgs(
        "ssh -o StrictHostKeyChecking=no -i ~/.ssh/id_rsa admin@prod",
      ),
    ).toEqual({
      user: "admin",
      host: "prod",
      port: 22,
    });
  });

  test("with -t flag (force pseudo-terminal)", () => {
    expect(parseSshArgs("ssh -t user@host")).toEqual({
      user: "user",
      host: "host",
      port: 22,
    });
  });

  test("with trailing remote command (should still parse host)", () => {
    const result = parseSshArgs("ssh user@host ls -la");
    expect(result).toEqual({
      user: "user",
      host: "host",
      port: 22,
    });
  });

  test("returns null for non-ssh command", () => {
    expect(parseSshArgs("git push origin main")).toBeNull();
  });

  test("returns null for empty string", () => {
    expect(parseSshArgs("")).toBeNull();
  });

  test("returns null for ssh with no args", () => {
    expect(parseSshArgs("ssh")).toBeNull();
  });

  test("IPv6 host", () => {
    expect(parseSshArgs("ssh user@::1")).toEqual({
      user: "user",
      host: "::1",
      port: 22,
    });
  });

  test("hostname with dashes and numbers", () => {
    expect(parseSshArgs("ssh user@my-server-01.internal")).toEqual({
      user: "user",
      host: "my-server-01.internal",
      port: 22,
    });
  });
});

describe("detectSshFromCmd", () => {
  test("detects ssh in sh -c wrapper", () => {
    const result = detectSshFromCmd(["sh", "-c", "ssh needle@100.71.105.118"]);
    expect(result).toBeTruthy();
    expect(result!.user).toBe("needle");
    expect(result!.host).toBe("100.71.105.118");
    expect(result!.port).toBe(22);
  });

  test("detects bare ssh command", () => {
    const result = detectSshFromCmd(["ssh", "user@server.com"]);
    expect(result).toBeTruthy();
    expect(result!.user).toBe("user");
    expect(result!.host).toBe("server.com");
  });

  test("detects ssh with port flag", () => {
    const result = detectSshFromCmd(["sh", "-c", "ssh -p 2222 admin@prod"]);
    expect(result).toBeTruthy();
    expect(result!.port).toBe(2222);
  });

  test("returns null for non-ssh commands", () => {
    expect(detectSshFromCmd(["bash"])).toBeNull();
    expect(detectSshFromCmd(["claude", "--resume", "abc"])).toBeNull();
    expect(detectSshFromCmd(["zsh"])).toBeNull();
  });

  test("returns null for empty cmd", () => {
    expect(detectSshFromCmd([])).toBeNull();
  });

  test("detects ssh split across separate argv tokens (cmd.exe /c)", () => {
    // Windows command-link runs spawn `cmd.exe /c ssh user@host`, where ssh
    // and its host are SEPARATE tokens after the wrapper — the form the
    // idle reaper must recognise to reap a backgrounded ssh login.
    const result = detectSshFromCmd([
      "cmd.exe",
      "/c",
      "ssh",
      "needle@100.127.5.67",
    ]);
    expect(result).toBeTruthy();
    expect(result!.user).toBe("needle");
    expect(result!.host).toBe("100.127.5.67");
    expect(result!.port).toBe(22);
  });

  test("detects ssh.exe with separate host token", () => {
    const result = detectSshFromCmd(["cmd.exe", "/c", "ssh.exe", "box"]);
    expect(result).toBeTruthy();
    expect(result!.host).toBe("box");
  });

  test("detects ssh split tokens with port flag", () => {
    const result = detectSshFromCmd([
      "cmd.exe",
      "/c",
      "ssh",
      "-p",
      "2222",
      "deploy@staging",
    ]);
    expect(result).toBeTruthy();
    expect(result!.port).toBe(2222);
    expect(result!.host).toBe("staging");
  });

  test("does not false-positive on ssh-like substrings", () => {
    expect(detectSshFromCmd(["cmd.exe", "/c", "npm", "run", "ssh-deploy"])).toBeNull();
    expect(detectSshFromCmd(["git", "push", "ssh://git@host/repo"])).toBeNull();
  });
});

describe("detectSshChildren", () => {
  test("returns empty map for empty pid list", async () => {
    const result = await detectSshChildren([]);
    expect(result.size).toBe(0);
  });

  if (process.platform !== "win32") {
    test("samples a local process as both an SSH child and an exec'd PTY", async () => {
      // Supply argv[0] on a local sleeper so the real ps query sees an SSH
      // command line without opening a connection or needing a live login.
      const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 5000)"], {
        argv0: "ssh dev@build.example",
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        const sessions = await detectSshChildren([process.pid, child.pid]);
        const expected = { sshPid: child.pid, user: "dev", host: "build.example", port: 22 };
        expect(sessions.get(process.pid)).toEqual(expected);
        expect(sessions.get(child.pid)).toEqual(expected);
      } finally {
        child.kill();
        await child.exited;
      }
    });
  }

  test("ignores unrelated processes and host arguments to ordinary commands", () => {
    const snapshot = [
      "   23  9  ssh -p 2222 user@host",
      "   24 11  echo ssh user@host",
      "   30  1  bash -c ssh user@host",
    ].join("\n");
    expect(sshSessionsFromPs([11, 30], snapshot).size).toBe(0);
  });

  test("finds direct SSH children and PTYs that exec SSH in place", () => {
    const snapshot = [
      "  101   1 /bin/sh",
      "  102 101 /usr/bin/ssh -p 2022 dev@build.example",
      "  103   1 ssh staging.example",
      "  105 102 git status",
    ].join("\n");
    expect(sshSessionsFromPs([101, 103], snapshot)).toEqual(new Map([
      [101, { sshPid: 102, user: "dev", host: "build.example", port: 2022 }],
      [103, { sshPid: 103, user: undefined, host: "staging.example", port: 22 }],
    ]));
  });

  test("a child SSH process takes precedence over the same PTY's exec row in either order", () => {
    const rows = ["  41  1 ssh outer.example", "  42 41 ssh inner.example"];
    for (const snapshot of [rows, rows.toReversed()]) {
      expect(sshSessionsFromPs([41], snapshot.join("\n")).get(41)).toEqual({
        sshPid: 42, user: undefined, host: "inner.example", port: 22,
      });
    }
  });
});

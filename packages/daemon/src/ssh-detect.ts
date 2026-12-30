export interface SshSession {
  sshPid: number;
  user: string | undefined;
  host: string;
  port: number;
}

/**
 * Parse an SSH command line into user/host/port.
 * Handles: ssh [flags] [-p port] [user@]host [remote-command...]
 */
export function parseSshArgs(
  args: string,
): { user: string | undefined; host: string; port: number } | null {
  const tokens = args.trim().split(/\s+/);
  if (tokens.length === 0) return null;

  const cmd = tokens[0]!.split("/").pop() || tokens[0]!;
  if (cmd !== "ssh") return null;
  if (tokens.length < 2) return null;

  let port = 22;
  let host: string | undefined;
  let user: string | undefined;

  const FLAGS_WITH_ARG = new Set([
    "-b",
    "-c",
    "-D",
    "-E",
    "-e",
    "-F",
    "-I",
    "-i",
    "-J",
    "-L",
    "-l",
    "-m",
    "-O",
    "-o",
    "-p",
    "-Q",
    "-R",
    "-S",
    "-W",
    "-w",
  ]);

  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;

    if (tok === "-p" && i + 1 < tokens.length) {
      port = Number(tokens[i + 1]) || 22;
      i += 2;
      continue;
    }

    if (FLAGS_WITH_ARG.has(tok)) {
      i += 2;
      continue;
    }

    if (tok.startsWith("-")) {
      i++;
      continue;
    }

    // First non-flag, non-option token is the [user@]host
    if (!host) {
      const at = tok.indexOf("@");
      if (at !== -1) {
        user = tok.slice(0, at);
        host = tok.slice(at + 1);
      } else {
        host = tok;
      }
    } else {
      break; // everything after host is the remote command
    }

    i++;
  }

  if (!host) return null;
  return { user, host, port };
}

/**
 * Detect SSH from a terminal's spawn command array.
 * Works on all platforms — no process tree inspection needed.
 * Handles: ["sh", "-c", "ssh user@host"], ["ssh", "user@host"], etc.
 */
export function detectSshFromCmd(cmd: string[]): SshSession | null {
  const joined = cmd.join(" ");
  const parsed = parseSshArgs(joined);
  if (parsed)
    return {
      sshPid: 0,
      user: parsed.user,
      host: parsed.host,
      port: parsed.port,
    };
  for (const arg of cmd) {
    const p = parseSshArgs(arg);
    if (p) return { sshPid: 0, user: p.user, host: p.host, port: p.port };
  }
  // Wrapped form where the ssh invocation is split across separate argv
  // tokens after a shell prefix — e.g. ["cmd.exe","/c","ssh","user@host"]
  // (the Windows command-link spawn shape). Neither the joined parse (first
  // token is the wrapper) nor the per-arg parse (host is a separate token)
  // catches it, so scan for the ssh executable token and re-parse from there,
  // normalising the basename so `ssh.exe` / full paths still match.
  const flat = joined.split(/\s+/).filter(Boolean);
  for (let i = 0; i < flat.length; i++) {
    const base = (flat[i]!.split(/[\\/]/).pop() || flat[i]!).toLowerCase();
    if (base === "ssh" || base === "ssh.exe") {
      const p = parseSshArgs(["ssh", ...flat.slice(i + 1)].join(" "));
      if (p) return { sshPid: 0, user: p.user, host: p.host, port: p.port };
    }
  }
  return null;
}

/**
 * Detect SSH child processes for a set of PTY parent pids.
 * Returns a map: ptyPid → SshSession.
 * Unix only — returns empty on Windows (use detectSshFromCmd instead).
 */
export async function detectSshChildren(
  ptyPids: number[],
): Promise<Map<number, SshSession>> {
  if (ptyPids.length === 0 || process.platform === "win32") return new Map();

  let snapshot: string;
  try {
    // Drain the process list while ps is running. The shell wrapper can
    // hang after ps exits when the snapshot spans several pipe buffers.
    const ps = Bun.spawn(["ps", "-ax", "-o", "pid=,ppid=,args="], {
      stdout: "pipe", stderr: "ignore", timeout: 4000,
    });
    const [output, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    if (code !== 0) throw new Error(`ps exited with code ${code}`);
    snapshot = output;
  } catch (error) {
    console.warn("Could not sample processes for SSH detection", error);
    return new Map();
  }
  return sshSessionsFromPs(ptyPids, snapshot);
}

/** Match a single process snapshot against the live PTYs. */
export function sshSessionsFromPs(
  ptyPids: number[],
  snapshot: string,
): Map<number, SshSession> {
  const result = new Map<number, SshSession>();
  const ptySet = new Set(ptyPids);
  for (const line of snapshot.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    // Most process arguments do not belong to one of our terminals. Avoid
    // splitting every shell, editor and browser command line on every poll.
    if (!ptySet.has(pid) && !ptySet.has(ppid)) continue;
    const parsed = parseSshArgs(line.slice(m[0].length));
    if (!parsed) continue;

    if (ptySet.has(ppid)) result.set(ppid, { sshPid: pid, ...parsed });
    // sh -c may exec SSH in place. Prefer a direct child where both exist.
    if (ptySet.has(pid) && !result.has(pid)) {
      result.set(pid, { sshPid: pid, ...parsed });
    }
  }
  return result;
}

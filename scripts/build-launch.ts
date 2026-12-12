import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { desktopInstancePort, updateInstallParent } from "../src/electrobun/update-handoff";

export const DEFAULT_APP_BUNDLE_ID = "tools.needle.supergit";
export const DEFAULT_APP_NAME = "Treetop";

const port = process.env.SUPERGIT_PORT ?? "27787";
const delayMs = Number(process.env.SUPERGIT_RELAUNCH_DELAY_MS ?? "2000");
const waitForShutdownMs = Number(process.env.SUPERGIT_RELAUNCH_WAIT_MS ?? "15000");
const waitForWindowMs = Number(process.env.SUPERGIT_RELAUNCH_WAIT_MS ?? "30000");
const logPath = process.env.SUPERGIT_RELAUNCH_LOG ?? "/tmp/supergit-build-launch.log";
const buildScript = process.env.SUPERGIT_RELAUNCH_BUILD_SCRIPT ?? "build";
const appBundleId = process.env.SUPERGIT_APP_BUNDLE_ID ?? DEFAULT_APP_BUNDLE_ID;
const appPath = process.env.SUPERGIT_APP_PATH ?? defaultAppPath();

export function defaultAppPathFor(platform: NodeJS.Platform, arch: NodeJS.Architecture): string {
  if (platform === "darwin") {
    const macArch = arch === "arm64" ? "macos-arm64" : "macos-x64";
    return resolve(`build/stable-${macArch}/${DEFAULT_APP_NAME}.app`);
  }
  if (platform === "win32") {
    return resolve(`build/stable-win-x64/${DEFAULT_APP_NAME}.exe`);
  }
  return resolve(`build/stable-linux-x64/${DEFAULT_APP_NAME}`);
}

function defaultAppPath(): string {
  return defaultAppPathFor(process.platform, process.arch);
}

export async function restartBackgroundAfterLaunch(
  daemonUrl: URL | string,
  expectedBuildTime: string,
  readyTimeoutMs: number,
): Promise<number | null> {
  const deadline = Date.now() + readyTimeoutMs;
  let rebuiltDaemonReady = false;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(new URL("/api/health", daemonUrl), {
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))),
      });
      if (health.ok && (await health.json()).buildTime === expectedBuildTime) {
        rebuiltDaemonReady = true;
        break;
      }
    } catch {
      // The launcher starts the daemon asynchronously.
    }
    await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  if (!rebuiltDaemonReady) throw new Error("Could not verify the rebuilt daemon before restarting the background broker");

  const status = await fetch(new URL("/api/background/status", daemonUrl), {
    signal: AbortSignal.timeout(3000),
  });
  if (!status.ok) throw new Error(`Could not read background status (HTTP ${status.status})`);
  const previous = await status.json();
  if (previous.enabled === false) return null;
  if (!previous.connected || !Number.isSafeInteger(previous.pid) || previous.pid <= 0) {
    throw new Error("The rebuilt daemon has no confirmed background broker connection");
  }

  const restart = await fetch(new URL("/api/background/restart", daemonUrl), {
    method: "POST",
    signal: AbortSignal.timeout(135_000),
  });
  const current = await restart.json().catch(() => null);
  if (!restart.ok) {
    throw new Error(current?.error ?? `Background restart failed (HTTP ${restart.status})`);
  }
  if (!current?.connected || !Number.isSafeInteger(current.pid) ||
      current.pid <= 0 || current.pid === previous.pid) {
    throw new Error("The daemon did not confirm a replacement broker");
  }
  return current.pid;
}

async function runBuild(): Promise<void> {
  const build = Bun.spawn([process.execPath, "run", buildScript], {
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
    env: {
      ...process.env,
      SUPERGIT_BUILD_OPEN_OUTPUT: "0",
    },
  });
  const code = await build.exited;
  if (code !== 0) {
    throw new Error(`build failed with exit code ${code}`);
  }
}

function log(message: string): void {
  appendFileSync(logPath, new Date().toISOString() + " " + message + "\n");
}

async function runCapture(cmd: string[], timeoutMs = 3000): Promise<string> {
  const child = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(timeoutMs) });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? stdout.trim() : "";
}

async function runLogged(cmd: string, args: string[]): Promise<number> {
  log("$ " + [cmd, ...args].join(" "));
  const child = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (stdout) log(stdout.trimEnd());
  if (stderr) log(stderr.trimEnd());
  log(cmd + " exited with code " + code);
  return code ?? 1;
}

function portIsOpen(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

async function waitForPortClosed(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await portIsOpen(port)) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

async function macWindowHostPid(executable: string, port: number): Promise<number> {
  const listeners = await runCapture([
    "/usr/sbin/lsof", "-nP", "-a", "-u", String(process.getuid!()),
    "-iTCP@127.0.0.1:" + port, "-sTCP:LISTEN", "-Fp",
  ]);
  const pids = [...listeners.matchAll(/^p([0-9]+)$/gm)];
  if (pids.length === 1) {
    const pid = Number(pids[0][1]);
    const mappings = await runCapture(["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-d", "txt", "-Fn"]);
    // The first txt mapping on macOS is the main executable. The other
    // mappings include loaded libraries and must not match the host.
    if (mappings.split("\n").find(line => line.startsWith("n")) === "n" + executable) return pid;
  }
  if (!(await portIsOpen(port))) return 0;
  throw new Error("Window host port " + port + " is held by an unverified process");
}

export async function stopMacWindowHost(
  executable: string, instancePort: number, timeoutMs: number, log: (message: string) => void,
): Promise<void> {
  if (!(await portIsOpen(instancePort))) return;
  const pid = await macWindowHostPid(executable, instancePort);
  if (!pid) return;
  log("Quitting Treetop window host PID " + pid);
  // Launch Services can register the native launcher instead of its Bun
  // child. Match the exact bundle so another Treetop install stays open.
  const bundle = resolve(executable, "../../..");
  const quit = await runCapture(["/usr/bin/osascript", "-l", "JavaScript", "-e", `
    ObjC.import("AppKit");
    function quitBundle() {
      const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
      for (let i = 0; i < apps.count; i++) {
        const app = apps.objectAtIndex(i);
        const url = app.bundleURL;
        if (url && !url.isNil() && ObjC.unwrap(url.URLByResolvingSymlinksInPath.path) === ${JSON.stringify(bundle)}) {
          return Boolean(app.terminate);
        }
      }
      return false;
    }
    quitBundle();
  `]);
  if (quit === "true" && await waitForPortClosed(instancePort, timeoutMs)) return;

  // Electrobun ignores SIGTERM. After a failed graceful quit, force exit
  // only the verified window host still blocking this installation.
  const remaining = await macWindowHostPid(executable, instancePort);
  if (!remaining) return;
  if (remaining !== pid) throw new Error("Treetop window host changed while quitting");
  log("Force-quitting remaining Treetop window host PID " + pid);
  try { process.kill(pid, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (!(await waitForPortClosed(instancePort, timeoutMs))) {
    throw new Error("Treetop window host PID " + pid + " did not exit after force quit");
  }
}

async function waitForWindowReady(receipt: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const { pid } = JSON.parse(await readFile(receipt, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) return;
    } catch (error) {
      // The WebView writes its receipt asynchronously.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  throw new Error("Treetop did not signal WebView readiness. See the native launcher log in ~/.config/supergit");
}

async function runRelaunch(expectedBuildTime: string | undefined): Promise<void> {
  log("waiting " + delayMs + "ms before relaunch");
  await Bun.sleep(delayMs);
  // Resolve the path before changing either process. On macOS lsof reports
  // the resolved executable, even when the bundle was opened via a symlink.
  const destination = await realpath(appPath);
  const mac = process.platform === "darwin";
  if (mac) {
    const executable = join(destination, "Contents/MacOS/bun");
    const install = updateInstallParent(executable, "ui");
    if (install) {
      await stopMacWindowHost(executable, desktopInstancePort(install), waitForShutdownMs, log);
    } else {
      // Preserve the quit path for explicitly configured, renamed bundles.
      const application = "application id " + JSON.stringify(appBundleId);
      if (await runCapture(["osascript", "-e", application + " is running"]) === "true") {
        await runLogged("osascript", ["-e", "ignoring application responses",
          "-e", "tell " + application + " to quit", "-e", "end ignoring"]);
        const deadline = Date.now() + waitForShutdownMs;
        while (await runCapture(["osascript", "-e", application + " is running"]) === "true") {
          if (Date.now() >= deadline) throw new Error("Treetop is still running after quit request");
          await Bun.sleep(250);
        }
      }
    }
  }

  const url = "http://127.0.0.1:" + port;
  try {
    const response = await fetch(url + "/api/shutdown", { method: "POST", signal: AbortSignal.timeout(3000) });
    log("daemon shutdown request returned HTTP " + response.status);
  } catch (error) {
    log("daemon shutdown request failed: " + error);
  }
  if (!(await waitForPortClosed(Number(port), waitForShutdownMs))) {
    throw new Error("port " + port + " is still in use");
  }

  log("launching " + DEFAULT_APP_NAME + " app");
  let launchCode: number;
  if (mac) {
    const directory = await mkdtemp(join(tmpdir(), "treetop-relaunch-"));
    const receipt = join(directory, "ready.json");
    try {
      launchCode = await runLogged("open", ["-n", "--env", "TREETOP_INSTALLER_READY=" + receipt, destination]);
      if (launchCode === 0) await waitForWindowReady(receipt, waitForWindowMs);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } else if (process.platform === "win32") {
    launchCode = await runLogged("cmd.exe", ["/c", "start", "", destination]);
  } else {
    launchCode = await runLogged("xdg-open", [destination]);
  }
  if (launchCode !== 0) throw new Error("App launch command exited with code " + launchCode);
  log((mac ? "app relaunched" : "app launch requested") + " with existing background processes preserved");
  if (expectedBuildTime) {
    log("waiting for rebuilt daemon before planned background restart");
    const pid = await restartBackgroundAfterLaunch(url, expectedBuildTime, waitForShutdownMs);
    log(pid === null ? "background broker is disabled" : "background broker restarted pid=" + pid);
  }
}

function scheduleLaunch(expectedBuildTime?: string): void {
  const relauncher = Bun.spawn([
    process.execPath,
    "--eval",
    `const { runScheduledRelaunch } = await import(${JSON.stringify(import.meta.url)});
    await runScheduledRelaunch();`,
  ], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
    detached: true,
    env: {
      ...process.env,
      SUPERGIT_RELAUNCH_EXPECTED_BUILD_TIME: expectedBuildTime ?? "",
    },
  });
  relauncher.unref();
}

export async function runScheduledRelaunch(): Promise<void> {
  try {
    await runRelaunch(process.env.SUPERGIT_RELAUNCH_EXPECTED_BUILD_TIME);
  } catch (error) {
    log("relaunch failed: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: npm run build:launch -- [--restart-background]");
    console.log("By default, rebuild and relaunch the app and daemon while preserving live background processes.");
    console.log("--restart-background performs a planned broker restart after the rebuilt daemon is ready. This interrupts live work and restores recoverable sessions.");
  } else {
    const unknown = args.find(arg => arg !== "--restart-background");
    if (unknown) throw new Error(`Unknown build:launch option: ${unknown}`);
    const restartBackground = args.includes("--restart-background");
    console.log(restartBackground
      ? "supergit: planned background restart will interrupt live work and restore recoverable sessions"
      : "supergit: keeping live background processes. Use --restart-background for a full restart");
    await runBuild();
    let expectedBuildTime: string | undefined;
    if (restartBackground) {
      const info = await Bun.file("build/supergit-native/build-info.json").json();
      if (typeof info.buildTime !== "string" || !info.buildTime) {
        throw new Error("The rebuilt daemon is missing its build timestamp");
      }
      expectedBuildTime = info.buildTime;
    }
    scheduleLaunch(expectedBuildTime);
    console.log(`supergit: scheduled app and daemon relaunch in ${delayMs}ms`);
    console.log(`supergit: app path ${appPath}`);
    console.log(`supergit: relaunch log ${logPath}`);
  }
}

export {};

/**
 * Shell out to OS apps to open a worktree in an editor / Fork / terminal.
 *
 * Editor detection:
 *   - First try the CLI command (`cursor`, `code`, `rider`, ...) via `which`.
 *   - On macOS, also probe for the matching `.app` bundle in /Applications
 *     and ~/Applications. Many users have VSCode/Cursor installed but never
 *     ran the "install 'code' command in PATH" step, so the CLI is absent
 *     even when the app is there.
 *
 * openIn() only spawns allowlisted commands or `open -a <known app>` to keep
 * this from becoming arbitrary command execution.
 */

import { execFile, spawn } from "node:child_process";
import { access, readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, win32 } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Absolute path to cmd.exe. Bare `"cmd"` fails under Bun.spawn when the
 *  cwd is a repo directory — Bun resolves it relative to cwd first. */
const CMD_EXE = process.env.COMSPEC ?? "cmd.exe";

export interface EditorDescriptor {
  name: string; // display name, e.g. "VSCode"
  cmd: string; // logical key the UI sends back to openIn()
  supportsLocation?: true;
}

export interface FilePosition {
  line: number;
  column?: number;
}

export function parseFilePosition(
  line: unknown,
  column: unknown,
): FilePosition | undefined {
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)
    return undefined;
  return typeof column === "number" &&
    Number.isSafeInteger(column) &&
    column > 0
    ? { line, column }
    : { line };
}

function pathWithPosition(
  path: string,
  { line, column }: FilePosition,
): string {
  return column === undefined ? `${path}:${line}` : `${path}:${line}:${column}`;
}

function codeLocationArgs(path: string, position: FilePosition): string[] {
  return ["--goto", pathWithPosition(path, position)];
}

function jetBrainsLocationArgs(
  path: string,
  { line, column }: FilePosition,
): string[] {
  return [
    "--line",
    String(line),
    ...(column === undefined ? [] : ["--column", String(column)]),
    path,
  ];
}

interface EditorSpec {
  name: string;
  cmd: string;
  app?: string; // macOS .app bundle name (without .app)
  /** Windows process name (without .exe) used to find the editor's main
   *  window so we can SW_RESTORE it after the CLI hands off. The editor
   *  CLIs signal the running instance over IPC; if its window is
   *  minimized, Windows' foreground-prevention leaves it minimized
   *  (the taskbar just flashes). Spawn powershell + Win32 to un-min it. */
  winProcess?: string;
  locationArgs?: (path: string, position: FilePosition) => string[];
  macLauncher?: string;
  linuxDesktopId?: string;
}

const KNOWN_EDITORS: readonly EditorSpec[] = [
  {
    name: "Cursor",
    cmd: "cursor",
    app: "Cursor",
    winProcess: "Cursor",
    locationArgs: codeLocationArgs,
    macLauncher: "Contents/Resources/app/bin/cursor",
  },
  {
    name: "VSCode",
    cmd: "code",
    app: "Visual Studio Code",
    winProcess: "Code",
    locationArgs: codeLocationArgs,
    macLauncher: "Contents/Resources/app/bin/code",
  },
  {
    name: "Rider",
    cmd: "rider",
    app: "Rider",
    winProcess: "rider64",
    locationArgs: jetBrainsLocationArgs,
    macLauncher: "Contents/MacOS/rider",
    linuxDesktopId: "jetbrains-rider.desktop",
  },
  {
    name: "IntelliJ",
    cmd: "idea",
    app: "IntelliJ IDEA",
    winProcess: "idea64",
    locationArgs: jetBrainsLocationArgs,
    macLauncher: "Contents/MacOS/idea",
    linuxDesktopId: "jetbrains-idea.desktop",
  },
  {
    name: "IntelliJ CE",
    cmd: "idea-ce",
    app: "IntelliJ IDEA CE",
    winProcess: "idea64",
    locationArgs: jetBrainsLocationArgs,
    macLauncher: "Contents/MacOS/idea",
    linuxDesktopId: "jetbrains-idea-ce.desktop",
  },
  {
    name: "WebStorm",
    cmd: "webstorm",
    app: "WebStorm",
    winProcess: "webstorm64",
    locationArgs: jetBrainsLocationArgs,
    macLauncher: "Contents/MacOS/webstorm",
    linuxDesktopId: "jetbrains-webstorm.desktop",
  },
  {
    name: "Sublime Text",
    cmd: "subl",
    app: "Sublime Text",
    winProcess: "sublime_text",
    locationArgs: (path, position) => [pathWithPosition(path, position)],
    macLauncher: "Contents/SharedSupport/bin/subl",
    linuxDesktopId: "sublime_text.desktop",
  },
  { name: "Neovim", cmd: "nvim" },
];

const SPECIAL_APPS = new Set(["fork", "terminal", "files"]);
const CMD_TO_SPEC = new Map(KNOWN_EDITORS.map((e) => [e.cmd, e]));

export async function findWindowsFork(
  localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
): Promise<string | null> {
  for (const executable of [
    join(localAppData, "Fork", "Fork.exe"),
    join(localAppData, "Fork", "current", "Fork.exe"),
  ]) {
    try {
      if ((await stat(executable)).isFile()) return executable;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}

async function which(cmd: string): Promise<boolean> {
  const bin = process.platform === "win32" ? "where" : "which";
  const proc = Bun.spawn([bin, cmd], { windowsHide: true, stdout: "pipe", stderr: "pipe" });
  return (await proc.exited) === 0;
}

/**
 * If `dir` contains a `*.code-workspace` file, return its full path. Prefers a
 * file matching the directory's basename when there are several (helps for
 * repos that ship multiple workspaces). VSCode/Cursor open these like a
 * project rather than a bare folder.
 */
export async function findWorkspaceFile(dir: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const wsFiles = entries.filter((e) => e.endsWith(".code-workspace"));
  if (wsFiles.length === 0) return null;
  const baseName = basename(dir);
  const preferred =
    wsFiles.find((f) => f === `${baseName}.code-workspace`) ??
    wsFiles.find((f) => f.startsWith(baseName)) ??
    wsFiles[0]!;
  return join(dir, preferred);
}

function macAppBundles(appName: string): string[] {
  return [
    `/Applications/${appName}.app`,
    join(homedir(), "Applications", `${appName}.app`),
  ];
}

async function macAppExists(appName: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  for (const candidate of macAppBundles(appName)) {
    try {
      await access(candidate);
      return true;
    } catch {
      // Try the next installation directory.
    }
  }
  return false;
}

function findEditorLauncher(spec: EditorSpec): string | null {
  const cli = Bun.which(spec.cmd);
  if (cli) return cli;
  if (process.platform === "win32" && spec.locationArgs && spec.winProcess) {
    return Bun.which(spec.winProcess);
  }
  if (process.platform === "darwin" && spec.app && spec.macLauncher) {
    for (const bundle of macAppBundles(spec.app)) {
      const launcher = Bun.which(join(bundle, spec.macLauncher));
      if (launcher) return launcher;
    }
  }
  return null;
}

async function queryAssociation(args: string[]): Promise<string> {
  const proc = Bun.spawn(args, {
    timeout: 1000,
    windowsHide: true,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, status] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  return status === 0 ? output.trim() : "";
}

async function windowsAssociatedExecutable(path: string): Promise<string> {
  const extension = win32.extname(path);
  if (!extension) return "";
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const shell = dlopen("shlwapi.dll", {
    AssocQueryStringW: {
      args: [
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
  });
  try {
    const association = Buffer.from(extension + "\0", "utf16le");
    const executable = Buffer.alloc(32768 * 2);
    const characters = Uint32Array.of(executable.length / 2);
    const status = shell.symbols.AssocQueryStringW(
      0,
      2 /* ASSOCSTR_EXECUTABLE */,
      ptr(association),
      null,
      ptr(executable),
      ptr(characters),
    );
    return status === 0
      ? executable.toString("utf16le", 0, (characters[0]! - 1) * 2)
      : "";
  } finally {
    shell.close();
  }
}

async function systemEditor(
  path: string,
): Promise<{ spec: EditorSpec; launcher: string } | null> {
  let spec: EditorSpec | undefined;
  let launcher: string | null = null;
  if (process.platform === "darwin") {
    // Ask for the handler for this file, including per-file overrides, and
    // use that exact bundle if there are multiple editor installations.
    const app = await queryAssociation([
      "osascript",
      "-l",
      "JavaScript",
      "-e",
      `
      ObjC.import("AppKit");
      function run(argv) {
        const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(argv[0]));
        return ObjC.unwrap(app.path) || "";
      }
    `,
      "--",
      path,
    ]);
    spec = KNOWN_EDITORS.find(
      (editor) => editor.app && basename(app) === `${editor.app}.app`,
    );
    if (isAbsolute(app) && spec?.macLauncher)
      launcher = Bun.which(join(app, spec.macLauncher));
  } else if (process.platform === "linux") {
    const type = await queryAssociation([
      "xdg-mime",
      "query",
      "filetype",
      path,
    ]);
    if (!type) return null;
    const desktopId = await queryAssociation([
      "xdg-mime",
      "query",
      "default",
      type,
    ]);
    spec = KNOWN_EDITORS.find(
      (editor) =>
        (editor.linuxDesktopId ?? `${editor.cmd}.desktop`) === desktopId,
    );
    if (spec) launcher = findEditorLauncher(spec);
  } else if (process.platform === "win32") {
    const executable = await windowsAssociatedExecutable(path);
    spec = KNOWN_EDITORS.find(
      (editor) =>
        editor.winProcess &&
        win32.basename(executable).toLowerCase() ===
          `${editor.winProcess.toLowerCase()}.exe`,
    );
    if (spec && win32.isAbsolute(executable)) {
      launcher =
        spec.locationArgs === codeLocationArgs
          ? (Bun.which(
              win32.join(win32.dirname(executable), "bin", `${spec.cmd}.cmd`),
            ) ?? executable)
          : executable;
    }
  }
  return spec?.locationArgs && launcher ? { spec, launcher } : null;
}

/** Result cache for detectEditors(). The detection runs 8 `which`
 *  subprocess spawns + macOS .app probes; on a slow disk that's
 *  hundreds of milliseconds of event-loop time per call. The dashboard
 *  calls /api/editors on every mount and column open. Editors don't
 *  appear/disappear during a session, so caching for 30s eliminates
 *  the cost without making the UI feel stale if the user installs a
 *  new editor mid-session. */
const EDITOR_DETECT_TTL_MS = 30_000;
let editorCache: { at: number; value: EditorDescriptor[] } | null = null;

export function resetDetectEditorsCache(): void {
  editorCache = null;
}

export async function detectEditors(): Promise<EditorDescriptor[]> {
  const now = Date.now();
  if (editorCache && now - editorCache.at < EDITOR_DETECT_TTL_MS) {
    return editorCache.value;
  }
  const present = await Promise.all(
    KNOWN_EDITORS.map(async (spec): Promise<EditorDescriptor | null> => {
      const { name, cmd, app } = spec;
      if (findEditorLauncher(spec)) {
        return spec.locationArgs
          ? { name, cmd, supportsLocation: true }
          : { name, cmd };
      }
      if ((await which(cmd)) || (app && (await macAppExists(app))))
        return { name, cmd };
      return null;
    }),
  );
  const value = present.filter(
    (editor): editor is EditorDescriptor => editor !== null,
  );
  editorCache = { at: now, value };
  return value;
}

/**
 * Open a file (or any other path) with the operating system's default
 * application — the same handler a double-click in Finder/Explorer
 * would route to. Used by the dashboard's custom-link feature when
 * the user registers a "file" link instead of a URL.
 *
 * macOS  → `open <path>`
 * Linux  → `xdg-open <path>`
 * Win32  → `Start-Process -FilePath <path>` for the common case, EXCEPT a real
 *          local file whose extension has no registered handler, which
 *          goes to `notepad` instead. Many Windows installs have NO
 *          association for `.json`, so `start` would silently no-op and
 *          the file just wouldn't open (this is what broke the
 *          .claude.json config-error "Open" button). The notepad path is
 *          deliberately narrow: URLs (the terminal link handler posts
 *          here too), directories (folder links), and extensionless
 *          paths use the default-app launcher so the browser / Explorer
 *          / the OS picker handle them as before.
 *
 * Returns the same `{ via }` shape `openIn()` uses so the route
 * handler can include it in the response.
 */
export async function openDefault(path: string, position?: FilePosition): Promise<{ via: string }> {
  console.log(`openDefault: path=${path}`);
  if (position && isAbsolute(path)) {
    try {
      if ((await stat(path)).isFile()) {
        const editor = await systemEditor(path);
        const args = editor?.spec.locationArgs?.(path, position);
        if (editor && args) {
          launchEditor(editor.spec, editor.launcher, args);
          return { via: editor.spec.cmd };
        }
      }
    } catch (error) {
      console.warn("Could not open at the file position in the system editor", error);
    }
  }
  if (process.platform === "darwin") {
    await exec("open", [path]);
    return { via: "default app" };
  }
  if (process.platform === "linux") {
    await launchDefaultApp("xdg-open", [path]);
    return { via: "xdg-open" };
  }
  if (process.platform === "win32") {
    const isUrl = isUrlLike(path);
    const ext = isUrl ? "" : extname(path).toLowerCase();
    const hasExtension = ext.length > 0;
    const hasAssociation = hasExtension ? await hasFileAssociation(ext) : false;
    // Only stat when we might fall back — confirm it's a regular file so
    // directories and missing paths stay on the `start` path.
    let isRegularFile = false;
    if (!isUrl && hasExtension && !hasAssociation) {
      const st = await stat(path).catch(() => null);
      isRegularFile = !!st && st.isFile();
    }
    const useNotepad = windowsOpensWithNotepad({
      isUrl,
      hasExtension,
      hasAssociation,
      isRegularFile,
    });
    const [command, ...args] = windowsOpenCommand(path, useNotepad);
    if (useNotepad) await launchDefaultApp(command, args);
    else await exec(command, args, { windowsHide: true });
    return { via: useNotepad ? "notepad" : "default app" };
  }
  throw new Error(
    `default-app open not implemented for platform ${process.platform}`,
  );
}

async function launchDefaultApp(command: string, args: string[]) {
  const child = spawn(command, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}

/** Does `path` carry a URL scheme (`http://`, `https://`, `file://`, …)?
 *  Windows drive paths like `C:\Users` don't match — they have `:` but
 *  not `://`. */
export function isUrlLike(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path);
}

/**
 * Whether a Windows open should fall back to Notepad. Pure policy so every
 * combination is unit-testable.
 *
 * Notepad ONLY for a real local file with an extension that has no
 * registered handler. Everything else — URLs, directories, extensionless
 * paths, anything associated — goes through the default-app launcher.
 */
export function windowsOpensWithNotepad(opts: {
  isUrl: boolean;
  hasExtension: boolean;
  hasAssociation: boolean;
  isRegularFile: boolean;
}): boolean {
  return (
    !opts.isUrl &&
    opts.hasExtension &&
    !opts.hasAssociation &&
    opts.isRegularFile
  );
}

/**
 * Whether a Windows file extension has a registered default handler.
 * Checks two registries because modern Windows stores user-set "Open
 * with → Always use this app" choices separately from the legacy
 * HKCR/HKLM ProgID associations:
 *
 *   1. `assoc <ext>` — legacy HKEY_CLASSES_ROOT lookup. Covers extensions
 *      with a system-default ProgID (e.g. .txt → txtfile out of the box).
 *   2. HKCU\…\FileExts\<ext>\UserChoice — modern per-user override set by
 *      the OS "Open with" picker. Many extensions (.md, .json, .yaml) have
 *      no HKCR default; the user's pick lives ONLY here. Without this
 *      check we'd fall back to notepad for any extension whose default
 *      app the user chose through the GUI picker.
 *
 * `ext` includes the dot, e.g. ".json".
 */
async function hasFileAssociation(ext: string): Promise<boolean> {
  if (/^\.[\w.-]+$/.test(ext)) {
    const associated = await exec(CMD_EXE, ["/c", "assoc", ext], {
      windowsHide: true,
    }).then(
      () => true,
      () => false,
    );
    if (associated) return true;
  }
  const userChoiceKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`;
  return exec("reg", ["query", userChoiceKey, "/v", "ProgId"], {
    windowsHide: true,
  }).then(
    () => true,
    () => false,
  );
}

/**
 * Pass file names and URLs as literals to the Windows default handler.
 * Use Notepad for an unassociated local file.
 */
type WindowsHandler = ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", string];
type WindowsEditor = ["notepad", string];
export function windowsOpenCommand(path: string, useNotepad: false): WindowsHandler;
export function windowsOpenCommand(path: string, useNotepad: true): WindowsEditor;
export function windowsOpenCommand(path: string, useNotepad: boolean): WindowsHandler | WindowsEditor;
export function windowsOpenCommand(path: string, useNotepad: boolean): WindowsHandler | WindowsEditor {
  if (useNotepad) return ["notepad", path];
  const encodedPath = Buffer.from(path, "utf16le").toString("base64");
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    "Start-Process -FilePath ([Text.Encoding]::Unicode.GetString(" +
    `[Convert]::FromBase64String('${encodedPath}')))`;
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

export function windowsFileManagerLaunch(path: string, selectFile = false) {
  // Explorer is a visible app. Keep the path in one literal argument.
  return {
    cmd: [
      "explorer.exe",
      ...(selectFile ? ["/select,"] : []),
      win32.normalize(path),
    ],
    windowsHide: false,
    stdout: "ignore" as const,
    stderr: "ignore" as const,
  };
}

export function macFileManagerOpenCommand(args: {
  path: string;
  isDirectory: boolean;
}): string[] {
  return args.isDirectory ? ["open", args.path] : ["open", "-R", args.path];
}

/** Single-quote `s` for safe substitution into a `bash -c '…'` snippet.
 *  Closes the surrounding quotes around any embedded `'`, escapes the
 *  quote with `\'`, then reopens. Same trick `find -print0 | xargs -0`
 *  scripts use; doesn't depend on any shell beyond POSIX. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a PowerShell snippet that finds a process by name and, if its
 * main window is minimized, restores it. Used after spawning the
 * editor CLI on Windows — see EditorSpec.winProcess for why.
 *
 * `processName` is interpolated into the script verbatim, so callers
 * must pass a controlled value (we only call this with hardcoded
 * KNOWN_EDITORS entries). The single-quote replace is a defence-in-depth
 * guard for that invariant rather than a real escape layer.
 */
export function buildRestoreWindowScript(processName: string): string {
  const safe = processName.replace(/'/g, "''");
  // SW_RESTORE = 9. Get-Process throws when no match → SilentlyContinue.
  return `$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SgWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
"@
$p = Get-Process -Name '${safe}' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p) {
  $h = $p.MainWindowHandle
  if ([SgWin]::IsIconic($h)) { [SgWin]::ShowWindow($h, 9) | Out-Null }
  [SgWin]::SetForegroundWindow($h) | Out-Null
}`;
}

function restoreWindowsWindow(processName: string): void {
  if (process.platform !== "win32") return;
  Bun.spawn(
    [
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      buildRestoreWindowScript(processName),
    ],
    { windowsHide: true, stdout: "ignore", stderr: "ignore", stdin: "ignore" },
  );
}

function launchEditor(spec: EditorSpec, cli: string, args: string[]): void {
  Bun.spawn([cli, ...args], {
    windowsHide: true,
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  if (process.platform === "win32" && spec.winProcess)
    restoreWindowsWindow(spec.winProcess);
}

export async function openIn(
  path: string,
  app: string,
  /** Optional shell command to run after opening the terminal. Only
   *  honoured when `app === "terminal"`. Used by the "Resume in external
   *  terminal" affordances to spawn `claude --resume <sid>` / similar
   *  in the user's preferred terminal at the session's cwd. */
  command?: string,
  position?: FilePosition,
): Promise<{ via: string }> {
  // Trace the actual path we received so we can diagnose "VSCode opens
  // the wrong dir" / "Finder opens some git path" reports — almost
  // always a misunderstanding about which path supergit sent vs which
  // path the OS expanded it to.
  console.log(
    `openIn: app=${app} path=${path}${command ? ` command=${command}` : ""}`,
  );
  if (position && !CMD_TO_SPEC.has(app)) {
    throw new Error("Opening at a file location requires an editor");
  }
  if (app === "fork") {
    if (process.platform === "darwin") {
      const proc = Bun.spawn(["open", "-a", "Fork", path], {
        windowsHide: true,
        stdout: "pipe",
        stderr: "pipe",
      });
      const exit = await proc.exited;
      if (exit !== 0) throw new Error("could not open Fork (is it installed?)");
      return { via: "Fork" };
    }
    if (process.platform === "win32") {
      // Legacy installs have a root launcher; Velopack installs keep
      // the executable in current/. Both accept the repository path.
      const forkExe = await findWindowsFork();
      if (!forkExe) throw new Error("Fork not found in the local Fork installation");
      Bun.spawn([forkExe, path], {
        windowsHide: true,
        stdout: "ignore",
        stderr: "ignore",
      });
      return { via: "Fork" };
    }
    throw new Error(
      `Fork integration is not implemented for ${process.platform}`,
    );
  }

  if (app === "files") {
    const info = await stat(path);
    if (process.platform === "darwin") {
      const isDirectory = info.isDirectory();
      const launch = (args: string[]) => Bun.spawn(args, {
        windowsHide: true,
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
      let exitCode = await launch(macFileManagerOpenCommand({ path, isDirectory }));
      if (exitCode !== 0 && !isDirectory) {
        exitCode = await launch(["open", dirname(path)]);
      }
      if (exitCode !== 0) throw new Error(`open exited ${exitCode}`);
      return { via: "Finder" };
    }
    if (process.platform === "linux") {
      if (!(await which("xdg-open"))) {
        throw new Error("xdg-open not available — cannot open file manager");
      }
      const directory = info.isDirectory() ? path : dirname(path);
      Bun.spawn(["xdg-open", directory], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
      return { via: "Files" };
    }
    if (process.platform === "win32") {
      Bun.spawn(windowsFileManagerLaunch(path, info.isFile()));
      return { via: "Explorer" };
    }
    throw new Error(
      `file manager open not implemented for ${process.platform}`,
    );
  }

  if (app === "terminal") {
    if (process.platform === "darwin") {
      if (command) {
        // macOS Terminal.app: drive it via AppleScript so we can launch
        // a fresh window AND run a command in it. `open -a Terminal`
        // alone has no way to pass a command, only a cwd.
        //
        // The script we hand `do script` is the user's shell init plus
        // `cd <cwd> && <command>`. Single-quoting the cwd makes paths
        // with spaces / dollars safe; the AppleScript double-quote layer
        // gets `\"` escaping for the inner `"`, plus `\\` for `\`.
        const inner = `cd ${shellQuote(path)} && ${command}`;
        const asEscaped = inner.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        Bun.spawn(
          [
            "osascript",
            "-e",
            `tell application "Terminal" to do script "${asEscaped}"`,
            "-e",
            `tell application "Terminal" to activate`,
          ],
          { windowsHide: true, stdout: "ignore", stderr: "ignore" },
        );
      } else {
        Bun.spawn(["open", "-a", "Terminal", path], {
          windowsHide: true,
          stdout: "ignore",
          stderr: "ignore",
        });
      }
      return { via: "Terminal" };
    }
    if (process.platform === "linux") {
      const terminals = [
        "alacritty",
        "kitty",
        "gnome-terminal",
        "konsole",
        "xterm",
        "x-terminal-emulator",
      ];
      for (const t of terminals) {
        if (await which(t)) {
          if (command) {
            // `bash -c '…; exec bash'` runs the command and then drops
            // the user into an interactive shell so the window doesn't
            // vanish on exit. cwd is set via shell `cd` rather than the
            // terminal-specific --working-directory flag so this works
            // across the whole detection list.
            const inner = `cd ${shellQuote(path)} && ${command}; exec bash`;
            Bun.spawn([t, "-e", "bash", "-c", inner], {
              windowsHide: true,
              stdout: "ignore",
              stderr: "ignore",
            });
          } else {
            Bun.spawn([t], {
              windowsHide: true,
              cwd: path,
              stdout: "ignore",
              stderr: "ignore",
            });
          }
          return { via: t };
        }
      }
      throw new Error(
        "no terminal detected on PATH (tried: " + terminals.join(", ") + ")",
      );
    }
    if (process.platform === "win32") {
      // Prefer Windows Terminal (wt.exe) if available, fall back to
      // powershell.exe in a new window via `start`.
      // `wt.exe` is an AppX reparse point that Bun.spawn can't resolve
      // directly, so launch it through `cmd /c` which handles these.
      if (await which("wt")) {
        if (command) {
          Bun.spawn(
            [
              CMD_EXE,
              "/c",
              "wt",
              "-d",
              path,
              "powershell",
              "-NoExit",
              "-Command",
              command,
            ],
            { windowsHide: true, stdout: "ignore", stderr: "ignore" },
          );
        } else {
          Bun.spawn([CMD_EXE, "/c", "wt", "-d", path], {
            windowsHide: true,
            stdout: "ignore",
            stderr: "ignore",
          });
        }
        return { via: "Windows Terminal" };
      }
      // Fallback: spawn PowerShell in a new window.
      const psPath = path.replace(/'/g, "''");
      if (command) {
        Bun.spawn(
          [
            CMD_EXE,
            "/c",
            "start",
            "powershell",
            "-NoExit",
            "-Command",
            `Set-Location '${psPath}'; ${command}`,
          ],
          { windowsHide: true, stdout: "ignore", stderr: "ignore" },
        );
      } else {
        Bun.spawn(
          [
            CMD_EXE,
            "/c",
            "start",
            "powershell",
            "-NoExit",
            "-Command",
            `Set-Location '${psPath}'`,
          ],
          { windowsHide: true, stdout: "ignore", stderr: "ignore" },
        );
      }
      return { via: "PowerShell" };
    }
    throw new Error(
      `terminal open not implemented for platform ${process.platform}`,
    );
  }

  // Must be a known editor cmd. Try CLI first; on macOS, fall back to
  // launching the .app bundle so users don't have to install the shell CLI.
  const spec = CMD_TO_SPEC.get(app);
  if (!spec) {
    const allowed = [...[...CMD_TO_SPEC.keys()], ...SPECIAL_APPS].join(", ");
    throw new Error(`unknown app: ${app} (allowed: ${allowed})`);
  }

  const launcher = findEditorLauncher(spec);
  const positionArgs = position && spec.locationArgs?.(path, position);
  if (position) {
    if (!launcher || !positionArgs) throw new Error(`${spec.name} cannot open at a position on this device`);
    if (!isAbsolute(path) || !(await stat(path)).isFile()) throw new Error("File location requires an existing file");
  }

  // VSCode and Cursor open .code-workspace files as full projects for folder targets.
  const supportsWorkspaceFile = !position && (spec.cmd === "code" || spec.cmd === "cursor");
  const target =
    (supportsWorkspaceFile ? await findWorkspaceFile(path) : null) ?? path;
  const cli = launcher ?? (await which(spec.cmd) ? spec.cmd : null);

  if (cli) {
    launchEditor(spec, cli, positionArgs ?? [target]);
    return { via: target === path ? spec.cmd : `${spec.cmd} (workspace file)` };
  }

  if (spec.app && (await macAppExists(spec.app))) {
    Bun.spawn(["open", "-a", spec.app, target], {
      windowsHide: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    return {
      via:
        target === path
          ? `${spec.app} (app bundle)`
          : `${spec.app} (workspace file)`,
    };
  }

  throw new Error(
    `${spec.name}: neither CLI '${spec.cmd}' on PATH nor app bundle '${spec.app}.app' found`,
  );
}

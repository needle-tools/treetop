import { test, expect, describe } from "bun:test";
import { mkdtemp, writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  buildRestoreWindowScript,
  detectEditors,
  editorGotoArgs,
  findWorkspaceFile,
  findWindowsFork,
  isUrlLike,
  macFileManagerOpenCommand,
  resetDetectEditorsCache,
  windowsOpenCommand,
  windowsFileManagerLaunch,
  windowsOpensWithNotepad,
} from "../src/open";

test("file locations use the system-associated editor unless an editor was selected", async () => {
  if (process.platform === "win32") return;
  const dir = await tempDir();
  try {
    const destination = join(dir, "a b.ts");
    const capture = join(dir, "argv.txt");
    await writeFile(destination, "fixture\n");
    const record = '#!/bin/sh\nprintf "%s\n" "$@" > "$SG_OPEN_CAPTURE"\n';
    await writeFile(join(dir, "code"), record, { mode: 0o755 });
    await writeFile(join(dir, "rider"), record, { mode: 0o755 });
    await writeFile(join(dir, "which"), '#!/bin/sh\ntest -x "$PATH/$1"\n', {
      mode: 0o755,
    });
    const launcher = process.platform === "darwin" ? "open" : "xdg-open";
    await writeFile(join(dir, launcher), record, { mode: 0o755 });
    const associatedApp = join(dir, "Rider.app");
    if (process.platform === "darwin") {
      await mkdir(join(associatedApp, "Contents/MacOS"), { recursive: true });
      await writeFile(join(associatedApp, "Contents/MacOS/rider"), record, {
        mode: 0o755,
      });
      await writeFile(
        join(dir, "osascript"),
        '#!/bin/sh\nprintf "%s\n" "$SG_OPEN_ASSOCIATION"\n',
        { mode: 0o755 },
      );
    } else {
      await writeFile(
        join(dir, "xdg-mime"),
        '#!/bin/sh\nif [ "$2" = "filetype" ]; then printf "text/plain\n"; else printf "%s\n" "$SG_OPEN_ASSOCIATION"; fi\n',
        { mode: 0o755 },
      );
    }
    const association =
      process.platform === "darwin" ? associatedApp : "jetbrains-rider.desktop";
    const runOpen = async (statement: string, app = association) => {
      const child = Bun.spawn(
        [process.execPath, "-e", statement, destination],
        {
          cwd: join(import.meta.dir, ".."),
          env: {
            ...process.env,
            PATH: dir,
            SG_OPEN_CAPTURE: capture,
            SG_OPEN_ASSOCIATION: app,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await child.exited, await new Response(child.stderr).text()).toBe(
        0,
      );
      return (await readFile(capture, "utf8")).trimEnd().split("\n");
    };
    expect(
      await runOpen(
        'import { openDefault } from "./src/open"; await openDefault(process.argv[1]);',
      ),
    ).toEqual([destination]);
    const openAtLine =
      'import { openDefault } from "./src/open"; await openDefault(process.argv[1], { line: 5, column: 3 });';
    expect(await runOpen(openAtLine)).toEqual([
      "--line",
      "5",
      "--column",
      "3",
      destination,
    ]);
    expect(await runOpen(openAtLine, "unrecognized")).toEqual([destination]);
    expect(
      await runOpen(
        'import { openIn } from "./src/open"; await openIn(process.argv[1], "rider", undefined, { line: 5, column: 3 });',
      ),
    ).toEqual(["--line", "5", "--column", "3", destination]);
    expect(
      await runOpen(
        'import { openIn } from "./src/open"; await openIn(process.argv[1], "code", undefined, { line: 5, column: 3 });',
      ),
    ).toEqual(["--goto", `${destination}:5:3`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows file manager launches visibly with native paths and literal arguments", () => {
  const launch = windowsFileManagerLaunch("C:/Users/me/session logs/a & b");
  expect(launch.cmd).toEqual(["explorer.exe", "C:\\Users\\me\\session logs\\a & b"]);
  expect(launch.windowsHide).toBe(false);
  expect(windowsFileManagerLaunch("//server/share/sessions").cmd[1]).toBe("\\\\server\\share\\sessions");
});

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "supergit-open-"));
}

test("findWindowsFork supports current Velopack and legacy installations", async () => {
  const local = await tempDir();
  await mkdir(join(local, "Fork", "current"), { recursive: true });
  expect(await findWindowsFork(local)).toBeNull();
  const current = join(local, "Fork", "current", "Fork.exe");
  await writeFile(current, "");
  expect(await findWindowsFork(local)).toBe(current);
  const legacy = join(local, "Fork", "Fork.exe");
  await writeFile(legacy, "");
  expect(await findWindowsFork(local)).toBe(legacy);
});

describe("findWorkspaceFile", () => {
  test("returns null for a missing directory", async () => {
    expect(await findWorkspaceFile("/nope/does/not/exist")).toBeNull();
  });

  test("returns null when no .code-workspace file is present", async () => {
    const d = await tempDir();
    await writeFile(join(d, "README.md"), "");
    expect(await findWorkspaceFile(d)).toBeNull();
  });

  test("returns the workspace file when there is exactly one", async () => {
    const d = await tempDir();
    await writeFile(join(d, "anything.code-workspace"), "{}");
    expect(await findWorkspaceFile(d)).toBe(join(d, "anything.code-workspace"));
  });

  test("prefers the file matching the directory basename", async () => {
    const d = await tempDir();
    await writeFile(join(d, "zzz.code-workspace"), "{}");
    const base = basename(d);
    await writeFile(join(d, `${base}.code-workspace`), "{}");
    expect(await findWorkspaceFile(d)).toBe(join(d, `${base}.code-workspace`));
  });
});

describe("buildRestoreWindowScript", () => {
  test("embeds the process name in a Get-Process call", () => {
    const script = buildRestoreWindowScript("Cursor");
    expect(script).toContain("Get-Process -Name 'Cursor'");
  });

  test("uses SW_RESTORE (9) on minimized windows", () => {
    const script = buildRestoreWindowScript("Code");
    expect(script).toContain("IsIconic");
    expect(script).toContain("ShowWindow($h, 9)");
  });

  test("doubles single quotes in process names to neutralise injection", () => {
    const script = buildRestoreWindowScript("foo'; rm -rf /; '");
    // PowerShell single-quoted strings escape ' as ''. Verify the raw
    // single quote never appears unescaped inside the Get-Process arg.
    expect(script).toContain("Get-Process -Name 'foo''; rm -rf /; '''");
  });
});

describe("isUrlLike", () => {
  test("matches scheme:// URLs", () => {
    expect(isUrlLike("http://localhost:27787/x.png")).toBe(true);
    expect(isUrlLike("https://github.com/a/b")).toBe(true);
    expect(isUrlLike("file:///C:/Users/me/x.png")).toBe(true);
    expect(isUrlLike("file:///home/me/x.png")).toBe(true);
  });

  test("does NOT match Windows drive paths, back- or forward-slash", () => {
    // A clicked link / link target may arrive with either separator —
    // both must read as a local file (colon but no `://`).
    expect(isUrlLike("C:\\Users\\me\\.claude.json")).toBe(false);
    expect(isUrlLike("C:\\Users\\me\\photo.png")).toBe(false);
    expect(isUrlLike("C:/Users/me/.claude.json")).toBe(false);
    expect(isUrlLike("C:/Users/me/photo.png")).toBe(false);
  });

  test("does NOT match Linux / macOS absolute paths", () => {
    expect(isUrlLike("/home/me/.claude.json")).toBe(false);
    expect(isUrlLike("/Users/me/Library/photo.png")).toBe(false);
    expect(isUrlLike("/usr/local/bin/thing")).toBe(false);
  });

  test("does NOT match relative or UNC paths", () => {
    expect(isUrlLike("./attachments/paste.png")).toBe(false);
    expect(isUrlLike("../config.json")).toBe(false);
    expect(isUrlLike("attachments/paste.png")).toBe(false);
    expect(isUrlLike("\\\\server\\share\\file.json")).toBe(false);
  });
});

describe("windowsOpensWithNotepad", () => {
  const base = {
    isUrl: false,
    hasExtension: true,
    hasAssociation: false,
    isRegularFile: true,
  };

  test("true only for an unassociated local file with an extension", () => {
    expect(windowsOpensWithNotepad(base)).toBe(true);
  });

  test("URLs never go to notepad (terminal link handler posts here too)", () => {
    // Regression: a clicked http(s) link must reach the browser via
    // `start`, not open notepad with the URL as a filename.
    expect(windowsOpensWithNotepad({ ...base, isUrl: true })).toBe(false);
  });

  test("directories (folder links) stay on `start` → Explorer", () => {
    expect(
      windowsOpensWithNotepad({ ...base, hasExtension: false, isRegularFile: false }),
    ).toBe(false);
  });

  test("associated files use the default app, not notepad", () => {
    expect(windowsOpensWithNotepad({ ...base, hasAssociation: true })).toBe(
      false,
    );
  });

  test("a missing / non-regular path stays on `start`", () => {
    expect(windowsOpensWithNotepad({ ...base, isRegularFile: false })).toBe(
      false,
    );
  });
});

describe("windowsOpenCommand", () => {
  test("opens a local file through its registered handler", () => {
    const path = "C:\\Users\\me\\photo.png";
    const cmd = windowsOpenCommand(path, false);
    expect(cmd.slice(0, 4)).toEqual([
      "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    ]);
    const script = Buffer.from(cmd[4], "base64").toString("utf16le");
    expect(script).toContain("Start-Process -FilePath");
    expect(script).toContain(Buffer.from(path, "utf16le").toString("base64"));
  });

  test("notepad route when useNotepad is set", () => {
    // .json is unassociated on stock Windows — `start` would no-op, so
    // the file must still open via notepad (the bug this fixes).
    const cmd = windowsOpenCommand("C:\\Users\\me\\.claude.json", true);
    expect(cmd).toEqual(["notepad", "C:\\Users\\me\\.claude.json"]);
  });

  test("passes spaces, apostrophes, and ampersands in local file names literally", () => {
    const path = "C:\\Program Files\\O’Brien's notes & files.txt";
    const cmd = windowsOpenCommand(path, false);
    const script = Buffer.from(cmd[4], "base64").toString("utf16le");
    expect(script).toContain(Buffer.from(path, "utf16le").toString("base64"));
    expect(script).not.toContain(path);
  });
});

describe("macFileManagerOpenCommand", () => {
  test("reveals files in Finder", () => {
    expect(
      macFileManagerOpenCommand({
        path: "/repo/src/App.svelte",
        isDirectory: false,
      }),
    ).toEqual(["open", "-R", "/repo/src/App.svelte"]);
  });

  test("opens directories in Finder", () => {
    expect(
      macFileManagerOpenCommand({
        path: "/repo/src",
        isDirectory: true,
      }),
    ).toEqual(["open", "/repo/src"]);
  });
});

test("file manager opens the parent folder when direct file reveal is unavailable", async () => {
  expect(windowsFileManagerLaunch("C:/repo/a b.ts", true).cmd).toEqual([
    "explorer.exe",
    "/select,",
    "C:\\repo\\a b.ts",
  ]);
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const dir = await tempDir();
  try {
    const file = join(dir, "a b.ts");
    const capture = join(dir, "file-manager.txt");
    await writeFile(file, "");
    await writeFile(join(dir, "which"), '#!/bin/sh\ntest -x "$PATH/$1"\n', {
      mode: 0o755,
    });
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    await writeFile(
      join(dir, opener),
      '#!/bin/sh\nprintf "%s\n" "$@" >> "$SG_OPEN_CAPTURE"\nif [ "$1" = "-R" ]; then exit 1; fi\n',
      { mode: 0o755 },
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'import { openIn } from "./src/open"; await openIn(process.argv[1], "files");',
        file,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, PATH: dir, SG_OPEN_CAPTURE: capture },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    expect((await readFile(capture, "utf8")).trimEnd().split("\n")).toEqual(
      process.platform === "darwin" ? ["-R", file, dir] : [dir],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("detectEditors caching", () => {
  test("returns the same array reference on rapid repeat calls (cache hit)", async () => {
    resetDetectEditorsCache();
    const a = await detectEditors();
    const b = await detectEditors();
    // Same reference means the second call short-circuited and didn't
    // re-spawn `which` / re-probe /Applications. If this ever fails, the
    // cache has been bypassed and /api/editors is paying full cost again.
    expect(b).toBe(a);
  });

  test("resetDetectEditorsCache forces a fresh probe", async () => {
    resetDetectEditorsCache();
    const a = await detectEditors();
    resetDetectEditorsCache();
    const b = await detectEditors();
    expect(b).not.toBe(a);
    // …but the detected editors themselves should be identical
    // (the host's filesystem didn't change between calls).
    expect(b).toEqual(a);
  });
});

test("Windows URL opening passes query separators and apostrophes literally", async () => {
  const url = "http://localhost:27787/api/timelapse/video?day=2026-11-17&variant=motion-blur&name=O'Brien%20!";
  const cmd = windowsOpenCommand(url,false);
  expect(cmd).not.toContain("/c");
  const encoded=cmd[cmd.indexOf("-EncodedCommand")+1];
  const script=Buffer.from(encoded,"base64").toString("utf16le");
  expect(script).toContain("Start-Process -FilePath");
  expect(script).toContain(Buffer.from(url, "utf16le").toString("base64"));
  if(process.platform === "win32") {
    // Intercept only the OS launch; execute the real generated PowerShell command.
    const harness="function Start-Process { param([string]$FilePath) ConvertTo-Json -Compress -InputObject $FilePath }; "+script;
    const child=Bun.spawn([cmd[0],"-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(harness,"utf16le").toString("base64")],{windowsHide:true,stdout:"pipe",stderr:"pipe"});
    const output=await new Response(child.stdout).text();
    expect(await child.exited,await new Response(child.stderr).text()).toBe(0);
    expect(JSON.parse(output.trim())).toBe(url);
  }
});

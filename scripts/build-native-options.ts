import { open } from "node:fs/promises";
// ssh2 catches a missing CPU detector and uses its normal crypto defaults.
// Keep this optional native addon out of the standalone daemon bundle.
export const DAEMON_BUILD_EXTERNALS = ["cpu-features"];

// Background executables must not allocate a console or Windows Terminal host.
// A spawn-time windowsHide flag alone does not change the executable subsystem.
export const NATIVE_BACKGROUND_COMPILE_ARGS =
  process.platform === "win32" ? ["--windows-hide-console"] : [];

/** Set the Windows GUI subsystem before packaging our own background binaries.
 * Bun's hide-console flag can leave a console-subsystem PE in 1.3.14; the OS
 * must not create a console host before JavaScript startup gets to hide it. */
export async function setWindowsGuiSubsystem(path: string): Promise<void> {
  const file = await open(path, "r+");
  try {
    const dos = Buffer.alloc(64);
    await file.read(dos, 0, dos.length, 0);
    if (dos.readUInt16LE(0) !== 0x5a4d)
      throw new Error("Not a Windows executable: " + path);
    const peOffset = dos.readUInt32LE(0x3c);
    const header = Buffer.alloc(96);
    await file.read(header, 0, header.length, peOffset);
    if (
      header.readUInt32LE(0) !== 0x4550 ||
      ![0x10b, 0x20b].includes(header.readUInt16LE(24))
    )
      throw new Error("Invalid PE header: " + path);
    const subsystem = Buffer.alloc(2);
    subsystem.writeUInt16LE(2); // IMAGE_SUBSYSTEM_WINDOWS_GUI: no console allocation.
    await file.write(subsystem, 0, 2, peOffset + 24 + 68);
  } finally {
    await file.close();
  }
}

// Both packages export an "electrobun" bin. Select the CLI explicitly so
// npm and Bun's symlink ordering cannot switch the installer format.
export function electrobunBuildSteps(platform: NodeJS.Platform): string[][] {
  const mac = platform === "darwin";
  const sdk = mac ? "electrobun-macos" : "electrobun";
  return [
    ...(mac ? [] : [[process.execPath, "run", "scripts/patch-launcher.ts"]]),
    [process.execPath, "run", "build:native"],
    ["node", `node_modules/${sdk}/bin/electrobun.cjs`, "build", "--env=stable"],
  ];
}

// Hutch selects the Bun version. Check the actual packaged runtime for
// the foreign-thread callback fix (oven-sh/bun#31332) before distribution.
export function validateMacRuntime(manifest: {
  mainProcess?: string;
  runtimeVersions?: { bun?: string };
}) {
  const bun = manifest.runtimeVersions?.bun;
  if (manifest.mainProcess !== "bun" || !bun || !Bun.semver.satisfies(bun, ">=1.4.0")) {
    throw new Error("Treetop requires a bundled Bun runtime >=1.4.0");
  }
}

if (import.meta.main) {
  for (const command of electrobunBuildSteps(process.platform)) {
    const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
    const status = await child.exited;
    if (status !== 0) process.exit(status);
  }
}

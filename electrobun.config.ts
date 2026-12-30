// Electrobun wraps `build/supergit-native/` (produced by `bun run build:native`)
// into a native app bundle per platform. The flat layout differs by OS:
//   macOS / Linux: `supergit`, `pty-helper`
//   Windows:       `supergit.exe`, `pty-helper.exe`
// We branch the copy: map accordingly and keep .exe files out of the asar
// (asarUnpack) so the daemon can spawn pty-helper.exe as a child process.

import type { ElectrobunConfig } from "electrobun";

const macCEF = process.env.TREETOP_MAC_RENDERER === "cef";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const exe = isWin ? ".exe" : "";

export default {
  app: {
    name: "Treetop",
    identifier: "tools.needle.supergit",
    version: "0.1.8",
  },
  // Runtime is top-level: Electrobun copies this into Resources/build.json.
  // The native tray/menu-bar owner must survive closing the last window.
  runtime: { exitOnLastWindowClosed: false },
  build: {
    // Hutch supplies the matching Bun runtime on macOS. The v1 SDK
    // needs an explicit version for foreign-thread callback safety.
    ...(isMac ? { mainProcess: "bun" as const } : { bunVersion: "1.4.4" }),
    bun: {
      entrypoint: "src/electrobun/index.ts",
    },
    mac: {
      bundleCEF: macCEF,
      defaultRenderer: macCEF ? "cef" : "native",
      icons: "icon.iconset",
      entitlements: {
        "com.apple.security.device.audio-input":
          "Treetop uses the microphone for global voice mode.",
      },
    },
    win: {
      icon: "icon.ico",
    },
    // v2 already writes copies to Resources/app on disk. Keep the
    // v1 unpack list for the Windows installer and Linux builds.
    ...(isMac ? {} : {
      asarUnpack: [
        "*.node", "*.dll", "*.dylib", "*.so", "*.exe", "ui/**",
        "tray.png", "tray.ico", "supergit", "supergit.exe", "pty-helper",
        "pty-helper.exe", "terminal-broker", "terminal-broker.exe",
        "install-payload/**",
      ],
    }),
    copy: {
      // SVG-derived transparent template at 4x the menu-bar point size.
      "tray.png": "tray.png",
      "icon.ico": "tray.ico",
      [`build/supergit-native/supergit${exe}`]: `supergit${exe}`,
      [`build/supergit-native/pty-helper${exe}`]: `pty-helper${exe}`,
      [`build/supergit-native/terminal-broker${exe}`]: `terminal-broker${exe}`,
      "build/supergit-native/ui": "ui",
      "build/supergit-native/build-info.json": "build-info.json",
      "build/supergit-native/install-payload": "install-payload",
    },
  },
} satisfies ElectrobunConfig;

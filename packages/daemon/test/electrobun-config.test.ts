import { describe, expect, test } from "bun:test";
import electrobunConfig from "../../../electrobun.config";
import { validateMacRuntime } from "../../../scripts/build-native-options";
import { preserveNativeCallbackPointers } from "../../../scripts/patch-launcher";
import { macInstallerWindowSource } from "../../../scripts/installer-progress";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform === "darwin") {
  test("generated macOS installer window compiles with AppKit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "treetop-installer-compile-"));
    try {
      const source = join(directory, "installer-window.swift");
      await writeFile(source, macInstallerWindowSource);
      const child = Bun.spawn(["/usr/bin/xcrun", "swiftc", source,
        "-framework", "AppKit", "-o", join(directory, "installer-window")],
        { stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect({ code, diagnostics: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, diagnostics: "" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
}

describe("electrobun config", () => {
  test("native runtime includes the cross-thread FFI callback heap corruption fix", () => {
    if (process.platform === "darwin") {
      expect(electrobunConfig.build).toMatchObject({ mainProcess: "bun" });
      expect(electrobunConfig.build).not.toHaveProperty("asarUnpack");
      expect(electrobunConfig.build).not.toHaveProperty("bunVersion");
    } else {
      expect(Bun.semver.satisfies(electrobunConfig.build.bunVersion ?? "1.3.13", ">=1.4.0")).toBe(true);
    }
    const manifest = { mainProcess: "bun", electrobunVersion: "2.0.8", runtimeVersions: { bun: "1.4.4" } };
    expect(() => validateMacRuntime(manifest)).not.toThrow();
    expect(() => validateMacRuntime({ ...manifest, runtimeVersions: { bun: "1.3.14" } })).toThrow();
    expect(() => validateMacRuntime({ ...manifest, mainProcess: "cottontail" })).toThrow();
    expect(() => validateMacRuntime({})).toThrow();
  });
  function macBuild(renderer: string) {
    const result = Bun.spawnSync([
      process.execPath, "-e",
      'import config from "./electrobun.config.ts"; console.log(JSON.stringify(config.build.mac))',
    ], {
      cwd: join(import.meta.dir, "../../.."),
      env: { ...process.env, TREETOP_MAC_RENDERER: renderer },
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  }

  test("mac builds can opt into Chromium with its matching framework", () => {
    expect(macBuild("cef")).toMatchObject({
      bundleCEF: true,
      defaultRenderer: "cef",
    });
  });
  test("mac native app keeps WebKit and declares microphone permission for voice", () => {
    const mac = macBuild("");
    expect(mac.bundleCEF).not.toBe(true);
    expect(mac.defaultRenderer ?? "native").toBe("native");
    expect(mac.entitlements).toMatchObject({
      "com.apple.security.device.audio-input":
        "Treetop uses the microphone for global voice mode.",
    });
  });
});

// Run against the actual distribution runtime, not the test runner's Bun.
// This uses native Windows threads without creating a window or contacting a daemon.
if (process.platform === "win32" && process.env.TREETOP_NATIVE_RUNTIME_TEST) {
  test("packaged runtime survives callbacks from foreign Windows threads", async () => {
    const child = Bun.spawn([process.env.TREETOP_NATIVE_RUNTIME_TEST!, "--eval", preserveNativeCallbackPointers(`
      const { dlopen, JSCallback, CString, ptr, FFIType } = require("bun:ffi");
      const kernel = dlopen("kernel32.dll", {
        CreateThread: { args: ["ptr", "u64", "ptr", "ptr", "u32", "ptr"], returns: "ptr" },
        CloseHandle: { args: ["ptr"], returns: "bool" },
      });
      let seen = 0;
      let decoded = "";
      const text = Buffer.from("dom-ready\\0");
      const event = new JSCallback(
        value => { decoded = new CString(value).toString(); },
        { args: [FFIType.cstring], returns: "void", threadsafe: true },
);
      const eventThread = kernel.symbols.CreateThread(null, 0, event.ptr, ptr(text), 0, null);
      if (!eventThread) throw Error("CreateThread failed");
      kernel.symbols.CloseHandle(eventThread);
      const callback = new JSCallback(() => { seen++; }, {
        args: ["ptr"], returns: "u32", threadsafe: true,
      });
      for (let batch = 0; batch < 100; batch++) {
        for (let i = 0; i < 100; i++) {
          const handle = kernel.symbols.CreateThread(null, 0, callback.ptr, null, 0, null);
          if (!handle) throw Error("CreateThread failed");
          kernel.symbols.CloseHandle(handle);
        }
        await Bun.sleep(10);
      }
      const deadline = Date.now() + 5000;
      while (seen < 10000 && Date.now() < deadline) await Bun.sleep(10);
      console.log(JSON.stringify({ seen, decoded }));
      process.exit(seen === 10000 && decoded === "dom-ready" ? 0 : 1);
    `)], { windowsHide: true, stdout: "pipe", stderr: "pipe", timeout: 15000 });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout).seen).toBe(10000);
    expect(JSON.parse(stdout).decoded).toBe("dom-ready");
  }, 20000);
}

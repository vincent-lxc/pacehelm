import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBrowserLaunchEnv,
  findLinuxXdgOpen,
  openPairInBrowser,
  parseCompareCliArgs,
  resolveBrowserOpenCommand,
  runCompareCli,
  shouldAutoOpenBrowser,
  validateLocalPairUrl,
  type BrowserSpawnFn,
  type OpenPairInBrowserOptions,
  type OpenPairInBrowserResult,
} from "../../packages/compare/index.ts";

function makeMockChild(callOrder: string[]) {
  const listeners = new Map<string, Array<(err: Error) => void>>();
  return {
    child: {
      once(event: "error", listener: (err: Error) => void) {
        callOrder.push(`once:${event}`);
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
      unref() {
        callOrder.push("unref");
      },
    },
    emitError(err: Error) {
      const list = listeners.get("error") ?? [];
      listeners.delete("error");
      for (const listener of list) {
        listener(err);
      }
    },
  };
}

describe("packages/compare CLI --no-open parsing", () => {
  it("defaults openBrowser to true and disables it with --no-open", async () => {
    expect(parseCompareCliArgs(["compare"]).openBrowser).toBe(true);
    expect(parseCompareCliArgs(["compare", "--no-open"]).openBrowser).toBe(false);
    expect(parseCompareCliArgs(["--help"]).openBrowser).toBe(true);
    expect(parseCompareCliArgs(["--version"]).openBrowser).toBe(true);

    const out: string[] = [];
    const helpRes = await runCompareCli(["compare", "--help"], {
      stdout: (line) => out.push(line),
      stderr: () => undefined,
      waitForShutdown: false,
    });
    expect(helpRes.exitCode).toBe(0);
    expect(out.join("\n")).toContain("--no-open");
  });
});

describe("packages/compare validateLocalPairUrl", () => {
  it("accepts canonical loopback /pair URLs with valid explicit ports", () => {
    expect(validateLocalPairUrl("http://127.0.0.1:4789/pair")).toBe("http://127.0.0.1:4789/pair");
    expect(validateLocalPairUrl("http://127.0.0.1:80/pair")).toBe("http://127.0.0.1:80/pair");
    expect(validateLocalPairUrl("http://127.0.0.1:1/pair")).toBe("http://127.0.0.1:1/pair");
    expect(validateLocalPairUrl("http://127.0.0.1:65535/pair")).toBe("http://127.0.0.1:65535/pair");
  });

  it("rejects non-loopback hosts, tokens, queries, fragments, bad ports, and control characters", () => {
    const invalidUrls = [
      "",
      "https://127.0.0.1:4789/pair",
      "http://localhost:4789/pair",
      "http://0.0.0.0:4789/pair",
      "http://example.com:4789/pair",
      "http://127.0.0.1:4789/ui",
      "http://127.0.0.1:4789/pair/sub",
      "http://127.0.0.1:4789/pair#token=secret123",
      "http://127.0.0.1:4789/pair#",
      "http://127.0.0.1:4789/pair?manual=1",
      "http://127.0.0.1:4789/pair?",
      "http://user:pass@127.0.0.1:4789/pair",
      "http://127.0.0.1:0/pair",
      "http://127.0.0.1:65536/pair",
      "http://127.0.0.1:04789/pair",
      "http://127.0.0.1/pair",
      " http://127.0.0.1:4789/pair",
      "http://127.0.0.1:4789/pair\n",
      "http://127.0.0.1:4789/pair\u0000",
    ];
    for (const url of invalidUrls) {
      expect(() => validateLocalPairUrl(url), `expected rejection for ${JSON.stringify(url)}`).toThrow();
    }
  });
});

describe("packages/compare shouldAutoOpenBrowser", () => {
  it("opens in interactive desktop sessions across darwin, win32, and graphical linux", () => {
    expect(
      shouldAutoOpenBrowser({ isTTY: true, waitForShutdown: true, platform: "darwin", env: {} }),
    ).toEqual({ shouldOpen: true });
    expect(
      shouldAutoOpenBrowser({ isTTY: true, waitForShutdown: true, platform: "win32", env: {} }),
    ).toEqual({ shouldOpen: true });
    expect(
      shouldAutoOpenBrowser({
        isTTY: true,
        waitForShutdown: true,
        platform: "linux",
        env: { DISPLAY: ":0" },
      }),
    ).toEqual({ shouldOpen: true });
    expect(
      shouldAutoOpenBrowser({
        isTTY: true,
        waitForShutdown: true,
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-0" },
      }),
    ).toEqual({ shouldOpen: true });
    for (const ciVal of ["", "0", "false", " FALSE "]) {
      expect(
        shouldAutoOpenBrowser({
          isTTY: true,
          waitForShutdown: true,
          platform: "darwin",
          env: { CI: ciVal },
        }),
      ).toEqual({ shouldOpen: true });
    }
  });

  it("skips with exact reason for opt-out, non-TTY, CI, SSH, headless Linux, and unsupported platforms", () => {
    expect(shouldAutoOpenBrowser({ noOpen: true, isTTY: true, platform: "darwin", env: {} })).toEqual({
      shouldOpen: false,
      reason: "flag_disabled",
    });
    expect(
      shouldAutoOpenBrowser({ waitForShutdown: false, isTTY: true, platform: "darwin", env: {} }),
    ).toEqual({
      shouldOpen: false,
      reason: "non_interactive_run",
    });
    expect(shouldAutoOpenBrowser({ isTTY: false, platform: "darwin", env: {} })).toEqual({
      shouldOpen: false,
      reason: "not_tty",
    });
    for (const ciVal of ["true", "1", "yes"]) {
      expect(
        shouldAutoOpenBrowser({ isTTY: true, platform: "darwin", env: { CI: ciVal } }),
      ).toEqual({
        shouldOpen: false,
        reason: "ci",
      });
    }
    for (const sshKey of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] as const) {
      expect(
        shouldAutoOpenBrowser({
          isTTY: true,
          platform: "darwin",
          env: { [sshKey]: "127.0.0.1 12345 127.0.0.1 22" },
        }),
      ).toEqual({
        shouldOpen: false,
        reason: "ssh",
      });
    }
    expect(
      shouldAutoOpenBrowser({ isTTY: true, platform: "linux", env: {} }),
    ).toEqual({
      shouldOpen: false,
      reason: "headless_linux",
    });
    expect(
      shouldAutoOpenBrowser({ isTTY: true, platform: "freebsd", env: {} }),
    ).toEqual({
      shouldOpen: false,
      reason: "unsupported_platform",
    });
  });
});

describe("packages/compare resolveBrowserOpenCommand and findLinuxXdgOpen", () => {
  const pairUrl = "http://127.0.0.1:4789/pair";

  it("constructs shell-free commands for darwin, win32, and linux", () => {
    expect(resolveBrowserOpenCommand(pairUrl, { platform: "darwin", env: {} })).toEqual({
      command: "/usr/bin/open",
      args: [pairUrl],
    });
    expect(resolveBrowserOpenCommand(pairUrl, { platform: "win32", env: {} })).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, { platform: "win32", env: { SystemRoot: "D:\\WinOS" } }),
    ).toEqual({
      command: "D:\\WinOS\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, { platform: "win32", env: { SYSTEMROOT: "E:\\Windows" } }),
    ).toEqual({
      command: "E:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "win32",
        env: { SystemRoot: "   ", SYSTEMROOT: "E:\\Windows" },
      }),
    ).toEqual({
      command: "E:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "win32",
        env: { SystemRoot: "", SYSTEMROOT: "F:\\WinNT" },
      }),
    ).toEqual({
      command: "F:\\WinNT\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "win32",
        env: { SystemRoot: "   ", SYSTEMROOT: "   " },
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows\\..\\evil" },
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "linux",
        env: { DISPLAY: ":0" },
        resolveLinuxOpener: () => "/usr/bin/xdg-open",
      }),
    ).toEqual({
      command: "/usr/bin/xdg-open",
      args: [pairUrl],
    });
    expect(
      resolveBrowserOpenCommand(pairUrl, {
        platform: "linux",
        env: { DISPLAY: ":0" },
        resolveLinuxOpener: () => null,
      }),
    ).toBeNull();
  });

  it("ignores relative, world-writable, and sticky world-writable PATH entries when locating xdg-open", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-xdg-test-"));
    const safeDir = path.join(tmpDir, "safe");
    const unsafeDir = path.join(tmpDir, "unsafe");
    const stickyDir = path.join(tmpDir, "sticky-unsafe");
    try {
      fs.mkdirSync(safeDir, { mode: 0o755 });
      fs.mkdirSync(unsafeDir, { mode: 0o755 });
      fs.mkdirSync(stickyDir, { mode: 0o755 });
      if (process.platform !== "win32") {
        fs.chmodSync(unsafeDir, 0o777);
        fs.chmodSync(stickyDir, 0o1777);
      }
      const fakeSafe = path.join(safeDir, "xdg-open");
      const fakeUnsafe = path.join(unsafeDir, "xdg-open");
      const fakeSticky = path.join(stickyDir, "xdg-open");
      fs.writeFileSync(fakeSafe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(fakeUnsafe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(fakeSticky, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      expect(findLinuxXdgOpen({ PATH: "." }, [])).toBeNull();
      if (process.platform !== "win32") {
        expect((fs.statSync(stickyDir).mode & 0o1002) === 0o1002).toBe(true);
        expect(findLinuxXdgOpen({ PATH: unsafeDir }, [])).toBeNull();
        expect(findLinuxXdgOpen({ PATH: stickyDir }, [])).toBeNull();
        expect(findLinuxXdgOpen({ PATH: `.:${unsafeDir}:${stickyDir}:${safeDir}` }, [])).toBe(
          fakeSafe,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("packages/compare buildBrowserLaunchEnv", () => {
  it("strips loader-injection and sensitive env vars while preserving desktop session vars", () => {
    const filtered = buildBrowserLaunchEnv({
      NODE_OPTIONS: "--inspect",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      "BASH_FUNC_myfn%%": "() { echo pwned; }",
      "bash_func_lower%%": "() { :; }",
      COMSPEC: "C:\\evil.exe",
      OPENAI_API_KEY: "sk-test-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      GITHUB_TOKEN: "ghp-secret",
      PACEHELM_SESSION_TOKEN: "session-secret",
      DISPLAY: ":1",
      WAYLAND_DISPLAY: "wayland-0",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      HOME: "/home/dev",
      PATH: "/usr/bin:/bin",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\dev",
      UNSET_VALUE: undefined,
    });

    expect(filtered.NODE_OPTIONS).toBeUndefined();
    expect(filtered.LD_PRELOAD).toBeUndefined();
    expect(filtered.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(filtered["BASH_FUNC_myfn%%"]).toBeUndefined();
    expect(filtered["bash_func_lower%%"]).toBeUndefined();
    expect(filtered.COMSPEC).toBeUndefined();
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
    expect(filtered.GITHUB_TOKEN).toBeUndefined();
    expect(filtered.PACEHELM_SESSION_TOKEN).toBeUndefined();
    expect(filtered.UNSET_VALUE).toBeUndefined();

    expect(filtered.DISPLAY).toBe(":1");
    expect(filtered.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(filtered.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(filtered.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(filtered.HOME).toBe("/home/dev");
    expect(filtered.PATH).toBe("/usr/bin:/bin");
    expect(filtered.SystemRoot).toBe("C:\\Windows");
    expect(filtered.USERPROFILE).toBe("C:\\Users\\dev");
  });
});

describe("packages/compare openPairInBrowser", () => {
  const pairUrl = "http://127.0.0.1:4789/pair";

  it("spawns detached with shell: false, binds error before unref, and keeps args token-free", () => {
    const callOrder: string[] = [];
    const mock = makeMockChild(callOrder);
    let captured:
      | { command: string; args: readonly string[]; options: Parameters<BrowserSpawnFn>[2] }
      | undefined;

    const result = openPairInBrowser(pairUrl, {
      isTTY: true,
      waitForShutdown: true,
      platform: "darwin",
      env: { HOME: "/home/dev", OPENAI_API_KEY: "sk-hidden" },
      spawnFn: (command, args, options) => {
        captured = { command, args, options };
        return mock.child;
      },
    });

    expect(result).toEqual({
      opened: true,
      url: pairUrl,
      command: "/usr/bin/open",
      args: [pairUrl],
    });
    expect(captured?.command).toBe("/usr/bin/open");
    expect(captured?.args).toEqual([pairUrl]);
    expect(captured?.args.join(" ")).not.toContain("token");
    expect(captured?.args.join(" ")).not.toContain("#");
    expect(captured?.options.shell).toBe(false);
    expect(captured?.options.detached).toBe(true);
    expect(captured?.options.stdio).toBe("ignore");
    expect(captured?.options.windowsHide).toBe(true);
    expect(captured?.options.env.OPENAI_API_KEY).toBeUndefined();
    expect(callOrder).toEqual(["once:error", "unref"]);
  });

  it("handles async child error, sync spawn throw, missing opener, and invalid URL without leaking details", () => {
    const asyncFallbacks: string[] = [];
    const mock = makeMockChild([]);
    const asyncRes = openPairInBrowser(pairUrl, {
      isTTY: true,
      waitForShutdown: true,
      platform: "darwin",
      env: {},
      spawnFn: () => mock.child,
      onFallback: (msg) => asyncFallbacks.push(msg),
    });
    expect(asyncRes.opened).toBe(true);
    mock.emitError(new Error("ENOENT /secret/local/path"));
    expect(asyncFallbacks).toEqual([`Could not open browser automatically; open ${pairUrl} manually.`]);
    expect(asyncFallbacks[0]).not.toContain("/secret/local/path");

    const syncFallbacks: string[] = [];
    const syncRes = openPairInBrowser(pairUrl, {
      isTTY: true,
      waitForShutdown: true,
      platform: "darwin",
      env: {},
      spawnFn: () => {
        throw new Error("boom /private/path");
      },
      onFallback: (msg) => syncFallbacks.push(msg),
    });
    expect(syncRes).toEqual({ opened: false, skipped: false, reason: "spawn_error" });
    expect(syncFallbacks).toEqual([`Could not open browser automatically; open ${pairUrl} manually.`]);
    expect(syncFallbacks[0]).not.toContain("/private/path");

    const missingFallbacks: string[] = [];
    let spawnCalled = false;
    const missingRes = openPairInBrowser(pairUrl, {
      isTTY: true,
      waitForShutdown: true,
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveLinuxOpener: () => null,
      spawnFn: () => {
        spawnCalled = true;
        return mock.child;
      },
      onFallback: (msg) => missingFallbacks.push(msg),
    });
    expect(missingRes).toEqual({ opened: false, skipped: false, reason: "opener_not_found" });
    expect(spawnCalled).toBe(false);
    expect(missingFallbacks).toEqual([`Could not open browser automatically; open ${pairUrl} manually.`]);

    const invalidFallbacks: string[] = [];
    const invalidRes = openPairInBrowser(`${pairUrl}#token=supersecret`, {
      isTTY: true,
      waitForShutdown: true,
      platform: "darwin",
      env: {},
      spawnFn: () => {
        spawnCalled = true;
        return mock.child;
      },
      onFallback: (msg) => invalidFallbacks.push(msg),
    });
    expect(invalidRes).toEqual({ opened: false, skipped: false, reason: "invalid_url" });
    expect(spawnCalled).toBe(false);
    expect(invalidFallbacks).toEqual([
      "Could not open browser automatically; open the /pair URL printed above.",
    ]);
    expect(invalidFallbacks[0]).not.toContain("supersecret");
  });
});

describe("packages/compare runCompareCli auto-open integration", () => {
  it("prints URLs before invoking openBrowser, supports --no-open, and routes fallback to stderr", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let seenUrl = "";
    let seenOptions: OpenPairInBrowserOptions | undefined;
    let outSnapshotBeforeOpen = "";

    const res = await runCompareCli(["compare", "--port", "0"], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      waitForShutdown: false,
      isTTY: true,
      platform: "darwin",
      env: {},
      openBrowser: (url, options): OpenPairInBrowserResult => {
        outSnapshotBeforeOpen = out.join("\n");
        seenUrl = url;
        seenOptions = options;
        return { opened: true, url, command: "/usr/bin/open", args: [url] };
      },
    });
    try {
      expect(res.exitCode).toBe(0);
      expect(err).toEqual([]);
      expect(outSnapshotBeforeOpen).toContain(`Pair in browser: ${res.url}/pair`);
      expect(outSnapshotBeforeOpen).toContain(`Local fallback UI: ${res.url}/ui`);
      expect(seenUrl).toBe(`${res.url}/pair`);
      expect(seenUrl).not.toContain("token");
      expect(seenOptions?.noOpen).toBe(false);
      expect(seenOptions?.waitForShutdown).toBe(false);
      expect(out.at(-1)).toBe(
        `Opening ${res.url}/pair in your default browser (pass --no-open to disable)...`,
      );
    } finally {
      await res.close?.();
    }

    const noOpenOut: string[] = [];
    const noOpenErr: string[] = [];
    let noOpenFlagSeen: boolean | undefined;
    const noOpenRes = await runCompareCli(["compare", "--port", "0", "--no-open"], {
      stdout: (line) => noOpenOut.push(line),
      stderr: (line) => noOpenErr.push(line),
      waitForShutdown: false,
      isTTY: true,
      platform: "darwin",
      env: {},
      openBrowser: (_url, options) => {
        noOpenFlagSeen = options.noOpen;
        options.onFallback?.("Manual fallback hint.");
        return { opened: false, skipped: false, reason: "spawn_error" };
      },
    });
    try {
      expect(noOpenRes.exitCode).toBe(0);
      expect(noOpenFlagSeen).toBe(true);
      expect(noOpenErr).toEqual(["Manual fallback hint."]);
      expect(noOpenOut.join("\n")).not.toContain("Opening http://");
    } finally {
      await noOpenRes.close?.();
    }
  });

  it("wires end-to-end launch options with mock spawnFn and cleans up signal listeners", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const callOrder: string[] = [];
    const mock = makeMockChild(callOrder);
    let spawnedArgs: readonly string[] = [];

    const prevSigint = new Set(process.listeners("SIGINT"));
    const prevSigterm = new Set(process.listeners("SIGTERM"));

    const res = await runCompareCli(["compare", "--port", "0"], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      waitForShutdown: true,
      isTTY: true,
      platform: "darwin",
      env: { HOME: "/home/dev" },
      openBrowser: (url, options) =>
        openPairInBrowser(url, {
          ...options,
          spawnFn: (_command, args) => {
            spawnedArgs = args;
            return mock.child;
          },
        }),
    });
    try {
      expect(res.exitCode).toBe(0);
      expect(err).toEqual([]);
      expect(spawnedArgs).toEqual([`${res.url}/pair`]);
      expect(callOrder).toEqual(["once:error", "unref"]);
      expect(out.at(-1)).toBe(
        `Opening ${res.url}/pair in your default browser (pass --no-open to disable)...`,
      );
    } finally {
      for (const listener of process.listeners("SIGINT")) {
        if (!prevSigint.has(listener)) {
          process.removeListener("SIGINT", listener);
        }
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!prevSigterm.has(listener)) {
          process.removeListener("SIGTERM", listener);
        }
      }
      await res.close?.();
    }
  });
});

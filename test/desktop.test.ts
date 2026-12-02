import assert from "node:assert/strict";
import test from "node:test";

import {
  DesktopLaunchError,
  findDeeplinkHandler,
  openDeeplinkWithDesktopApp,
  parseRegistryValue,
  windowsCommandExecutable,
  type DesktopQueryExecutor
} from "../src/desktop";

const DEEPLINK =
  "nullsbrawl://createAndJoinRoom?roomname=params:v2:abc&friendly=1&side=0";
const NULLS_EXE = "C:\\Games\\Nulls\\Nulls.exe";
const WINDOWS_ENV = { SystemRoot: "C:\\Windows" };

function registry(values: Record<string, string>): DesktopQueryExecutor {
  return async (executable, args) => {
    assert.equal(executable, "C:\\Windows\\System32\\reg.exe");
    const [, key, flag, name] = args;
    const lookup = flag === "/ve" ? `${key}|` : `${key}|${name}`;
    const value = values[lookup];
    if (value === undefined) {
      throw new Error("ERROR: The system was unable to find the specified registry key or value.");
    }
    const label = flag === "/ve" ? "(Default)" : name;
    return {
      stdout: `\r\n${key}\r\n    ${label}    REG_SZ    ${value}\r\n\r\n`,
      stderr: ""
    };
  };
}

const REGISTERED = {
  "HKCR\\nullsbrawl|URL Protocol": "",
  "HKCR\\nullsbrawl\\shell\\open\\command|": `"${NULLS_EXE}" --deeplink "%1"`
};

test("parses registry values, including empty and unset values", () => {
  assert.equal(
    parseRegistryValue("\r\nHKEY_CLASSES_ROOT\\x\r\n    URL Protocol    REG_SZ    \r\n"),
    ""
  );
  assert.equal(
    parseRegistryValue('\r\nHKEY_CLASSES_ROOT\\x\r\n    (Default)    REG_EXPAND_SZ    "%ProgramFiles%\\a.exe" "%1"\r\n'),
    '"%ProgramFiles%\\a.exe" "%1"'
  );
  assert.equal(
    parseRegistryValue("\r\nHKEY_CLASSES_ROOT\\x\r\n    (Default)    REG_SZ    (value not set)\r\n"),
    undefined
  );
});

test("extracts the executable from Windows open commands", () => {
  assert.equal(windowsCommandExecutable(`"${NULLS_EXE}" --deeplink "%1"`), NULLS_EXE);
  assert.equal(
    windowsCommandExecutable('C:\\Program Files\\App\\app.exe "%1"'),
    "C:\\Program Files\\App\\app.exe"
  );
  assert.equal(windowsCommandExecutable("rundll32 url.dll"), "rundll32");
});

test("finds a registered Windows URL protocol handler", async () => {
  const handler = await findDeeplinkHandler("nullsbrawl", {
    platform: "win32",
    env: WINDOWS_ENV,
    execute: registry(REGISTERED),
    fileExists: (filePath) => filePath === NULLS_EXE
  });
  assert.deepEqual(handler, { application: "Nulls.exe" });
});

test("prefers the Windows per-user association", async () => {
  const handler = await findDeeplinkHandler("nullsbrawl", {
    platform: "win32",
    execute: registry({
      ...REGISTERED,
      "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\nullsbrawl\\UserChoice|ProgId":
        "OtherApp.Url",
      "HKCR\\OtherApp.Url\\shell\\open\\command|": '"%LOCALAPPDATA%\\Other\\other.exe" "%1"'
    }),
    env: { ...WINDOWS_ENV, LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
    fileExists: () => true
  });
  assert.deepEqual(handler, { application: "other.exe" });
});

test("ignores missing or stale Windows registrations", async () => {
  assert.equal(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "win32",
      env: WINDOWS_ENV,
      execute: registry({})
    }),
    undefined
  );
  assert.equal(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "win32",
      env: WINDOWS_ENV,
      execute: registry({
        "HKCR\\nullsbrawl\\shell\\open\\command|": `"${NULLS_EXE}" "%1"`
      }),
      fileExists: () => true
    }),
    undefined,
    "keys without a URL Protocol value are not URL schemes"
  );
  assert.equal(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "win32",
      env: WINDOWS_ENV,
      execute: registry(REGISTERED),
      fileExists: () => false
    }),
    undefined
  );
});

test("finds macOS and Linux handlers", async () => {
  assert.deepEqual(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "darwin",
      execute: async (executable) => {
        assert.equal(executable, "osascript");
        return { stdout: "/Applications/Null's Brawl.app\n", stderr: "" };
      }
    }),
    { application: "Null's Brawl" }
  );
  assert.equal(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "darwin",
      execute: async () => ({ stdout: "\n", stderr: "" })
    }),
    undefined
  );
  assert.deepEqual(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "linux",
      execute: async (executable, args) => {
        assert.equal(executable, "xdg-mime");
        assert.deepEqual(args, ["query", "default", "x-scheme-handler/nullsbrawl"]);
        return { stdout: "nulls.desktop\n", stderr: "" };
      }
    }),
    { application: "nulls" }
  );
  assert.equal(
    await findDeeplinkHandler("nullsbrawl", {
      platform: "linux",
      execute: async () => {
        throw new Error("spawn xdg-mime ENOENT");
      }
    }),
    undefined
  );
});

test("opens the deeplink through the platform opener", async () => {
  const launches: Array<{ executable: string; args: readonly string[] }> = [];
  const result = await openDeeplinkWithDesktopApp(DEEPLINK, {
    platform: "win32",
    env: WINDOWS_ENV,
    execute: registry(REGISTERED),
    fileExists: () => true,
    launch: async (executable, args) => {
      launches.push({ executable, args });
    }
  });

  assert.deepEqual(result, { kind: "launched", application: "Nulls.exe" });
  assert.deepEqual(launches, [
    {
      executable: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", DEEPLINK]
    }
  ]);
});

test("does not launch anything without a handler", async () => {
  const result = await openDeeplinkWithDesktopApp(DEEPLINK, {
    platform: "linux",
    execute: async () => ({ stdout: "", stderr: "" }),
    launch: async () => {
      assert.fail("nothing should be launched");
    }
  });
  assert.deepEqual(result, { kind: "no-handler" });
});

test("reports launch failures without exposing the bearer deeplink", async () => {
  await assert.rejects(
    openDeeplinkWithDesktopApp(DEEPLINK, {
      platform: "darwin",
      execute: async () => ({ stdout: "/Applications/Nulls.app\n", stderr: "" }),
      launch: async () => {
        throw new Error(`Command failed: open ${DEEPLINK}`);
      }
    }),
    (error: unknown) =>
      error instanceof DesktopLaunchError &&
      error.message.includes("Nulls") &&
      !error.message.includes("nullsbrawl://")
  );
});

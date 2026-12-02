import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const QUERY_TIMEOUT_MS = 10_000;
const QUERY_MAX_OUTPUT_BYTES = 1024 * 1024;
const LAUNCH_SETTLE_MS = 5_000;
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i;

export interface DesktopCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export type DesktopQueryExecutor = (
  executable: string,
  args: readonly string[]
) => Promise<DesktopCommandOutput>;

export type DesktopLauncher = (
  executable: string,
  args: readonly string[]
) => Promise<void>;

export interface DeeplinkHandler {
  /** Short, user-facing application name. */
  readonly application: string;
}

export type DesktopDeeplinkResult =
  | { readonly kind: "launched"; readonly application: string }
  | { readonly kind: "no-handler" };

export interface DesktopDeeplinkOptions {
  readonly platform?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execute?: DesktopQueryExecutor;
  readonly launch?: DesktopLauncher;
  readonly fileExists?: (filePath: string) => boolean;
}

export class DesktopLaunchError extends Error {
  constructor(application: string, options?: { readonly cause?: unknown }) {
    super(
      `${application} is registered for the deeplink, but it could not be opened.`,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = "DesktopLaunchError";
  }
}

/**
 * Opens the deeplink with the application registered for its URL scheme.
 * Resolves to "no-handler" when no application is registered, so callers
 * can fall back to another delivery method.
 */
export async function openDeeplinkWithDesktopApp(
  deeplink: string,
  options: DesktopDeeplinkOptions = {}
): Promise<DesktopDeeplinkResult> {
  const scheme = SCHEME_PATTERN.exec(deeplink)?.[1];
  if (scheme === undefined) {
    throw new Error("The deeplink does not start with a URL scheme.");
  }

  const handler = await findDeeplinkHandler(scheme, options);
  if (handler === undefined) {
    return { kind: "no-handler" };
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const launch = options.launch ?? launchDetached;
  const opener = openerCommand(platform, env, deeplink);
  if (opener === undefined) {
    return { kind: "no-handler" };
  }

  try {
    await launch(opener.executable, opener.args);
  } catch (error) {
    // The underlying error can echo the command line, which contains the
    // share token, so only the application name is surfaced.
    throw new DesktopLaunchError(handler.application, { cause: error });
  }
  return { kind: "launched", application: handler.application };
}

export async function findDeeplinkHandler(
  scheme: string,
  options: DesktopDeeplinkOptions = {}
): Promise<DeeplinkHandler | undefined> {
  if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
    throw new Error(`Invalid URL scheme: ${JSON.stringify(scheme)}.`);
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execute = options.execute ?? executeQuery;
  const fileExists = options.fileExists ?? existsSync;

  try {
    switch (platform) {
      case "win32":
        return await findWindowsHandler(scheme, env, execute, fileExists);
      case "darwin":
        return await findMacHandler(scheme, execute);
      case "linux":
        return await findLinuxHandler(scheme, execute);
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

async function findWindowsHandler(
  scheme: string,
  env: NodeJS.ProcessEnv,
  execute: DesktopQueryExecutor,
  fileExists: (filePath: string) => boolean
): Promise<DeeplinkHandler | undefined> {
  const reg = windowsSystemExecutable(env, "reg.exe");

  // A per-user association chosen in Windows settings takes precedence over
  // the scheme's own class key.
  const userChoice = await queryRegistryValue(
    execute,
    reg,
    `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${scheme}\\UserChoice`,
    "ProgId"
  );
  if (userChoice !== undefined && userChoice.trim() !== "") {
    const handler = await windowsCommandHandler(
      execute,
      reg,
      `HKCR\\${userChoice.trim()}`,
      env,
      fileExists
    );
    if (handler !== undefined) {
      return handler;
    }
  }

  const urlProtocol = await queryRegistryValue(
    execute,
    reg,
    `HKCR\\${scheme}`,
    "URL Protocol"
  );
  if (urlProtocol === undefined) {
    return undefined;
  }
  return windowsCommandHandler(execute, reg, `HKCR\\${scheme}`, env, fileExists);
}

async function windowsCommandHandler(
  execute: DesktopQueryExecutor,
  reg: string,
  classKey: string,
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean
): Promise<DeeplinkHandler | undefined> {
  const command = await queryRegistryValue(
    execute,
    reg,
    `${classKey}\\shell\\open\\command`
  );
  if (command === undefined || command.trim() === "") {
    return undefined;
  }

  const executable = windowsCommandExecutable(expandWindowsVariables(command, env));
  if (executable === undefined) {
    return undefined;
  }
  // Uninstalled or moved applications often leave their registration behind.
  if (path.win32.isAbsolute(executable) && !fileExists(executable)) {
    return undefined;
  }
  return { application: path.win32.basename(executable) };
}

/**
 * Reads a registry value. Omitting `valueName` reads the default value.
 * Resolves to undefined when the key or value does not exist.
 */
async function queryRegistryValue(
  execute: DesktopQueryExecutor,
  reg: string,
  key: string,
  valueName?: string
): Promise<string | undefined> {
  let output: DesktopCommandOutput;
  try {
    output = await execute(
      reg,
      valueName === undefined ? ["query", key, "/ve"] : ["query", key, "/v", valueName]
    );
  } catch {
    return undefined;
  }
  return parseRegistryValue(output.stdout);
}

export function parseRegistryValue(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+.*?\s+REG_(?:SZ|EXPAND_SZ)(?:\s+(.*))?$/.exec(line);
    if (match !== null) {
      const value = match[1]?.trim() ?? "";
      // reg.exe prints a localized "(value not set)" for empty defaults.
      return /^\(.*\)$/.test(value) ? undefined : value;
    }
  }
  return undefined;
}

export function windowsCommandExecutable(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end > 1 ? trimmed.slice(1, end) : undefined;
  }

  const withExtension = /^(.+?\.(?:exe|com|bat|cmd))(?=\s|$)/i.exec(trimmed);
  if (withExtension?.[1] !== undefined) {
    return withExtension[1];
  }
  return trimmed.split(/\s+/)[0] || undefined;
}

function expandWindowsVariables(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    return windowsEnvValue(env, name) ?? match;
  });
}

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerName && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function windowsSystemExecutable(env: NodeJS.ProcessEnv, name: string): string {
  const systemRoot = windowsEnvValue(env, "SystemRoot");
  return systemRoot === undefined ? name : path.win32.join(systemRoot, "System32", name);
}

async function findMacHandler(
  scheme: string,
  execute: DesktopQueryExecutor
): Promise<DeeplinkHandler | undefined> {
  const script = [
    'ObjC.import("AppKit");',
    `var app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("${scheme}://"));`,
    'app.isNil() ? "" : app.path.js;'
  ].join("\n");
  const output = await execute("osascript", ["-l", "JavaScript", "-e", script]);
  const appPath = output.stdout.trim();
  if (appPath === "") {
    return undefined;
  }
  return { application: path.posix.basename(appPath).replace(/\.app$/i, "") };
}

async function findLinuxHandler(
  scheme: string,
  execute: DesktopQueryExecutor
): Promise<DeeplinkHandler | undefined> {
  const output = await execute("xdg-mime", [
    "query",
    "default",
    `x-scheme-handler/${scheme}`
  ]);
  const desktopFile = output.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (desktopFile === "") {
    return undefined;
  }
  return { application: desktopFile.replace(/\.desktop$/i, "") };
}

function openerCommand(
  platform: string,
  env: NodeJS.ProcessEnv,
  deeplink: string
): { readonly executable: string; readonly args: readonly string[] } | undefined {
  switch (platform) {
    case "win32":
      // ShellExecute through url.dll avoids cmd.exe, which would interpret
      // the "&" separators in the query string.
      return {
        executable: windowsSystemExecutable(env, "rundll32.exe"),
        args: ["url.dll,FileProtocolHandler", deeplink]
      };
    case "darwin":
      return { executable: "open", args: [deeplink] };
    case "linux":
      return { executable: "xdg-open", args: [deeplink] };
    default:
      return undefined;
  }
}

function executeQuery(
  executable: string,
  args: readonly string[]
): Promise<DesktopCommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: QUERY_TIMEOUT_MS,
        maxBuffer: QUERY_MAX_OUTPUT_BYTES
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    );
  });
}

/**
 * Starts the opener without tying it to the extension host. Openers that exit
 * quickly report their status; ones that keep running (some xdg-open
 * fallbacks run the application in the foreground) are assumed to have
 * launched after a short grace period.
 */
function launchDetached(executable: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(executable, [...args], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });

    const settle = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.unref();
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };

    const timer = setTimeout(() => settle(), LAUNCH_SETTLE_MS);
    child.once("error", (error) => settle(error));
    child.once("exit", (code, signal) => {
      settle(
        code === 0
          ? undefined
          : new Error(`The opener exited with ${code === null ? `signal ${signal}` : `code ${code}`}.`)
      );
    });
  });
}

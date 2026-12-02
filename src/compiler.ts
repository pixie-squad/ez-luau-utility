import { execFile } from "node:child_process";
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { displayPath, isGeneratedBundlePath } from "./output";

export type BundleErrorCode =
  | "DARKLUA_FAILED"
  | "DARKLUA_UNAVAILABLE"
  | "LUTE_UNAVAILABLE"
  | "MACRO_FAILED"
  | "MACROS_UNTRUSTED"
  | "OUTSIDE_WORKSPACE"
  | "READ_FAILED";

export class BundleError extends Error {
  readonly code: BundleErrorCode;
  readonly filePath: string;
  readonly start: number;
  readonly end: number;

  constructor(
    code: BundleErrorCode,
    message: string,
    filePath: string,
    options?: ErrorOptions & { readonly start?: number; readonly end?: number }
  ) {
    super(message, options);
    this.name = "BundleError";
    this.code = code;
    this.filePath = filePath;
    this.start = options?.start ?? 0;
    this.end = options?.end ?? Math.max(this.start + 1, 1);
  }
}

export interface BundleHost {
  readonly workspaceRoot: string;
  canonicalize(filePath: string): Promise<string>;
  listFiles(): Promise<readonly string[]>;
  readText(filePath: string): Promise<string>;
}

export interface BundleResult {
  readonly code: string;
}

export interface DarkluaCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandExecutor = (
  executable: string,
  args: readonly string[],
  cwd: string
) => Promise<DarkluaCommandOutput>;

export type DarkluaExecutor = CommandExecutor;

export interface CompileBundleOptions {
  readonly darkluaPath?: string;
  readonly execute?: DarkluaExecutor;
  readonly executeLute?: CommandExecutor;
  readonly allowMacros?: boolean;
  readonly macroFile?: string;
  readonly macroRunnerPath?: string;
  readonly resolveLutePath?: () => string;
}

const DARKLUA_TIMEOUT_MS = 60_000;
const DARKLUA_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const STAGING_PREFIX = "ez-luau-utility-darklua-";
const STAGING_CONFIG_NAME = ".darklua.ez-luau-utility.json";
const STAGING_OUTPUT_NAME = ".ez-luau-utility.bundle.luau";
const STAGING_MACRO_RUNNER_NAME = ".ez-luau-utility.macro-runner.luau";
const STAGING_MACRO_CONFIG_NAME = ".ez-luau-utility.macro-config.json";
const STAGING_MACRO_RESULT_NAME = ".ez-luau-utility.macro-result.json";
export const DEFAULT_MACRO_FILE = "ez-luau.macros.luau";
const MODULES_IDENTIFIER = "__modules";
const LUA_SOURCE_PATTERN = /\.(?:lua|luau)$/i;

interface StagedFile {
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly contents: string;
}

interface MacroFailure {
  readonly message?: unknown;
  readonly file?: unknown;
  readonly beginLine?: unknown;
  readonly beginColumn?: unknown;
  readonly endLine?: unknown;
  readonly endColumn?: unknown;
}

export async function compileBundle(
  entryPath: string,
  host: BundleHost,
  options: CompileBundleOptions = {}
): Promise<BundleResult> {
  const workspaceRoot = await host.canonicalize(host.workspaceRoot);
  const canonicalEntry = await host.canonicalize(entryPath);

  if (!isWithin(workspaceRoot, canonicalEntry)) {
    throw new BundleError(
      "OUTSIDE_WORKSPACE",
      "The entry file is outside its workspace folder.",
      canonicalEntry
    );
  }

  const stagingRoot = await mkdtemp(path.join(os.tmpdir(), STAGING_PREFIX));
  const stagedEntry = path.join(stagingRoot, path.relative(workspaceRoot, canonicalEntry));
  const stagedOutput = path.join(stagingRoot, STAGING_OUTPUT_NAME);
  const stagedConfig = path.join(stagingRoot, STAGING_CONFIG_NAME);

  try {
    const stagedFiles = await stageWorkspaceFiles(
      host,
      workspaceRoot,
      canonicalEntry,
      stagingRoot
    );
    await expandMacros(
      stagedFiles,
      workspaceRoot,
      canonicalEntry,
      stagingRoot,
      options
    );
    await writeFile(
      stagedConfig,
      JSON.stringify(
        {
          bundle: {
            require_mode: {
              name: "path",
              module_folder_name: "init",
              use_luau_configuration: true
            },
            modules_identifier: await modulesIdentifier(stagedFiles, stagingRoot)
          },
          // The bundle is emitted as --!nocheck, so type information is dead weight.
          // Keeping it also forces darklua to hoist each module's `export type`s to
          // the top level under collision-proof names (Job -> Job__DARKLUA_TYPE_a).
          rules: ["remove_types"]
        },
        null,
        2
      ),
      "utf8"
    );

    const executable = options.darkluaPath?.trim() || "darklua";
    const execute = options.execute ?? executeCommand;

    try {
      if (process.platform !== "win32" && path.isAbsolute(executable)) {
        await chmod(executable, 0o755).catch(() => undefined);
      }
      await execute(
        executable,
        [
          "process",
          stagedEntry,
          stagedOutput,
          "--config",
          stagedConfig,
          "--format",
          "readable"
        ],
        stagingRoot
      );
    } catch (error) {
      if (isMissingExecutable(error)) {
        throw new BundleError(
          "DARKLUA_UNAVAILABLE",
          `Could not run ${JSON.stringify(executable)}. Reinstall the extension or configure ezLuauUtility.darklua.path.`,
          canonicalEntry,
          { cause: error }
        );
      }

      throw new BundleError(
        "DARKLUA_FAILED",
        darkluaFailureMessage(error, stagingRoot, workspaceRoot),
        canonicalEntry,
        { cause: error }
      );
    }

    let output: string;
    try {
      output = await readFile(stagedOutput, "utf8");
    } catch (error) {
      throw new BundleError(
        "DARKLUA_FAILED",
        "darklua completed without producing a bundle.",
        canonicalEntry,
        { cause: error }
      );
    }

    return {
      code: `--!nocheck\n${output.replace(/^\uFEFF/, "")}`
    };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function stageWorkspaceFiles(
  host: BundleHost,
  workspaceRoot: string,
  entryPath: string,
  stagingRoot: string
): Promise<readonly StagedFile[]> {
  const files = new Map<string, string>();
  for (const filePath of [...(await host.listFiles()), entryPath]) {
    const canonicalPath = await host.canonicalize(filePath);
    if (!isWithin(workspaceRoot, canonicalPath) || isGeneratedBundlePath(canonicalPath)) {
      continue;
    }
    files.set(pathKey(canonicalPath), canonicalPath);
  }

  const stagedFiles: StagedFile[] = [];
  for (const filePath of files.values()) {
    const relativePath = path.relative(workspaceRoot, filePath);
    const stagedPath = path.join(stagingRoot, relativePath);
    let contents: string;
    try {
      contents = await host.readText(filePath);
    } catch (error) {
      throw new BundleError(
        "READ_FAILED",
        `Unable to read ${displayPath(workspaceRoot, filePath)}: ${errorMessage(error)}`,
        filePath,
        { cause: error }
      );
    }

    await mkdir(path.dirname(stagedPath), { recursive: true });
    await writeFile(stagedPath, contents, "utf8");
    stagedFiles.push({ sourcePath: filePath, relativePath, contents });
  }
  return stagedFiles;
}

async function expandMacros(
  stagedFiles: readonly StagedFile[],
  workspaceRoot: string,
  entryPath: string,
  stagingRoot: string,
  options: CompileBundleOptions
): Promise<void> {
  const macroRelativePath = normalizeMacroFile(options.macroFile);
  const macroPath = path.resolve(workspaceRoot, macroRelativePath);
  if (!isWithin(workspaceRoot, macroPath)) {
    throw new BundleError(
      "MACRO_FAILED",
      "ezLuauUtility.macros.file must point to a file inside the workspace folder.",
      entryPath
    );
  }

  const macroKey = pathKey(macroPath);
  const macroFile = stagedFiles.find((file) => pathKey(file.sourcePath) === macroKey);
  if (macroFile === undefined) {
    return;
  }
  if (!LUA_SOURCE_PATTERN.test(macroFile.relativePath)) {
    throw new BundleError(
      "MACRO_FAILED",
      "The macro file must use the .lua or .luau extension.",
      macroFile.sourcePath
    );
  }
  if (options.allowMacros === false) {
    throw new BundleError(
      "MACROS_UNTRUSTED",
      "Macros execute workspace code at bundle time. Trust this workspace to use them.",
      macroFile.sourcePath
    );
  }
  if (options.macroRunnerPath === undefined) {
    throw new BundleError(
      "LUTE_UNAVAILABLE",
      "The macro runner is unavailable. Reinstall the extension.",
      macroFile.sourcePath
    );
  }

  const files = stagedFiles
    .filter(
      (file) =>
        LUA_SOURCE_PATTERN.test(file.relativePath) &&
        pathKey(file.sourcePath) !== macroKey
    )
    .map((file) => toPosix(file.relativePath));
  if (files.length === 0) {
    return;
  }

  let executable = "lute";
  try {
    executable = options.resolveLutePath?.().trim() || executable;
  } catch (error) {
    throw new BundleError(
      "LUTE_UNAVAILABLE",
      errorMessage(error),
      macroFile.sourcePath,
      { cause: error }
    );
  }

  const runnerPath = path.join(stagingRoot, STAGING_MACRO_RUNNER_NAME);
  const configPath = path.join(stagingRoot, STAGING_MACRO_CONFIG_NAME);
  const resultPath = path.join(stagingRoot, STAGING_MACRO_RESULT_NAME);
  const macroModule = macroRequirePath(macroFile.relativePath);
  await copyFile(options.macroRunnerPath, runnerPath);
  await writeFile(
    configPath,
    JSON.stringify({
      files,
      macroFile: toPosix(macroFile.relativePath),
      macroModule,
      resultPath,
      stagingRoot,
      workspaceRoot
    }),
    "utf8"
  );

  const execute = options.executeLute ?? executeCommand;
  try {
    if (process.platform !== "win32" && path.isAbsolute(executable)) {
      await chmod(executable, 0o755).catch(() => undefined);
    }
    await execute(executable, ["run", runnerPath, configPath], stagingRoot);
  } catch (error) {
    if (isMissingExecutable(error)) {
      throw new BundleError(
        "LUTE_UNAVAILABLE",
        `Could not run ${JSON.stringify(executable)}. Reinstall the extension or configure ezLuauUtility.lute.path.`,
        macroFile.sourcePath,
        { cause: error }
      );
    }
    throw await macroError(
      error,
      resultPath,
      stagedFiles,
      workspaceRoot,
      stagingRoot,
      macroFile.sourcePath
    );
  }
}

// darklua declares the module table as a top-level local and references it from
// inside every module, so the name must not be used by any bundled source.
// Sources are read back from staging so macro-generated code is included.
async function modulesIdentifier(
  stagedFiles: readonly StagedFile[],
  stagingRoot: string
): Promise<string> {
  const sources = await Promise.all(
    stagedFiles
      .filter((file) => LUA_SOURCE_PATTERN.test(file.relativePath))
      .map((file) => readFile(path.join(stagingRoot, file.relativePath), "utf8"))
  );
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? MODULES_IDENTIFIER : `${MODULES_IDENTIFIER}${suffix}`;
    const usage = new RegExp(`(?<![A-Za-z0-9_])${candidate}(?![A-Za-z0-9_])`);
    if (!sources.some((source) => usage.test(source))) {
      return candidate;
    }
  }
}

async function macroError(
  error: unknown,
  resultPath: string,
  stagedFiles: readonly StagedFile[],
  workspaceRoot: string,
  stagingRoot: string,
  fallbackPath: string
): Promise<BundleError> {
  let failure: MacroFailure | undefined;
  try {
    failure = JSON.parse(await readFile(resultPath, "utf8")) as MacroFailure;
  } catch {
    failure = undefined;
  }

  const message =
    typeof failure?.message === "string" && failure.message.trim().length > 0
      ? failure.message
      : failureOutput(error);
  const relativePath = typeof failure?.file === "string" ? failure.file : undefined;
  const filePath =
    relativePath === undefined ? fallbackPath : path.resolve(workspaceRoot, relativePath);
  const stagedFile = stagedFiles.find(
    (file) => pathKey(file.sourcePath) === pathKey(filePath)
  );
  const range =
    stagedFile === undefined ? undefined : failureRange(stagedFile.contents, failure);
  return new BundleError(
    "MACRO_FAILED",
    message.replaceAll(stagingRoot, workspaceRoot).trim(),
    filePath,
    { cause: error, ...range }
  );
}

function failureRange(
  contents: string,
  failure: MacroFailure | undefined
): { readonly start: number; readonly end: number } | undefined {
  if (
    typeof failure?.beginLine !== "number" ||
    typeof failure.beginColumn !== "number" ||
    typeof failure.endLine !== "number" ||
    typeof failure.endColumn !== "number"
  ) {
    return undefined;
  }

  const start = offsetAt(contents, failure.beginLine, failure.beginColumn);
  const end = offsetAt(contents, failure.endLine, failure.endColumn);
  return { start, end: Math.max(start + 1, end) };
}

function offsetAt(contents: string, line: number, column: number): number {
  let offset = 0;
  for (let currentLine = 1; currentLine < line; currentLine += 1) {
    const nextLine = contents.indexOf("\n", offset);
    if (nextLine === -1) {
      return contents.length;
    }
    offset = nextLine + 1;
  }

  const lineEnd = contents.indexOf("\n", offset);
  const byteLine = Buffer.from(
    contents.slice(offset, lineEnd === -1 ? contents.length : lineEnd),
    "utf8"
  );
  const byteOffset = Math.max(0, Math.min(byteLine.length, column - 1));
  return offset + byteLine.subarray(0, byteOffset).toString("utf8").length;
}

function normalizeMacroFile(macroFile: string | undefined): string {
  return macroFile?.trim() || DEFAULT_MACRO_FILE;
}

function macroRequirePath(relativePath: string): string {
  const withoutExtension = toPosix(relativePath).replace(/\.(?:lua|luau)$/i, "");
  const moduleName = withoutExtension.endsWith("/init")
    ? withoutExtension.slice(0, -"/init".length)
    : withoutExtension;
  return moduleName.startsWith(".") ? moduleName : `./${moduleName}`;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function executeCommand(
  executable: string,
  args: readonly string[],
  cwd: string
): Promise<DarkluaCommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: DARKLUA_TIMEOUT_MS,
        maxBuffer: DARKLUA_MAX_OUTPUT_BYTES
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const failure = new Error(error.message, { cause: error }) as Error & {
            code?: string;
            stdout?: string;
            stderr?: string;
          };
          failure.code = (error as NodeJS.ErrnoException).code;
          failure.stdout = String(stdout);
          failure.stderr = String(stderr);
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    );
  });
}

function darkluaFailureMessage(
  error: unknown,
  stagingRoot: string,
  workspaceRoot: string
): string {
  const details = failureOutput(error)
    .replaceAll(stagingRoot, workspaceRoot)
    .trim();
  return details.length === 0 ? "darklua could not bundle the entry file." : details;
}

function failureOutput(error: unknown): string {
  const parts: string[] = [];
  if (typeof error === "object" && error !== null) {
    if ("stderr" in error && typeof error.stderr === "string") {
      parts.push(error.stderr);
    }
    if ("stdout" in error && typeof error.stdout === "string") {
      parts.push(error.stdout);
    }
  }
  parts.push(errorMessage(error));
  return parts.filter((part) => part.trim().length > 0).join("\n");
}

function isMissingExecutable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

function pathKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


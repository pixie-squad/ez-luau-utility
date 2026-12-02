import path from "node:path";

import * as vscode from "vscode";

import { DEFAULT_MACRO_FILE, type CompileBundleOptions } from "./compiler";
import { resolveDarkluaPath } from "./darklua";
import { resolveLutePath } from "./lute";

const DARKLUA_CONFIGURATION_SECTION = "ezLuauUtility.darklua";
const LUTE_CONFIGURATION_SECTION = "ezLuauUtility.lute";
const MACROS_CONFIGURATION_SECTION = "ezLuauUtility.macros";

export function bundleOptionsFor(
  context: vscode.ExtensionContext,
  workspaceFolderUri: vscode.Uri
): CompileBundleOptions {
  return {
    darkluaPath: resolveDarkluaPath(
      context.extensionPath,
      vscode.workspace
        .getConfiguration(DARKLUA_CONFIGURATION_SECTION)
        .get<string>("path", "")
    ),
    allowMacros: vscode.workspace.isTrusted,
    macroFile: vscode.workspace
      .getConfiguration(MACROS_CONFIGURATION_SECTION, workspaceFolderUri)
      .get<string>("file", DEFAULT_MACRO_FILE),
    macroRunnerPath: context.asAbsolutePath(path.join("resources", "macro-runner.luau")),
    resolveLutePath: () =>
      resolveLutePath(
        context.extensionPath,
        vscode.workspace
          .getConfiguration(LUTE_CONFIGURATION_SECTION)
          .get<string>("path", "")
      )
  };
}

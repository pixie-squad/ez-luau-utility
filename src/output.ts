import path from "node:path";

const SOURCE_EXTENSION = /\.(?:lua|luau)$/i;
const BUNDLE_EXTENSION = /\.bundle\.luau$/i;

export function isSupportedSourcePath(filePath: string): boolean {
  return SOURCE_EXTENSION.test(filePath);
}

export function isGeneratedBundlePath(filePath: string): boolean {
  return BUNDLE_EXTENSION.test(filePath);
}

export function makeOutputPath(entryPath: string): string {
  if (!isSupportedSourcePath(entryPath)) {
    throw new Error("The entry file must use the .lua or .luau extension.");
  }

  return entryPath.replace(SOURCE_EXTENSION, ".bundle.luau");
}

export function displayPath(workspaceRoot: string, filePath: string): string {
  const relative = path.relative(workspaceRoot, filePath);
  return (relative || path.basename(filePath)).split(path.sep).join("/");
}

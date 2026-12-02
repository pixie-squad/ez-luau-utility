import path from "node:path";

const BUNDLED_LUTE_PATHS: Readonly<Record<string, string>> = {
  "win32-x64": "bin/lute/win32-x64/lute.exe",
  "linux-x64": "bin/lute/linux-x64/lute",
  "linux-arm64": "bin/lute/linux-arm64/lute",
  "darwin-arm64": "bin/lute/darwin-arm64/lute"
};

export function resolveLutePath(
  extensionRoot: string,
  configuredPath: string | undefined,
  platform: string = process.platform,
  architecture: string = process.arch
): string {
  const override = configuredPath?.trim();
  if (override) {
    return override;
  }

  const relativePath = BUNDLED_LUTE_PATHS[`${platform}-${architecture}`];
  if (relativePath === undefined) {
    throw new Error(
      `No bundled Lute executable is available for ${platform}-${architecture}. Configure ezLuauUtility.lute.path to use macros on this platform.`
    );
  }
  return path.join(extensionRoot, ...relativePath.split("/"));
}

import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { resolveLutePath } from "../src/lute";

test("resolves bundled Lute executables for supported platforms", () => {
  const root = path.resolve("extension-root");
  assert.equal(
    resolveLutePath(root, undefined, "win32", "x64"),
    path.join(root, "bin", "lute", "win32-x64", "lute.exe")
  );
  assert.equal(
    resolveLutePath(root, "", "linux", "arm64"),
    path.join(root, "bin", "lute", "linux-arm64", "lute")
  );
  assert.equal(
    resolveLutePath(root, undefined, "darwin", "arm64"),
    path.join(root, "bin", "lute", "darwin-arm64", "lute")
  );
});

test("ships every declared Lute binary and its license", async () => {
  const root = path.resolve(".");
  for (const [platform, architecture] of [
    ["win32", "x64"],
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "arm64"]
  ] as const) {
    assert.ok((await stat(resolveLutePath(root, undefined, platform, architecture))).size > 5_000_000);
  }

  assert.match(await readFile(path.join(root, "bin", "lute", "LICENSE.txt"), "utf8"), /MIT License/);
  assert.equal((await readFile(path.join(root, "bin", "lute", "VERSION"), "utf8")).trim(), "v1.0.0");
});

test("uses an explicit Lute override and rejects unsupported platforms", () => {
  assert.equal(resolveLutePath("ignored", "  /tools/lute  ", "plan9", "mips"), "/tools/lute");
  assert.throws(
    () => resolveLutePath("extension-root", undefined, "darwin", "x64"),
    /ezLuauUtility\.lute\.path/
  );
});

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  isGeneratedBundlePath,
  isSupportedSourcePath,
  makeOutputPath
} from "../src/output";

test("derives a .bundle.luau output name from Lua and Luau entries", () => {
  assert.equal(makeOutputPath(path.join("scripts", "main.luau")), path.join("scripts", "main.bundle.luau"));
  assert.equal(makeOutputPath(path.join("scripts", "main.lua")), path.join("scripts", "main.bundle.luau"));
});

test("recognizes supported sources and generated bundles case-insensitively", () => {
  assert.equal(isSupportedSourcePath("main.LUAU"), true);
  assert.equal(isSupportedSourcePath("main.txt"), false);
  assert.equal(isGeneratedBundlePath("main.BUNDLE.LUAU"), true);
  assert.equal(isGeneratedBundlePath("main.luau"), false);
});

test("rejects output naming for unsupported entry extensions", () => {
  assert.throws(() => makeOutputPath("main.txt"), /\.lua or \.luau/);
});

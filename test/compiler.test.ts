import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  BundleError,
  compileBundle,
  type BundleHost,
  type DarkluaExecutor
} from "../src/compiler";
import { resolveDarkluaPath } from "../src/darklua";
import { resolveLutePath } from "../src/lute";

class MemoryHost implements BundleHost {
  readonly workspaceRoot: string;
  private readonly files = new Map<string, string>();

  constructor(files: Record<string, string>) {
    this.workspaceRoot = path.resolve("virtual-workspace");
    for (const [relativePath, contents] of Object.entries(files)) {
      this.files.set(this.key(this.file(relativePath)), contents);
    }
  }

  file(relativePath: string): string {
    return path.resolve(this.workspaceRoot, relativePath);
  }

  async canonicalize(filePath: string): Promise<string> {
    return path.resolve(filePath);
  }

  async listFiles(): Promise<readonly string[]> {
    return [...this.files.keys()];
  }

  async readText(filePath: string): Promise<string> {
    const contents = this.files.get(this.key(filePath));
    if (contents === undefined) {
      throw new Error(`ENOENT: ${filePath}`);
    }
    return contents;
  }

  private key(filePath: string): string {
    const normalized = path.normalize(path.resolve(filePath));
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  }
}

test("stages buffered workspace files and bundles them with darklua", async () => {
  const host = new MemoryHost({
    "main.luau": 'return require("./value")',
    "value.luau": "return 42",
    ".luaurc": JSON.stringify({ aliases: { shared: "./shared" } }),
    "old.bundle.luau": "generated output should not be staged"
  });

  const execute: DarkluaExecutor = async (executable, args, cwd) => {
    assert.equal(executable, "custom-darklua");
    assert.equal(args[0], "process");
    assert.equal(args.at(-2), "--format");
    assert.equal(args.at(-1), "readable");

    const inputPath = args[1];
    const outputPath = args[2];
    const configIndex = args.indexOf("--config");
    assert.ok(inputPath);
    assert.ok(outputPath);
    assert.notEqual(configIndex, -1);

    assert.equal(await readFile(inputPath, "utf8"), 'return require("./value")');
    assert.equal(
      await readFile(path.join(cwd, "value.luau"), "utf8"),
      "return 42"
    );
    await assert.rejects(readFile(path.join(cwd, "old.bundle.luau"), "utf8"));

    const configPath = args[configIndex + 1];
    assert.ok(configPath);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      bundle: {
        require_mode: {
          name: "path",
          module_folder_name: "init",
          use_luau_configuration: true
        },
        modules_identifier: "__modules"
      },
      rules: ["remove_types"]
    });

    await writeFile(outputPath, "return 42\n", "utf8");
    return { stdout: "", stderr: "" };
  };

  const result = await compileBundle(host.file("main.luau"), host, {
    darkluaPath: "custom-darklua",
    execute
  });

  assert.equal(result.code, "--!nocheck\nreturn 42\n");
});

async function bundledDarklua(context: TestContext): Promise<string | undefined> {
  const darkluaPath = resolveDarkluaPath(path.resolve("."), undefined);
  try {
    await access(darkluaPath);
    return darkluaPath;
  } catch {
    context.skip("no bundled darklua executable for this platform");
    return undefined;
  }
}

test("strips types so darklua does not hoist and rename them", async (context) => {
  const darkluaPath = await bundledDarklua(context);
  if (darkluaPath === undefined) {
    return;
  }

  const host = new MemoryHost({
    "src/Job.luau": [
      "export type Job = { id: number }",
      "local Job = {}",
      "function Job.new(id: number): Job",
      "\treturn { id = id }",
      "end",
      "return Job"
    ].join("\n"),
    "src/main.luau": [
      'local Job = require("./Job")',
      "type Job = Job.Job",
      "local job: Job = Job.new(1)",
      "print((job :: any).id)"
    ].join("\n")
  });

  const result = await compileBundle(host.file("src/main.luau"), host, { darkluaPath });

  assert.doesNotMatch(result.code, /DARKLUA|\btype\b|typeof|::|: number|: Job/);
  assert.match(result.code, /function Job\.new\(id\)/);
  assert.match(result.code, /local Job = __modules\.a\(\)/);
  assert.match(result.code, /local job = Job\.new\(1\)/);
});

test("picks a modules identifier that bundled sources do not use", async (context) => {
  const darkluaPath = await bundledDarklua(context);
  if (darkluaPath === undefined) {
    return;
  }

  const host = new MemoryHost({
    "main.luau": 'local __modules = require("./value")\nprint(__modules)',
    "value.luau": "local __modules2 = 2\nreturn __modules2"
  });

  const result = await compileBundle(host.file("main.luau"), host, { darkluaPath });

  assert.match(result.code, /^local __modules3 = /m);
  assert.match(result.code, /local __modules = __modules3\.a\(\)/);
});

test("reports a missing darklua executable", async () => {
  const host = new MemoryHost({ "main.luau": "return true" });
  const error = Object.assign(new Error("spawn darklua ENOENT"), {
    code: "ENOENT"
  });

  await assert.rejects(
    compileBundle(host.file("main.luau"), host, {
      execute: async () => Promise.reject(error)
    }),
    (caught: unknown) =>
      caught instanceof BundleError &&
      caught.code === "DARKLUA_UNAVAILABLE" &&
      /configure ezLuauUtility\.darklua\.path/.test(caught.message)
  );
});

test("rejects entry files outside the workspace", async () => {
  const host = new MemoryHost({ "main.luau": "return true" });
  await assert.rejects(
    compileBundle(path.resolve("outside.luau"), host),
    (caught: unknown) =>
      caught instanceof BundleError && caught.code === "OUTSIDE_WORKSPACE"
  );
});

test("expands user-supplied macros with Lute before darklua bundles", async (context) => {
  const lutePath = resolveLutePath(path.resolve("."), undefined);
  try {
    await access(lutePath);
  } catch {
    context.skip("no bundled Lute executable for this platform");
    return;
  }

  const host = new MemoryHost({
    "src/main.luau": [
      'local a = _mread("./text.txt")',
      'local b = _mupper(_mread("./text.txt")):lower()',
      "local c = _mvalue()",
      "_mcode()",
      "return a, b, c"
    ].join("\n"),
    "src/text.txt": "Hello,\n\n\n\nWorld!",
    "ez-luau.macros.luau": [
      "return {",
      "  _mread = function(ctx, file) return ctx.read(file) end,",
      "  _mupper = function(_, value) return string.upper(value) end,",
      "  _mvalue = function() return { 1, false, name = 'x', [\"two words\"] = -2 } end,",
      "  _mcode = function(ctx) return ctx.code(\"local generated = true\") end,",
      "}"
    ].join("\n")
  });

  const result = await compileBundle(host.file("src/main.luau"), host, {
    allowMacros: true,
    darkluaPath: "custom-darklua",
    macroRunnerPath: path.resolve("resources", "macro-runner.luau"),
    resolveLutePath: () => lutePath,
    execute: async (_executable, args) => {
      const expanded = await readFile(args[1] ?? "", "utf8");
      assert.match(expanded, /local a = "Hello,\\n\\n\\n\\nWorld!"/);
      assert.match(expanded, /local b = \("HELLO,\\n\\n\\n\\nWORLD!"\):lower\(\)/);
      assert.match(expanded, /local c = \{ \[1\] = 1, \[2\] = false, name = "x", \["two words"\] = \(-2\) \}/);
      assert.match(expanded, /local generated = true/);
      await writeFile(args[2] ?? "", expanded, "utf8");
      return { stdout: "", stderr: "" };
    }
  });

  assert.match(result.code, /local a = "Hello,\\n\\n\\n\\nWorld!"/);
});

test("refuses macro execution in untrusted workspaces", async () => {
  const host = new MemoryHost({
    "main.luau": "return _m()",
    "ez-luau.macros.luau": "return { _m = function() return 1 end }"
  });

  await assert.rejects(
    compileBundle(host.file("main.luau"), host, {
      allowMacros: false,
      execute: async () => Promise.reject(new Error("darklua should not run"))
    }),
    (caught: unknown) => caught instanceof BundleError && caught.code === "MACROS_UNTRUSTED"
  );
});


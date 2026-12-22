import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hideContentMappers } from "./mapper-config.ts";

describe("hideContentMappers", () => {
  let dir: string;
  const mappers = `"contentMappers" : [{ "package": "@webda/content-mapper" }]`;

  beforeAll(() => {
    // Package resolution returns real paths
    dir = realpathSync(mkdtempSync(join(tmpdir(), "webda-mapper-config-")));
    mkdirSync(join(dir, "node_modules", "shared", "configs"), { recursive: true });
    mkdirSync(join(dir, "base"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "shared", "package.json"), `{ "name": "shared" }`);
    writeFileSync(join(dir, "node_modules", "shared", "tsconfig.json"), `{ ${mappers} }`);
    writeFileSync(join(dir, "node_modules", "shared", "configs", "strict.json"), `{ "compilerOptions": {} }`);
    writeFileSync(join(dir, "base", "tsconfig.json"), `{ "extends": "../loop.json", ${mappers} }`);
    writeFileSync(join(dir, "plain.json"), `{ "compilerOptions": { "strict": true } }`);
    writeFileSync(join(dir, "direct.json"), `{\n  // registered for the editor\n  ${mappers}\n}`);
    writeFileSync(
      join(dir, "loop.json"),
      `{ "extends": ["./base", "shared", "shared/configs/strict", "./missing", "not-installed"] }`
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("leaves a project without content mappers untouched", () => {
    expect(hideContentMappers(join(dir, "plain.json"))).toEqual([]);
    expect(hideContentMappers(join(dir, "absent.json"))).toEqual([]);
  });

  it("renames the key and keeps the rest of the config", () => {
    const [[file, content], ...others] = hideContentMappers(join(dir, "direct.json"));
    expect(others).toEqual([]);
    expect(file).toBe(join(dir, "direct.json").replace(/\\/g, "/"));
    expect(content).not.toContain(`"contentMappers"`);
    expect(content).toContain(`"webdaIgnoredContentMappers" : [{ "package": "@webda/content-mapper" }]`);
    expect(content).toContain("// registered for the editor");
  });

  it("follows relative, directory and package `extends`, even when they loop", () => {
    const files = hideContentMappers(join(dir, "loop.json")).map(([file]) => file.slice(dir.length + 1));
    expect(files.sort()).toEqual(["base/tsconfig.json", "node_modules/shared/tsconfig.json"]);
  });
});

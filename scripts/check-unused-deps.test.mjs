import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  checkPackageUnusedDeps,
  checkWorkspaceUnusedDeps,
  extractReferencedPackages
} from "./check-unused-deps.mjs";

describe("check-unused-deps", () => {
  it("extracts scoped, unscoped, dynamic, and require.resolve package names", () => {
    const refs = extractReferencedPackages(`
      import { foo } from "@webda/core/lib/foo.js";
      import type { Bar } from "json-schema";
      import "side-effect-pkg";
      const x = await import("dynamic-pkg/subpath");
      const y = require("cjs-pkg");
      const z = require.resolve("@scope/resolved/package.json");
      import local from "./local.js";
      import fs from "node:fs";
    `);
    assert.deepStrictEqual(
      [...refs].sort(),
      ["@scope/resolved", "@webda/core", "cjs-pkg", "dynamic-pkg", "json-schema", "side-effect-pkg"]
    );
  });

  it("reports unused runtime dependencies and honors webda.ignoreUnusedDeps", () => {
    const dir = mkdtempSync(join(tmpdir(), "webda-unused-deps-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "@webda/sample",
          dependencies: {
            "used-pkg": "^1.0.0",
            "unused-pkg": "^1.0.0",
            "ignored-pkg": "^1.0.0",
            "@types/mocha": "^10.0.0"
          },
          webda: { ignoreUnusedDeps: ["ignored-pkg"] }
        })
      );
      writeFileSync(join(dir, "src", "index.ts"), `import { a } from "used-pkg";\nexport const x = a;\n`);
      const violations = checkPackageUnusedDeps(dir);
      assert.strictEqual(violations.length, 2);
      assert.ok(violations.some(v => v.includes("unused-pkg")));
      assert.ok(violations.some(v => v.includes("@types/mocha")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes on every workspace package in the repository", () => {
    const violations = checkWorkspaceUnusedDeps();
    assert.deepStrictEqual(violations, []);
  });
});

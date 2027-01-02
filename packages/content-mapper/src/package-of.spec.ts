import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { packageOf } from "./package-of.ts";

describe("packageOf", () => {
  it("resolves owning package name, caches it, and handles invalid or missing manifests", () => {
    const root = mkdtempSync(join(tmpdir(), "webda-pkg-of-"));
    try {
      const validDir = join(root, "valid", "src");
      mkdirSync(validDir, { recursive: true });
      writeFileSync(join(root, "valid", "package.json"), JSON.stringify({ name: "@test/valid" }));
      expect(packageOf(join(validDir, "a.ts"))).toBe("@test/valid");
      // Second call hits directory cache
      expect(packageOf(join(validDir, "b.ts"))).toBe("@test/valid");

      const brokenDir = join(root, "broken");
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(join(brokenDir, "package.json"), "{");
      expect(packageOf(join(brokenDir, "index.ts"))).toBeUndefined();

      expect(packageOf("/a.ts")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

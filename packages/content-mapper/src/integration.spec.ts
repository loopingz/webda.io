/**
 * End-to-end check that `tsgo` can actually load and drive this package.
 *
 * The unit tests exercise the generators directly; this one exercises the parts
 * they cannot reach — the `typescript.contentMapper` manifest in package.json,
 * the JSON-RPC transport in `server.ts`, and the span map as TypeScript itself
 * consumes it. A broken manifest or protocol regression shows up here and
 * nowhere else.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { findTscBinary, patchTsc } from "./patch-tsc.ts";
import { emitProject } from "./schema/worker.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const fixture = join(pkgRoot, "test", "fixture");

/** Path to the bundled native compiler. */
function tsgo(): string {
  return findTscBinary(import.meta.url);
}

/**
 * Make `@webda/content-mapper` resolvable from the fixture, the way it would be
 * in a real application that depends on it, and ensure the native `tsc` binary
 * allows compound `.model.ts` / `.service.ts` content mapper extensions.
 */
beforeAll(() => {
  patchTsc({ binaryPath: tsgo() });
  const scope = join(fixture, "node_modules", "@webda");
  const link = join(scope, "content-mapper");
  if (!existsSync(link)) {
    mkdirSync(scope, { recursive: true });
    symlinkSync(pkgRoot, link, "dir");
  }
});

/**
 * Run the compiler over the fixture.
 * @param config - tsconfig file name
 * @param externalCode - whether to allow content mappers to run
 * @returns combined compiler output
 */
function check(config: string, externalCode: boolean): string {
  // Plain diagnostics, one per line: pretty output adds code frames and is
  // switched on by FORCE_COLOR (set in CI)
  const args = ["-p", join(fixture, config), "--pretty", "false"];
  if (externalCode) args.push("--runExternalCode");
  const run = spawnSync(tsgo(), args, { cwd: fixture, encoding: "utf8" });
  return `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
}

describe("content mapper under tsgo", () => {
  it("is spawned by tsgo and produces type-correct output", () => {
    const output = check("tsconfig.mapper.json", true);
    // The widened setter accepts the string assignment in consumer.ts, and
    // every generated accessor and behaviour member type-checks. The only
    // thing reported is the deliberately wrong queries in query.service.ts,
    // quoted.service.ts, wrapped.service.ts, statement.service.ts and sealed.model.ts (sealed fields in queries).
    const lines = output.split("\n").filter(Boolean);
    for (const line of lines) expect(line).toMatch(/(query|quoted|statement|wrapped)\.service\.ts|sealed\.model\.ts/);
  }, 60_000);

  it("reports generator diagnostics against the authored file", () => {
    // WebdaQL validation has no fix to apply, so it travels through the
    // protocol's `diagnostics` channel rather than as a rewrite. This is the
    // only end-to-end proof that channel works.
    const output = check("tsconfig.mapper.json", true);
    expect(output).toContain("query.service.ts");
    expect(output).toMatch(/titel/);
    expect(output).toMatch(/Did you mean 'title'\?/);
  }, 60_000);

  it("without the mapper, the same sources fail — proving the transform is what fixes them", () => {
    // `.model.ts` degrades to plain TypeScript, so the file still compiles as
    // authored, and the wide assignment in consumer.ts is correctly rejected.
    const output = check("tsconfig.json", false);
    expect(output).toContain("TS2322");
    expect(output).toContain("consumer.ts");
  }, 60_000);

  it("refuses to run content mappers without --runExternalCode", () => {
    const output = check("tsconfig.mapper.json", false);
    // Match the message: the diagnostic code moves between dev builds
    // (TS100024 in 20260918, TS18068 in 20260929)
    expect(output).toContain("Content mappers require the '--runExternalCode' command line flag");
  }, 60_000);

  it("reports a syntax error once, where the build does", () => {
    const root = mkdtempSync(join(fixture, "syntax-"));
    try {
      const config = JSON.parse(readFileSync(join(fixture, "tsconfig.mapper.json"), "utf8"));
      writeFileSync(join(root, "tsconfig.json"), JSON.stringify(config));
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "runtime.ts"), readFileSync(join(fixture, "src", "runtime.ts")));
      writeFileSync(
        join(root, "src", "task.model.ts"),
        `import { Model } from "./runtime.js";\nexport class Task extends Model {\n  at: Date;\n  first = ;\n}\nconst a: number = "";\n`
      );
      const expected = "src/task.model.ts(4,11): error TS1109: Expression expected.";
      const run = spawnSync(tsgo(), ["-p", "tsconfig.json", "--runExternalCode", "--pretty", "false"], {
        cwd: root,
        encoding: "utf8"
      });
      expect(run.stdout.trim()).toBe(expected);
      const result = emitProject(join(root, "tsconfig.json"), join(root, "src"));
      expect(result).toMatchObject({ diagnostics: `${expected}\n`, diagnosticCount: 1, written: 0, warnings: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

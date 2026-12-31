import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTscBinary } from "./patch-tsc.ts";
import { runTwoPass } from "./twopass.ts";

/** Stand-ins with one type of each kind an accessor is generated for */
const RUNTIME = `
export const WEBDA_STORAGE: unique symbol = Symbol.for("webda.storage");
export class Model {
  [WEBDA_STORAGE]: Record<string, any> = {};
  toJSON(): any { return this; }
}
export class ServiceParameters { protected __storage: Record<string, any> = {}; }
export class Size {
  bytes: number;
  /** @WebdaAutoSetter */
  constructor(v: number | string) { this.bytes = Number(v); }
}
export class ModelLink<T> {
  key?: string;
  constructor(public model: new () => T) {}
  /** @WebdaAutoSetter */
  set(value: string): void { this.key = value; }
}
export class ModelLinksAny<K extends object = object> {
  items: (K | string)[] = [];
  /** @WebdaAutoSetter */
  set(value: (K | string)[]): void { this.items = value; }
  toJSON(): (K | string)[] { return this.items; }
}
export const maybe = (): Date | undefined => undefined;
`;

describe("the declared type of an attribute with an initial value", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "getter-types-")));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(dir, "src", "runtime.ts"), RUNTIME);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Build a source
   * @param lines - its lines, after the imports
   * @param strict - the option of the compiler
   * @returns the result of the build
   */
  const build = (lines: string[], strict = true) => {
    const compilerOptions = {
      target: "es2022",
      module: "nodenext",
      strict,
      strictPropertyInitialization: false,
      types: [],
      rootDir: "src",
      outDir: "lib"
    };
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["src"] }));
    writeFileSync(
      join(dir, "src", "index.ts"),
      [
        `import { maybe, Model, ModelLink, ModelLinksAny, ServiceParameters, Size } from "./runtime.js";`,
        ...lines
      ].join("\n")
    );
    return runTwoPass({
      configFile: join(dir, "tsconfig.json"),
      rootDir: join(dir, "src"),
      storageModule: "./runtime.js",
      emit: true
    });
  };

  /** What does not have the type of the attribute */
  const wrong = [
    `Date = 12n`,
    `Date = "2020-01-01"`,
    `Date = {}`,
    `Date = undefined`,
    `Date = null`,
    `Date = maybe()`,
    `Date = maybe() ?? 12`,
    `Date | null = "now"`,
    `Date | undefined = null`,
    `Size = "10"`,
    `Size = { bytes: 1, unit: "m" }`,
    `Size | undefined = 10`,
    `ModelLink<Target> = "key"`,
    `ModelLink<Target> = new ModelLink(Other)`,
    `ModelLinksAny = ["key"]`,
    `ModelLinksAny<{ rel: string }> = new ModelLinksAny<{ rel: number }>()`
  ];

  const bases = ["Model", "ServiceParameters"];
  const targets = [`class Target { a = 1; }`, `class Other { b = 1; }`];

  it.each(bases.flatMap(base => [true, false].map(strict => ({ base, strict }))))(
    "is checked as without the accessors: $base, strict $strict",
    ({ base, strict }) => {
      const lines = [
        ...targets,
        ...wrong.flatMap((attribute, i) => [
          `export class Required${i} extends ${base} { attribute: ${attribute}; }`,
          `export class Optional${i} extends ${base} { attribute?: ${attribute}; }`
        ])
      ];
      const result = build(lines, strict);
      expect(result.editCounts.accessors).toBeGreaterThanOrEqual(2 * wrong.length);
      const tsc = spawnSync(findTscBinary()!, ["-p", dir, "--noEmit", "--pretty", "false"], {
        cwd: dir,
        encoding: "utf8"
      });
      const expected = [...tsc.stdout.matchAll(/index\.ts\(\d+,\d+\): error (.*)/g)].map(match => match[1]);
      expect(expected.length).toBeGreaterThan(wrong.length);
      expect(result.diagnostics.map(({ code, text }) => `TS${code}: ${text}`).sort()).toEqual(expected.sort());
      expect(result.emitted.size).toBe(0);
    }
  );

  it("stores the initial value once, as a field does", async () => {
    const result = build([
      ...targets,
      `let calls = 0;`,
      `const count = () => { calls++; return new Date(calls); };`,
      `declare const process: { env: Record<string, string | undefined> };`,
      `const at = (value: any) => value && Number(value.bytes ?? value);`,
      `class Task extends Model {`,
      `  date: Date = count();`,
      `  nullable: Date | null = new Date(5);`,
      // An operator with a lower precedence than the one the value was read with
      `  either: Date = process.env.webda_not_set ? new Date(6) : new Date(7);`,
      `  or: Date = maybe() || new Date(8);`,
      `  size: Size = new Size(9);`,
      `  none?: Date = undefined;`,
      `  link: ModelLink<Target> = new ModelLink(Target);`,
      `  links: ModelLinksAny = new ModelLinksAny();`,
      `}`,
      `const task = new Task();`,
      `export const initial = [at(task.nullable), at(task.either), at(task.or), at(task.size), task.none];`,
      `export const once = [calls, at(task.date), at(task.date), calls];`,
      `export const links = [task.link instanceof ModelLink, task.links instanceof ModelLinksAny, task.links === task.links];`,
      `task.date = task.nullable = task.either = task.or = task.none = 1;`,
      `task.size = 2;`,
      `task.link = "key";`,
      `task.links = ["key"];`,
      `export const assigned = [task.date, task.nullable, task.either, task.or, task.none, task.size].map(at);`,
      `export const assignedLinks = [task.link.key, task.links.toJSON()];`,
      `task.nullable = null;`,
      `export const cleared = at(task.nullable);`
    ]);
    expect(result.diagnostics).toEqual([]);
    mkdirSync(join(dir, "lib"));
    for (const [file, text] of result.emitted) writeFileSync(file, text);
    const read = await import(pathToFileURL(join(dir, "lib", "index.js")).href);
    expect({ ...read }).toMatchObject({
      initial: [5, 7, 8, 9, undefined],
      // Evaluated when the instance is built, and not again
      once: [1, 1, 1, 1],
      links: [true, true, true],
      assigned: [1, 1, 1, 1, 1, 2],
      assignedLinks: ["key", ["key"]],
      cleared: null
    });
  });
});

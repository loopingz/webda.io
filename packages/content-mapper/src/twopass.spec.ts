import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runTwoPass } from "./twopass.ts";
import { WarmSession } from "./session.ts";
import { defaultGenerators } from "./defaults.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "..", "test", "fixture");
const configFile = join(fixture, "tsconfig.json");
const rootDir = join(fixture, "src");

describe("runTwoPass", () => {
  it("type-checks the generated code with no diagnostics", () => {
    const result = runTwoPass({ configFile, rootDir, storageModule: "./runtime.js", qlModule: "./runtime.js" });

    // The point of the exercise: the rewritten sources must be valid TypeScript.
    expect(result.diagnostics).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.injected.size).toBeGreaterThan(0);
  });

  it("reports edits per generator", () => {
    const result = runTwoPass({ configFile, rootDir, storageModule: "./runtime.js", qlModule: "./runtime.js" });
    expect(result.editCounts.accessors).toBeGreaterThan(0);
  });

  it("does not generate loadParameters", () => {
    // Nothing calls it: parameters come from `createConfiguration`. See `defaults.ts`.
    const result = runTwoPass({ configFile, rootDir, storageModule: "./runtime.js", qlModule: "./runtime.js" });
    expect(result.editCounts.loadParameters).toBeUndefined();
    expect(defaultGenerators().map(g => g.name)).not.toContain("loadParameters");
  });

  it("agrees with WarmSession, so the build and the editor cannot drift", () => {
    const result = runTwoPass({ configFile, rootDir, storageModule: "./runtime.js", qlModule: "./runtime.js" });
    const session = new WarmSession({
      configFile,
      cwd: fixture,
      storageModule: "./runtime.js",
      qlModule: "./runtime.js"
    });
    try {
      for (const [fileName, buildText] of result.injected) {
        const original = readFileSync(fileName, "utf8");
        expect(session.transform(fileName, original).text, fileName).toBe(buildText);
      }
    } finally {
      session.dispose();
    }
  });
});

describe("runTwoPass generator diagnostics", () => {
  it("carries what the generators reported against the authored sources", () => {
    const result = runTwoPass({ configFile, rootDir, storageModule: "./runtime.js", qlModule: "./runtime.js" });
    const sealed = result.generated.filter(d => d.code === 9004);
    expect(sealed.length).toBeGreaterThan(0);
    expect(sealed.every(d => d.fileName.endsWith("sealed.model.ts") && d.severity === "warning")).toBe(true);
    expect(result.generated.some(d => d.code === 9001 && d.severity === undefined)).toBe(true);
  });

  it("preserves | undefined on optional Date accessors (#1152)", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "webda-opt-date-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true },
          include: ["src/**/*"]
        })
      );
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src", "runtime.ts"),
        `export const WEBDA_STORAGE = Symbol("WEBDA_STORAGE"); export class Model { [WEBDA_STORAGE]: any = {}; toJSON(): any { return this; } }`
      );
      writeFileSync(
        join(dir, "src", "task.model.ts"),
        `import { Model } from "./runtime.js";\nexport class Task extends Model {\n  due?: Date;\n}\n`
      );
      const res = runTwoPass({
        configFile: join(dir, "tsconfig.json"),
        rootDir: join(dir, "src"),
        storageModule: "./runtime.js",
        qlModule: "./runtime.js"
      });
      const text = res.injected.get(join(dir, "src", "task.model.ts").replace(/\\/g, "/"));
      expect(text).toContain("get due(): Date | undefined");
      expect(text).toContain("set due(value: string | number | Date | undefined)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves | undefined and | null on Date accessors with explicit unions (#1227)", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "webda-date-union-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true },
          include: ["src/**/*"]
        })
      );
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src", "runtime.ts"),
        `export const WEBDA_STORAGE = Symbol("WEBDA_STORAGE"); export class Model { [WEBDA_STORAGE]: any = {}; toJSON(): any { return this; } }`
      );
      writeFileSync(
        join(dir, "src", "inbox.model.ts"),
        [
          `import { Model } from "./runtime.js";`,
          `export class InboxItem extends Model {`,
          `  readAt?: Date;`,
          `  clearedAt: Date | undefined;`,
          `  nullableAt: Date | null = null;`,
          `  optNullableAt?: Date | null;`,
          `  markUnread(scheduledAt?: Date): void {`,
          `    this.readAt = undefined;`,
          `    this.readAt = scheduledAt;`,
          `    this.clearedAt = undefined;`,
          `    this.nullableAt = null;`,
          `    this.optNullableAt = null;`,
          `    this.optNullableAt = undefined;`,
          `  }`,
          `}`
        ].join("\n")
      );
      const res = runTwoPass({
        configFile: join(dir, "tsconfig.json"),
        rootDir: join(dir, "src"),
        storageModule: "./runtime.js",
        qlModule: "./runtime.js"
      });
      expect(res.diagnostics).toEqual([]);
      const text = res.injected.get(join(dir, "src", "inbox.model.ts").replace(/\\/g, "/"));
      expect(text).toContain("get readAt(): Date | undefined");
      expect(text).toContain("set readAt(value: string | number | Date | undefined)");
      expect(text).toContain("get clearedAt(): Date | undefined");
      expect(text).toContain("set clearedAt(value: string | number | Date | undefined)");
      expect(text).toContain("get nullableAt(): Date | null");
      expect(text).toContain("set nullableAt(value: string | number | Date | null)");
      expect(text).toContain("get optNullableAt(): Date | null | undefined");
      expect(text).toContain("set optNullableAt(value: string | number | Date | null | undefined)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("types the setter's relation instance without undefined for optional relations", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "webda-optional-relation-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true },
          include: ["src/**/*"]
        })
      );
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src", "runtime.ts"),
        [
          `export const WEBDA_STORAGE = Symbol("WEBDA_STORAGE");`,
          `export class Model { [WEBDA_STORAGE]: any = {}; toJSON(): any { return this; } }`,
          `export class Link<T> {`,
          `  constructor(public model: new () => T) {}`,
          `  /** @WebdaAutoSetter */`,
          `  set(id: string): void { void id; }`,
          `}`
        ].join("\n")
      );
      writeFileSync(
        join(dir, "src", "cable.model.ts"),
        [
          `import { Link, Model } from "./runtime.js";`,
          `export class Port extends Model {}`,
          `export class Cable extends Model {`,
          `  a!: Link<Port>;`,
          `  b?: Link<Port>;`,
          `}`
        ].join("\n")
      );
      const res = runTwoPass({
        configFile: join(dir, "tsconfig.json"),
        rootDir: join(dir, "src"),
        storageModule: "./runtime.js",
        qlModule: "./runtime.js"
      });
      expect(res.diagnostics).toEqual([]);
      const text = res.injected.get(join(dir, "src", "cable.model.ts").replace(/\\/g, "/"));
      expect(text).toContain("get b(): Link<Port> | undefined");
      expect(text).toContain("const inst: NonNullable<Link<Port> | undefined> = ");
      expect(text).toContain("const inst: NonNullable<Link<Port>> = ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coerces @WebdaAutoSetter value-type constructors on ServiceParameters without WEBDA_STORAGE", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "webda-params-autosetter-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true
          },
          include: ["src/**/*"]
        })
      );
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src", "runtime.ts"),
        [
          `export class ServiceParameters { protected __storage: Record<string, any> = {}; }`,
          `/** @type number | string */`,
          `export class Size {`,
          `  bytes: number;`,
          `  /** @WebdaAutoSetter */`,
          `  constructor(v: number | string) { this.bytes = typeof v === "number" ? v : parseInt(v, 10); }`,
          `}`,
          `export class SelfSize {`,
          `  bytes: number;`,
          `  /** @WebdaAutoSetter */`,
          `  constructor(v: number | string | SelfSize | undefined) { this.bytes = typeof v === "number" ? v : v instanceof SelfSize ? v.bytes : parseInt(v ?? "0", 10); }`,
          `}`,
          `export class EmptyAuto {`,
          `  /** @WebdaAutoSetter */`,
          `  constructor() {}`,
          `}`
        ].join("\n")
      );
      writeFileSync(
        join(dir, "src", "upload.service.ts"),
        [
          `import { EmptyAuto, SelfSize, ServiceParameters, Size } from "./runtime.js";`,
          `export class UploadParameters extends ServiceParameters {`,
          `  /** @default "10M" */`,
          `  limit?: Size;`,
          `  requiredLimit!: Size;`,
          `  explicitUndef: Size | undefined;`,
          `  nullableLimit?: Size | null;`,
          `  selfLimit?: SelfSize;`,
          `  empty?: EmptyAuto;`,
          `}`
        ].join("\n")
      );
      const res = runTwoPass({
        configFile: join(dir, "tsconfig.json"),
        rootDir: join(dir, "src"),
        storageModule: "./runtime.js",
        qlModule: "./runtime.js"
      });
      expect(res.diagnostics).toEqual([]);
      const text = res.injected.get(join(dir, "src", "upload.service.ts").replace(/\\/g, "/"));
      expect(text).toContain("get limit(): Size | undefined");
      expect(text).toContain("set limit(value: string | number | Size | undefined)");
      expect(text).toContain("get requiredLimit(): Size");
      expect(text).toContain("set requiredLimit(value: string | number | Size)");
      expect(text).toContain("get explicitUndef(): Size | undefined");
      expect(text).toContain("set explicitUndef(value: string | number | Size | undefined)");
      expect(text).toContain("get nullableLimit(): Size | null | undefined");
      expect(text).toContain("set nullableLimit(value: string | number | Size | null | undefined)");
      expect(text).toContain("get selfLimit(): SelfSize | undefined");
      expect(text).toContain("set selfLimit(value: string | number | SelfSize | undefined)");
      expect(text).not.toContain("get empty()");
      expect(text).toContain('this.__storage["limit"]');
      expect(text).not.toContain("WEBDA_STORAGE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coerces a model attribute typed with a value type of @webda/models", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "webda-email-"));
    try {
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            skipLibCheck: true,
            noEmit: true
          },
          include: ["src/**/*"]
        })
      );
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
      // The built package: the @WebdaAutoSetter tag has to survive in its .d.ts
      mkdirSync(join(dir, "node_modules", "@webda"), { recursive: true });
      symlinkSync(join(here, "..", "..", "models"), join(dir, "node_modules", "@webda", "models"), "dir");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src", "contact.model.ts"),
        [
          `import { Email, UuidModel } from "@webda/models";`,
          `export class Contact extends UuidModel {`,
          `  email?: Email;`,
          `}`
        ].join("\n")
      );
      const res = runTwoPass({ configFile: join(dir, "tsconfig.json"), rootDir: join(dir, "src") });
      expect(res.diagnostics).toEqual([]);
      const text = res.injected.get(join(dir, "src", "contact.model.ts").replace(/\\/g, "/"));
      expect(text).toContain("value instanceof Email ? value : new Email(value as any)");
      expect(text).toContain("set email(value: string | Email | undefined)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

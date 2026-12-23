import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSession, type Session } from "../context.ts";
import { generateWebdaModule, type ModuleResult } from "../module.ts";
import { literalDefaultOf } from "./service.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "..", "test", "defaults-fixture");

describe("literalDefaultOf", () => {
  it("reads a JSON literal of the property type", () => {
    expect(literalDefaultOf("true", { type: "boolean" })).toEqual({ value: true });
    expect(literalDefaultOf("false", { type: "boolean" })).toEqual({ value: false });
    expect(literalDefaultOf(" 3 ", { type: "number" })).toEqual({ value: 3 });
    expect(literalDefaultOf("3", { type: "integer" })).toEqual({ value: 3 });
    expect(literalDefaultOf('"text"', { type: "string" })).toEqual({ value: "text" });
    expect(literalDefaultOf("[]", { type: "array" })).toEqual({ value: [] });
    expect(literalDefaultOf("{}", { type: "object" })).toEqual({ value: {} });
    expect(literalDefaultOf("null", { type: ["string", "null"] })).toEqual({ value: null });
  });

  it("refuses what is not a value of the property", () => {
    // Unquoted text is a description
    expect(literalDefaultOf("us-east-1", { type: "string" })).toBeUndefined();
    expect(literalDefaultOf("the unit name", { type: "string" })).toBeUndefined();
    expect(literalDefaultOf("", { type: "string" })).toBeUndefined();
    // Another type
    expect(literalDefaultOf('"10 MB"', { type: "number" })).toBeUndefined();
    expect(literalDefaultOf("3", { type: "string" })).toBeUndefined();
    expect(literalDefaultOf("2.5", { type: "integer" })).toBeUndefined();
    expect(literalDefaultOf("null", { type: "object" })).toBeUndefined();
    expect(literalDefaultOf("[]", { type: "object" })).toBeUndefined();
    // A template
    expect(literalDefaultOf('"dist/${package.version}.zip"', { type: "string" })).toBeUndefined();
    // JSON followed by an explanation
    expect(literalDefaultOf("{}\n\nUse templates", { type: "object" })).toBeUndefined();
  });

  it("checks the enum, and accepts one of its values unquoted", () => {
    const level = { type: "string" as const, enum: ["allow", "warn", "deny"] };
    expect(literalDefaultOf("warn", level)).toEqual({ value: "warn" });
    expect(literalDefaultOf('"warn"', level)).toEqual({ value: "warn" });
    expect(literalDefaultOf('"never"', level)).toBeUndefined();
    expect(literalDefaultOf("never", level)).toBeUndefined();
    expect(literalDefaultOf("2", { enum: [1, 2] })).toEqual({ value: 2 });
  });

  it("does not check a property without a type", () => {
    expect(literalDefaultOf('{"sampling": 0.01}', { $ref: "#/definitions/Exporter" })).toEqual({
      value: { sampling: 0.01 }
    });
    expect(literalDefaultOf("some text", { $ref: "#/definitions/Exporter" })).toBeUndefined();
  });
});

describe("service Defaults in the module", () => {
  let session: Session;
  let result: ModuleResult;
  beforeAll(() => {
    session = openSession(join(dir, "tsconfig.json"), dir);
    result = generateWebdaModule(session.ctx, {
      appPath: dir,
      rootDir: join(dir, "src"),
      outDir: join(dir, "lib"),
      namespace: "Defaults"
    });
  });
  afterAll(() => session.dispose());

  it("lists the literal @default of the parameters class, inherited ones included", () => {
    expect(result.errors).toEqual([]);
    expect(result.module.moddas["Defaults/Demo"].Defaults).toEqual({
      delayer: { interval: 50, type: "exponential" },
      disabled: false,
      enabled: true,
      expose: ["*"],
      exporter: { sampling: 0.01 },
      keepAlive: 30000,
      level: "warn",
      ratio: 2.5,
      region: "us-east-1",
      retries: 3
    });
    expect(Object.keys(result.module.moddas["Defaults/Demo"].Defaults!)).toEqual(
      Object.keys(result.module.moddas["Defaults/Demo"].Defaults!).sort()
    );
  });

  it("keeps the descriptions in the schema only", () => {
    const properties: any = result.module.moddas["Defaults/Demo"].Schema.properties;
    expect(properties.name.default).toBe("the unit name");
    expect(properties.ttl.default).toBe("twice keepAlive");
    expect(properties.untagged.default).toBe(false);
  });

  it("writes no Defaults without a literal default", () => {
    expect(result.module.moddas["Defaults/Plain"]).toBeDefined();
    expect(result.module.moddas["Defaults/Plain"].Defaults).toBeUndefined();
  });

  it("warns about a service defining loadParameters()", () => {
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/demo\.service\.ts: Legacy defines loadParameters\(\), which is never called/);
  });
});

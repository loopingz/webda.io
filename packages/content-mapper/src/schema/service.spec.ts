import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSession, type Session } from "../context.ts";
import { generateWebdaModule, type ModuleResult } from "../module.ts";
import { DEFAULT_TEMPLATE_KEYWORD } from "./annotations.ts";
import { literalDefaultOf, templatedDefaultOf } from "./service.ts";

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

describe("templatedDefaultOf", () => {
  it("accepts arithmetic expressions for numeric properties", () => {
    expect(templatedDefaultOf("2*${keepAlive}", { type: "number" })).toEqual({ template: "2*${keepAlive}" });
    expect(templatedDefaultOf("(${keepAlive} + 1000) / 2", { type: "integer" })).toEqual({
      template: "(${keepAlive} + 1000) / 2"
    });
    expect(templatedDefaultOf("-${offset} + 10", { type: "number" })).toEqual({ template: "-${offset} + 10" });
    expect(templatedDefaultOf('"2 * ${nested.value}"', { type: "number" })).toEqual({
      template: "2 * ${nested.value}"
    });
  });

  it("rejects invalid numeric expressions and non-template text", () => {
    expect(templatedDefaultOf("", { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf('"bad" "${x}"', { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf("twice keepAlive", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("twice ${keepAlive}", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("2 * 3", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("(${keepAlive}", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("(${keepAlive} +)", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("${keepAlive} +", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("${keepAlive} *", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("${__proto__.polluted} + 1", { type: "number" })).toBeUndefined();
    expect(templatedDefaultOf("${constructor.name}", { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf("${a.prototype}", { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf("${unterminated", { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf("${bad()}", { type: "string" })).toBeUndefined();
  });

  it("accepts string interpolation and bare placeholders for other types", () => {
    expect(templatedDefaultOf('"./${url}"', { type: "string" })).toEqual({ template: "./${url}" });
    expect(templatedDefaultOf(".${url}", { type: "string" })).toEqual({ template: ".${url}" });
    expect(templatedDefaultOf('"dist/${package.version}.zip"', { type: "string" })).toEqual({
      template: "dist/${package.version}.zip"
    });
    expect(templatedDefaultOf("${otherFlag}", { type: "boolean" })).toEqual({ template: "${otherFlag}" });
    expect(templatedDefaultOf("not ${otherFlag}", { type: "boolean" })).toBeUndefined();
    expect(templatedDefaultOf("${otherList}", { type: "array" })).toEqual({ template: "${otherList}" });
    expect(templatedDefaultOf("line1\n${a}", { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf('"line1\\n${a}"', { type: "string" })).toBeUndefined();
    expect(templatedDefaultOf("${anyRef}", {})).toEqual({ template: "${anyRef}" });
    expect(templatedDefaultOf("2*${limit}", { type: ["number", "string"] })).toEqual({ template: "2*${limit}" });
  });
});

describe("service schema defaults in the module", () => {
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

  it("records literal defaults in Schema.properties.*.default and templates in x-webda-default", () => {
    expect(result.errors).toEqual([]);
    const entry = result.module.moddas["Defaults/Demo"];
    expect((entry as any).Defaults).toBeUndefined();
    const properties: any = entry.Schema.properties;
    expect(properties.keepAlive.default).toBe(30000);
    expect(properties.enabled.default).toBe(true);
    expect(properties.disabled.default).toBe(false);
    expect(properties.retries.default).toBe(3);
    expect(properties.region.default).toBe("us-east-1");
    expect(properties.level.default).toBe("warn");
    expect(properties.expose.default).toEqual(["*"]);
    expect(properties.delayer.default).toEqual({ interval: 50, type: "exponential" });
    expect(properties.exporter.default).toEqual({ sampling: 0.01 });
    expect(properties.ratio.default).toBe(2.5);
    // Setter declared before getter uses the setter parameter type so `"10M"` is accepted as default
    expect(properties.sizeLimit.type).toEqual(["string", "number"]);
    expect(properties.sizeLimit.default).toBe("10M");
    // Numeric class initializers run in JS and are optional, not duplicated as schema default
    expect(properties.port.default).toBeUndefined();
    expect(entry.Schema.required ?? []).not.toContain("port");

    // Templated defaults live in x-webda-default, not default, and are not required
    expect(properties.ttl.default).toBeUndefined();
    expect(properties.ttl[DEFAULT_TEMPLATE_KEYWORD]).toBe("2*${keepAlive}");
    expect(entry.Schema.required ?? []).not.toContain("ttl");
    expect(properties.folder.default).toBeUndefined();
    expect(properties.folder[DEFAULT_TEMPLATE_KEYWORD]).toBe("./${region}");
    expect(properties.zipPath.default).toBeUndefined();
    expect(properties.zipPath[DEFAULT_TEMPLATE_KEYWORD]).toBe("dist/${package.version}.zip");
  });

  it("omits prose descriptions and untagged booleans from Schema defaults", () => {
    const properties: any = result.module.moddas["Defaults/Demo"].Schema.properties;
    expect(properties.name.default).toBeUndefined();
    expect(properties.name[DEFAULT_TEMPLATE_KEYWORD]).toBeUndefined();
    expect(properties.proseComputed.default).toBeUndefined();
    expect(properties.proseComputed[DEFAULT_TEMPLATE_KEYWORD]).toBeUndefined();
    expect(properties.maxSize.default).toBeUndefined();
    expect(properties.credentials.default).toBeUndefined();
    expect(properties.mode.default).toBeUndefined();
    // Untagged boolean does not get a synthesized default: false
    expect(properties.untagged.default).toBeUndefined();
  });

  it("keeps plain services without defaults clean", () => {
    expect(result.module.moddas["Defaults/Plain"]).toBeDefined();
    expect((result.module.moddas["Defaults/Plain"] as any).Defaults).toBeUndefined();
  });

  it("warns about a service defining loadParameters()", () => {
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/demo\.service\.ts: Legacy defines loadParameters\(\), which is never called/);
  });
});

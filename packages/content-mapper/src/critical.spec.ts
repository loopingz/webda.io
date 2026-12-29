import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { openSession } from "./context.ts";
import { generateWebdaModule } from "./module.ts";
import { WarmSession } from "./session.ts";
import { runTwoPass } from "./twopass.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "..", "test", "critical-fixture");
const configFile = join(fixture, "tsconfig.json");
const file = join(fixture, "src", "vault.model.ts");
const storageModule = "../models/index.js";

/**
 * Transform the fixture through the resident session.
 * @param text - what the file holds
 * @returns the generated text and the diagnostics
 */
function transform(text: string = readFileSync(file, "utf8")) {
  const session = new WarmSession({ configFile, cwd: fixture, storageModule, qlModule: storageModule });
  try {
    return session.transform(file, text);
  } finally {
    session.dispose();
  }
}

describe("critical attributes", () => {
  it("declares the attribute without defining it and registers it on its class", () => {
    const { text } = transform();
    expect(text).toContain(`import { defineCritical as __webdaCritical } from "../models/index.js";`);
    // Not a field: the accessor of the prototype would be hidden by a property of the object
    expect(text).toMatch(/\n {2}declare __hash\?: string;\n {2}\/\*\* @serverOnly \*\/\n {2}__revision\?: number;/);
    expect(text).toMatch(
      /__webdaCritical\(this, \["__hash"\]\);\n {2}\}\n\}\n\n\/\*\*\n \* Declares the attribute again/
    );
    // A definite assignment is not allowed on a declaration, and `declare` comes before `readonly`
    expect(text).toContain("public declare __token: string;");
    expect(text).toContain("declare readonly __seal?: string;");
    expect(text).toContain(`__webdaCritical(this, ["__token", "__seal"]);`);
  });

  it("keeps an attribute critical in the subclasses", () => {
    const { text } = transform();
    const strong = text.slice(text.indexOf("class StrongCredential"), text.indexOf("class DatedCredential"));
    expect(strong).toContain("declare __hash?: string;");
    expect(strong).toContain(`__webdaCritical(this, ["__hash"]);`);
    // A behavior has its own generated toJSON(): it is completed too
    const dated = text.slice(text.indexOf("class DatedCredential"), text.indexOf("class Vault"));
    expect(dated).toContain("__webdaCritical(this, []);");
    expect(dated).not.toContain("declare");
  });

  it("handles an override, an attribute without type, a class on one line and an unknown parent", () => {
    const { text } = transform(
      `${readFileSync(file, "utf8")}
export class Overriding extends Credential {
  override __hash?: string;
}
/** @WebdaModel */
export class Untyped extends Model {
  /** @critical */
  __raw;
}
/** @WebdaModel */
export class OneLine extends Model { /** @critical */ __one?: string; }
export class Orphan extends Missing {
  toJSON() {
    return {};
  }
}
export class Implementing implements Options {
  secret: string;
  toJSON() {
    return {};
  }
}
`
    );
    const part = (name: string) => text.slice(text.indexOf(`class ${name} `));
    // \`override\` is not allowed on a declaration
    expect(part("Overriding")).toMatch(/^class Overriding extends Credential \{\n {2}declare __hash\?: string;/);
    expect(part("Untyped")).toContain("  declare __raw;");
    expect(part("OneLine")).toContain(`declare __one?: string;   static {\n    __webdaCritical(this, ["__one"]);`);
    // Nothing is known of its parent: left as it is
    expect(part("Orphan")).not.toContain("__webdaCritical");
  });

  it("is idempotent and type-checks", () => {
    const { text } = transform();
    expect(transform(text).text).toBe(text);
    const result = runTwoPass({ configFile, rootDir: join(fixture, "src"), storageModule, qlModule: storageModule });
    expect(result.diagnostics).toEqual([]);
    expect(result.editCounts.critical).toBeGreaterThan(0);
  });

  it("imports defineCritical from a module the file already imports", () => {
    // The storage module of the project is not a dependency of every package
    const session = new WarmSession({ configFile, cwd: fixture, storageModule: "@webda/unknown" });
    try {
      const { text } = session.transform(file, readFileSync(file, "utf8"));
      expect(text).toContain(`import { defineCritical as __webdaCritical } from "../models/index.js";`);
      const detached = readFileSync(file, "utf8")
        .replace(/^import .*\n/, "")
        .replace(/ extends Model/, "");
      expect(session.transform(file, detached).text).toContain(`from "@webda/unknown";`);
    } finally {
      session.dispose();
    }
  });

  it("refuses an initializer", () => {
    const { diagnostics } = transform(
      readFileSync(file, "utf8").replace("public __token!: string;", `public __token: string = "seed";`)
    );
    expect(diagnostics.map(diagnostic => diagnostic.messageText)).toEqual([
      "The critical attribute '__token' cannot have an initializer: assign it in the constructor"
    ]);
  });

  it("records the attributes and refuses the tag anywhere else", () => {
    const session = openSession(configFile, fixture);
    try {
      const { module, errors, warnings } = generateWebdaModule(session.ctx, {
        appPath: fixture,
        rootDir: join(fixture, "src"),
        outDir: join(fixture, "lib"),
        namespace: "Crit"
      });
      expect(errors.map(error => error.replace(/^.*vault\.model\.ts: /, "")).sort()).toEqual([
        "@critical is on Options.secret: it is only for an attribute of a model or of a behavior",
        "@critical is on Settings.apiKey: it is only for an attribute of a model or of a behavior"
      ]);
      // It implies @serverOnly: only the attribute declared again without a tag is reported, as for @serverOnly
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("StrongCredential.__hash");
      expect(module.critical).toEqual({
        __hash: ["Credential", "StrongCredential"],
        __seal: ["Vault"],
        __token: ["Vault"]
      });
      const schemas: any = module.models["Crit/Vault"].Schemas;
      expect(schemas.ServerOnly).toEqual({
        properties: {
          __seal: { serverOnly: true, critical: true },
          __token: { serverOnly: true, critical: true },
          credential: { $ref: "#/definitions/Credential" }
        },
        definitions: {
          Credential: { properties: { __hash: { serverOnly: true, critical: true }, __revision: { serverOnly: true } } }
        }
      });
      expect(schemas.Output.properties).not.toHaveProperty("__token");
      expect(schemas.Input.properties).not.toHaveProperty("__token");
      expect(schemas.Stored.properties.__token).toMatchObject({ critical: true, serverOnly: true });
    } finally {
      session.dispose();
    }
  });
});

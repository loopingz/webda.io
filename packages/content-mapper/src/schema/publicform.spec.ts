import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClassDeclaration } from "typescript/ast";
import * as is from "typescript/ast/is";
import { afterAll, describe, expect, it } from "vitest";
import { openSession, type Session } from "../context.ts";
import { generateModelSchemas, type ModelSchemas } from "./model.ts";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "public-form-fixture");
const session: Session = openSession(join(fixture, "tsconfig.json"), fixture);
afterAll(() => session.dispose());

/**
 * Generate the schemas of a model of the fixture.
 * @param name - class name
 * @returns the schemas
 */
function schemasOf(name: string): ModelSchemas {
  const sourceFile = session.ctx.program.getSourceFile(join(fixture, "src", "forms.model.ts"))!;
  const declaration = sourceFile.statements.find(
    (statement): statement is ClassDeclaration => is.isClassDeclaration(statement) && statement.name?.text === name
  )!;
  return generateModelSchemas(declaration, { project: session.ctx.project, checker: session.ctx.checker });
}

/**
 * The marker and the attributes of a schema.
 * @param schema - the schema
 * @returns both
 */
const summary = (schema: any) => [schema.$webda, Object.keys(schema.properties ?? {}).sort()];

describe("the public form of a model", () => {
  const ALL = ["createdAt", "name", "secret", "uuid"];

  it("is the shape of the class without a serialiser of its own", () => {
    const { Output, Stored } = schemasOf("Plain");
    expect(summary(Output)).toEqual(["toDTO$auto", ALL]);
    // The generated toJSON() of the parent package says nothing: the stored form is the shape of the class
    expect(summary(Stored)).toEqual(["toJSON$auto", ALL]);
  });

  it("is the declared return type of toDTO()", () => {
    const { Output, Stored } = schemasOf("Typed");
    expect(summary(Output)).toEqual(["toDTO$return", ["createdAt", "label", "name", "uuid"]]);
    // Described as the model, not as the utility type it declares
    expect(Output.description).toBe(Stored.description);
    expect(summary(Stored)).toEqual(["toJSON$auto", ALL]);
    expect(summary(schemasOf("Inherited").Output)).toEqual(["toDTO$return", ["createdAt", "label", "name", "uuid"]]);
  });

  it("is said to be open when toDTO() does not declare it", () => {
    for (const name of ["Untyped", "Inferred", "Itself", "Hidden"]) {
      // The contract of the transports is unchanged
      expect(summary(schemasOf(name).Output), name).toEqual(["toDTO$open", ALL]);
    }
  });

  it("is the declared return type of toJSON(), without the server-only attributes the default toDTO() removes", () => {
    const { Output, Stored } = schemasOf("Json");
    expect(summary(Output)).toEqual(["toJSON$return", ["name", "uuid"]]);
    expect(Output.required).toEqual(["name", "uuid"]);
    expect(summary(Stored)).toEqual(["toJSON$return", ["hash", "name", "uuid"]]);
    const below = schemasOf("GeneratedBelow");
    expect(summary(below.Output)).toEqual(["toJSON$return", ["name", "uuid"]]);
    expect(summary(below.Stored)).toEqual(["toJSON$return", ["hash", "name", "uuid"]]);
    expect(summary(schemasOf("UntypedJson").Output)).toEqual(["toJSON$open", ALL]);
  });

  it("keeps the server-only attributes of a behavior of another package", () => {
    const { Output, Stored, ServerOnly } = schemasOf("Holder");
    expect(Object.keys((Output.definitions as any).Credential.properties)).toEqual(["changedAt"]);
    expect(Object.keys((Stored.definitions as any).Credential.properties)).toEqual(["changedAt", "hash"]);
    expect((ServerOnly as any).definitions.Credential).toEqual({ properties: { hash: { serverOnly: true } } });
  });

  it("reads the server-only attributes from the classes, whatever their toJSON() declares", () => {
    const { ServerOnly } = schemasOf("Borrower") as any;
    expect(Object.keys(ServerOnly.properties)).toEqual(["former", "restated"]);
    expect(ServerOnly.definitions).toEqual({
      FormerCredential: { properties: { hash: { serverOnly: true } } },
      Restated: { properties: { hash: { serverOnly: true } } }
    });
  });

  it("says which attributes an open object never holds, and which object is not known", () => {
    const { Output, Stored } = schemasOf("Holder");
    expect(Output.propertyNames).toEqual({ not: { enum: ["hash", "internal", "own"] } });
    expect(Stored.propertyNames).toBeUndefined();
    const definitions = Output.definitions as any;
    expect(definitions.Sealed.$webda).toBe("toJSON$open");
    expect(Object.keys(definitions.Sealed.properties)).toEqual(["hint", "secret"]);
    expect(definitions.Stamped.$webda).toBeUndefined();
    expect((Stored.definitions as any).Sealed.$webda).toBeUndefined();
  });
});

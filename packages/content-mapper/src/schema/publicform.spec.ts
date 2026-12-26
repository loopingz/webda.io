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

  it("stores the shape of the class when only a generated toJSON() is found", () => {
    // The generated toJSON() of the parent package says nothing: the stored form is the shape of the class
    expect(summary(schemasOf("Plain").Stored)).toEqual(["toJSON$auto", ALL]);
  });

  it("keeps the server-only attributes of a behavior of another package", () => {
    const { Output, Stored, ServerOnly } = schemasOf("Holder");
    expect(Object.keys((Output.definitions as any).Credential.properties)).toEqual(["changedAt"]);
    expect(Object.keys((Stored.definitions as any).Credential.properties)).toEqual(["changedAt", "hash"]);
    expect((ServerOnly as any).definitions.Credential).toEqual({ properties: { hash: { serverOnly: true } } });
  });
});

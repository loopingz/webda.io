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

  it("is what the promise of an asynchronous toDTO() resolves to", () => {
    expect(summary(schemasOf("Awaited").Output)).toEqual(["toDTO$return", ["createdAt", "creator", "name", "uuid"]]);
    const { Output } = schemasOf("AwaitedHolder");
    const held: any =
      Object.values(Output.definitions ?? {}).find((d: any) => d.properties?.creator) ?? Output.properties!.held;
    expect(Object.keys(held.properties).sort()).toEqual(["createdAt", "creator", "name", "uuid"]);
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

  it("leaves out what a parent class keeps for the server inside an attribute declared again", () => {
    /**
     * The attributes of a schema at a path.
     * @param schema - the schema
     * @param path - the attributes to follow, `[]` for the items of an array
     * @returns the names
     */
    const at = (schema: any, ...path: string[]): string[] => {
      const read = (node: any) =>
        node.$ref ? schema.definitions[decodeURIComponent(node.$ref.slice("#/definitions/".length))] : node;
      const node = path.reduce((from, name) => read(name === "[]" ? from.items : from.properties[name]), schema);
      return Object.keys(node.properties);
    };
    for (const name of ["Reboxed", "ReboxedBelow"]) {
      const { Input, Output, Stored } = schemasOf(name);
      for (const schema of [Input, Output]) {
        expect(at(schema, "box"), name).toEqual(["inner", "label"]);
        expect(at(schema, "box", "inner"), name).toEqual(["label"]);
        expect(at(schema, "parts", "[]"), name).toEqual(["label"]);
        expect(at(schema, "same"), name).toEqual(["label"]);
      }
      expect(at(Stored, "box", "inner"), name).toEqual(["code", "label"]);
    }
    expect(at(schemasOf("ReboxedJson").Output, "box", "inner")).toEqual(["label"]);
  });

  it("leaves out an attribute a parent class keeps for the server, declared again without the tag", () => {
    const hidden = { code: { serverOnly: true }, pin: { serverOnly: true } };
    for (const name of ["Regained", "RegainedBelow"]) {
      const { Input, Output, Stored, ServerOnly } = schemasOf(name);
      const sent = ["createdAt", "label", "own", "uuid"];
      expect(summary(Output), name).toEqual(["toDTO$auto", sent]);
      expect(Output.required, name).toEqual(sent);
      expect(ServerOnly?.properties, name).toEqual(hidden);
      // Nor is it taken from a client
      expect(Object.keys(Input.properties!), name).toEqual(sent);
      expect(Object.keys(Stored.properties!), name).toEqual(expect.arrayContaining(["code", "pin"]));
    }
    const { Input, Output, ServerOnly } = schemasOf("RegainedHolder") as any;
    expect(Object.keys(Output.definitions.RegainedPart.properties)).toEqual(["label"]);
    expect(Object.keys(Input.definitions.RegainedPart.properties)).toEqual(["label"]);
    expect(ServerOnly.definitions.RegainedPart.properties).toEqual({ code: { serverOnly: true } });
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

  it("removes what the default toDTO() does from a declared toJSON(), at any depth", () => {
    const { Output } = schemasOf("Restating") as any;
    expect(Object.keys(Output.properties)).toEqual([
      "byName",
      "creds",
      "either",
      "free",
      "list",
      "pair",
      "tree",
      "uuid"
    ]);
    const definitions = Output.definitions;
    const read = (node: any) => (node.$ref ? definitions[decodeURIComponent(node.$ref.split("/").pop())] : node);
    const attributes = (node: any) => Object.keys(read(node).properties);
    const { creds, list, byName, pair, either, free } = Output.properties;
    for (const node of [
      creds,
      read(list).items,
      read(byName).additionalProperties,
      read(pair).items[1],
      read(either).anyOf.find((branch: any) => attributes(branch).includes("label"))
    ]) {
      expect(attributes(node)).toEqual(node === creds ? ["label"] : ["label", "next"]);
      expect(read(node).required).toEqual(["label"]);
    }
    // The same type where nothing is kept for the server
    expect(attributes(free)).toEqual(["hash", "label", "next"]);
    expect(attributes(read(free).properties.next)).toEqual(["hash", "label", "next"]);
    // A type holding itself
    const { tree } = Output.properties;
    expect(attributes(tree)).toEqual(["children", "label"]);
    expect(read(read(tree).properties.children).items).toEqual(tree);
    // No definition is left without use
    const text = JSON.stringify(Output);
    for (const name of Object.keys(definitions)) expect(text).toContain(`#/definitions/${encodeURIComponent(name)}"`);
  });

  it("follows the class for a type written from `this`", () => {
    const { Output, Stored } = schemasOf("Without");
    expect(summary(Output)).toEqual(["toDTO$return", ["createdAt", "name", "uuid"]]);
    expect(Output.description).toBe(Stored.description);
    const more = schemasOf("WithoutMore").Output as any;
    expect(summary(more)).toEqual(["toDTO$return", ["createdAt", "extra", "name", "uuid"]]);
    expect(more.properties.extra.description).toBe("Its own");
    expect(more.required).toEqual(["createdAt", "extra", "name", "uuid"]);
    // `toDTO()` of a class not using `this` returns the same attributes for every class
    expect(summary(schemasOf("Inherited").Output)[1]).not.toContain("more");
    const json = schemasOf("JsonWithoutMore").Output as any;
    expect(summary(json)).toEqual(["toJSON$return", ["createdAt", "extra", "name", "uuid"]]);
    expect(json.required).toEqual(["createdAt", "extra", "name", "uuid"]);
    expect(Object.keys(json.definitions.Creds.properties)).toEqual(["label"]);
    const optional = schemasOf("JsonOptionalMore").Output;
    expect(summary(optional)).toEqual(["toJSON$return", ["extra", "name"]]);
    expect(optional.required).toEqual(["extra"]);
    expect(summary(schemasOf("Extended").Output)).toEqual(["toDTO$open", ALL]);
  });

  it("does not trust what TypeScript infers for a held object", () => {
    const { definitions, properties } = schemasOf("InferredHolder").Output as any;
    expect(Object.keys(properties)).toEqual(["createdAt", "dto", "json", "uuid"]);
    expect(definitions.InferredJson.$webda).toBe("toJSON$open");
    expect(definitions.InferredDTO.$webda).toBe("toDTO$open");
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

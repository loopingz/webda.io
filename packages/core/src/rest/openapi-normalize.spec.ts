import { suite, test } from "@webda/test";
import * as assert from "assert";
import { normalizeOpenAPI } from "./openapi-normalize.js";

@suite
class OpenAPINormalizeTest {
  @test
  schemasGetNamesTheToolsAccept() {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const doc: any = {
      openapi: "3.0.3",
      info: { title: "test", version: "1.0.0" },
      paths: {
        "/users": {
          get: {
            parameters: [{ name: "q", in: "query", schema: { type: ["string", "null"], Frontend: true } }],
            responses: {
              "200": { content: { "application/json": { schema: ref("App~1User") } } },
              "404": { content: { "application/json": { schema: ref("Missing%") } } }
            }
          }
        }
      },
      components: {
        schemas: {
          User: { type: "object", properties: { keys: ref("keys%24list%5B%5D"), other: ref("App/User.get.output") } },
          "App/User.get.output": { type: "object" },
          "App.User.get.output": { type: "object" },
          "keys$list[]": { type: "string" },
          "<>": { type: "string" },
          Schema: { type: "string" }
        }
      }
    };
    normalizeOpenAPI(doc, { "App/User": "User" });
    assert.deepStrictEqual(Object.keys(doc.components.schemas), [
      "User",
      "App.User.get.output_2",
      "App.User.get.output",
      "keys_list",
      "Schema_2",
      "Schema"
    ]);
    assert.deepStrictEqual(doc.components.schemas.User.properties, {
      keys: ref("keys_list"),
      other: ref("App.User.get.output_2")
    });
    const get = doc.paths["/users"].get;
    // The identifier of a model is its short name
    assert.deepStrictEqual(get.responses["200"].content["application/json"].schema, ref("User"));
    // A schema that the document does not have accepts anything
    assert.deepStrictEqual(get.responses["404"].content["application/json"].schema, { description: "Missing%" });
    assert.deepStrictEqual(get.parameters[0].schema, { type: "string", nullable: true });
  }

  @test
  schemasKeepWhatOpenAPIKnows() {
    const doc: any = {
      paths: {},
      components: {
        schemas: {
          Model: {
            type: "object",
            WebdaModel: true,
            $webda: "fromDto$auto",
            properties: {
              // A property is data, whatever its name
              const: { const: "fixed", type: "string" },
              kind: { const: "a", enum: ["a", "b"] },
              any: { type: ["string", "number"], examples: ["one", "two"], example: "kept" },
              sample: { type: "null", examples: [1] },
              empty: { examples: [] },
              more: { type: "number", exclusiveMinimum: 1, exclusiveMaximum: 9 },
              less: { type: "number", exclusiveMinimum: true, minimum: 2 },
              password: { WebdaBehavior: "Webda/Password", "x-own": 1, readonly: true },
              list: { type: "array", items: [{ if: {} }, 3] },
              free: { additionalProperties: true, not: { $comment: "no" } }
            }
          }
        }
      }
    };
    normalizeOpenAPI(doc);
    assert.deepStrictEqual(doc.components.schemas.Model, {
      type: "object",
      properties: {
        const: { enum: ["fixed"], type: "string" },
        kind: { enum: ["a", "b"] },
        any: { example: "kept" },
        sample: { nullable: true, example: 1 },
        empty: {},
        more: { type: "number", exclusiveMinimum: true, exclusiveMaximum: true, minimum: 1, maximum: 9 },
        less: { type: "number", exclusiveMinimum: true, minimum: 2 },
        password: { "x-webda-behavior": "Webda/Password", "x-own": 1 },
        list: { type: "array", items: [{}, 3] },
        free: { additionalProperties: true, not: {} }
      }
    });
    // A document without schemas is left as it is
    assert.deepStrictEqual(normalizeOpenAPI({ paths: {} } as any), { paths: {}, components: { schemas: {} } });
  }
}

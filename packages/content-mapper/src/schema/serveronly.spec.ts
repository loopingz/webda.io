import { describe, expect, it } from "vitest";
import { pruneServerOnly } from "./serveronly.ts";

const SERVER_ONLY = { type: "string", serverOnly: true } as any;

describe("pruneServerOnly", () => {
  it("answers nothing for a schema without server-only property", () => {
    expect(pruneServerOnly({ type: "object", properties: { name: { type: "string" } } })).toBeUndefined();
    expect(pruneServerOnly({})).toBeUndefined();
    expect(
      pruneServerOnly({
        type: "object",
        properties: { item: { $ref: "#/definitions/Item" }, other: { $ref: "https://example.com/schema" } },
        definitions: { Item: { type: "object", properties: { ok: { type: "boolean" } } } }
      })
    ).toBeUndefined();
  });

  it("keeps the server-only properties and the path to them", () => {
    const schema: any = {
      $schema: "http://json-schema.org/draft-07/schema#",
      $webda: "toJSON$auto",
      type: "object",
      required: ["name", "hash"],
      properties: {
        name: { type: "string" },
        hash: { ...SERVER_ONLY, description: "Hash" },
        // A reference marked itself
        vault: { $ref: "#/definitions/Plain", serverOnly: true },
        password: { $ref: "#/definitions/Password", description: "Credential" },
        plain: { $ref: "#/definitions/Plain" },
        items: { type: "array", items: { $ref: "#/definitions/Item" } },
        names: { type: "array", items: { type: "string" } },
        pair: { type: "array", items: [{ type: "string" }, { $ref: "#/definitions/Item" }] },
        flat: { type: "array", items: [{ type: "string" }, { type: "number" }] },
        byName: { type: "object", additionalProperties: { $ref: "#/definitions/Item" } },
        open: { type: "object", additionalProperties: true },
        either: { anyOf: [{ type: "null" }, { $ref: "#/definitions/Item" }] },
        one: { oneOf: [{ type: "string" }, { type: "object", properties: { key: SERVER_ONLY } }] },
        both: { allOf: [{ $ref: "#/definitions/Plain" }, { type: "object", properties: { extra: SERVER_ONLY } }] },
        inline: { type: "object", properties: { deep: { type: "object", properties: { token: SERVER_ONLY } } } },
        generic: { $ref: "#/definitions/Box%3CSecret%3E" },
        unknown: { $ref: "#/definitions/Missing" }
      },
      definitions: {
        Plain: { type: "object", properties: { key: { type: "string" } } },
        Password: { type: "object", properties: { hash: SERVER_ONLY, changedAt: { type: "number" } } },
        Item: { type: "object", properties: { token: SERVER_ONLY, ok: { type: "boolean" } } },
        "Box<Secret>": { type: "object", properties: { value: SERVER_ONLY } }
      }
    };
    expect(pruneServerOnly(schema)).toEqual({
      properties: {
        hash: { serverOnly: true },
        vault: { serverOnly: true },
        password: { $ref: "#/definitions/Password" },
        items: { items: { $ref: "#/definitions/Item" } },
        pair: { items: [{}, { $ref: "#/definitions/Item" }] },
        byName: { additionalProperties: { $ref: "#/definitions/Item" } },
        either: { anyOf: [{ $ref: "#/definitions/Item" }] },
        one: { oneOf: [{ properties: { key: { serverOnly: true } } }] },
        both: { allOf: [{ properties: { extra: { serverOnly: true } } }] },
        inline: { properties: { deep: { properties: { token: { serverOnly: true } } } } },
        generic: { $ref: "#/definitions/Box%3CSecret%3E" }
      },
      definitions: {
        "Box<Secret>": { properties: { value: { serverOnly: true } } },
        Item: { properties: { token: { serverOnly: true } } },
        Password: { properties: { hash: { serverOnly: true } } }
      }
    });
    // The schema given is left as it was
    expect(schema.properties.name).toEqual({ type: "string" });
    expect(Object.keys(schema.definitions)).toHaveLength(4);
  });

  it("keeps the references of the types referencing each other, whatever their order", () => {
    const reduced: any = pruneServerOnly({
      type: "object",
      properties: { tree: { $ref: "#/definitions/Tree" }, first: { $ref: "#/definitions/A" } },
      definitions: {
        // A holds no server-only property itself: it leads to one through B, declared after it
        A: { type: "object", properties: { b: { $ref: "#/definitions/B" }, label: { type: "string" } } },
        B: { type: "object", properties: { c: { $ref: "#/definitions/C" }, back: { $ref: "#/definitions/A" } } },
        C: { type: "object", properties: { secret: SERVER_ONLY } },
        Tree: {
          type: "object",
          properties: { secret: SERVER_ONLY, children: { type: "array", items: { $ref: "#/definitions/Tree" } } }
        },
        // Only references itself: holds nothing
        Loop: { type: "object", properties: { next: { $ref: "#/definitions/Loop" } } }
      }
    } as any);
    expect(reduced).toEqual({
      properties: { tree: { $ref: "#/definitions/Tree" }, first: { $ref: "#/definitions/A" } },
      definitions: {
        A: { properties: { b: { $ref: "#/definitions/B" } } },
        B: { properties: { c: { $ref: "#/definitions/C" }, back: { $ref: "#/definitions/A" } } },
        C: { properties: { secret: { serverOnly: true } } },
        Tree: { properties: { secret: { serverOnly: true }, children: { items: { $ref: "#/definitions/Tree" } } } }
      }
    });
  });

  it("keeps only what leads to a server-only property in a node", () => {
    expect(
      pruneServerOnly({
        type: "object",
        properties: {
          // Two items of a tuple, and a record whose declared properties hold what its other values do not
          both: { type: "array", items: [{ properties: { a: SERVER_ONLY } }, { properties: { b: SERVER_ONLY } }] },
          record: {
            type: "object",
            properties: { known: SERVER_ONLY },
            additionalProperties: { type: "string" },
            anyOf: [{ type: "object" }]
          },
          list: { type: "array", items: { type: "string" }, properties: { length: SERVER_ONLY } }
        }
      } as any)
    ).toEqual({
      properties: {
        both: { items: [{ properties: { a: { serverOnly: true } } }, { properties: { b: { serverOnly: true } } }] },
        record: { properties: { known: { serverOnly: true } } },
        list: { properties: { length: { serverOnly: true } } }
      }
    });
  });

  it("finds a definition stored under the encoded name of its reference", () => {
    expect(
      pruneServerOnly({
        type: "object",
        properties: { box: { $ref: "#/definitions/Box%3CT%3E" } },
        definitions: { "Box%3CT%3E": { type: "object", properties: { value: SERVER_ONLY } } }
      } as any)
    ).toEqual({
      properties: { box: { $ref: "#/definitions/Box%3CT%3E" } },
      definitions: { "Box%3CT%3E": { properties: { value: { serverOnly: true } } } }
    });
  });
});

import { describe, expect, it } from "vitest";
import { decodePrimaryKey as reference, encodePrimaryKey as referenceEncode } from "@webda/utils";
import { pkFromUid, uidOf } from "./model-client.js";
import { targetUid } from "./model.js";
import { decodePrimaryKey, encodePrimaryKey } from "./primarykey.js";

const descriptor: any = { id: "App/Tag", primaryKey: ["org", "slug"], primaryKeySeparator: "/" };

describe("composite primary keys", () => {
  it("writes and reads keys as the server does", () => {
    for (const values of [
      ["acme", "news"],
      ["a_b", "c"],
      ["a", "b_c"],
      ["50%", "x"],
      ["", ""],
      ["é_", "\u2603_%"]
    ]) {
      for (const separator of ["_", "/", "::", "\u2603"]) {
        const uid = encodePrimaryKey(values, separator);
        expect(uid).toBe(referenceEncode(values, separator));
        expect(decodePrimaryKey(uid, 2, separator)).toEqual(values);
        expect(reference(uid, 2, separator)).toEqual(values);
      }
    }
    expect(encodePrimaryKey(["a_b", "c"])).toBe("a%5Fb_c");
    expect(encodePrimaryKey(["a", 1])).toBe("a_1");
  });

  it("refuses a missing value", () => {
    expect(() => encodePrimaryKey(["a", undefined])).toThrow(/no value/);
    expect(() => encodePrimaryKey([null, "a"])).toThrow(/no value/);
  });

  it("refuses what is not the string form of a key", () => {
    expect(decodePrimaryKey("a_b_c", 2)).toBeUndefined();
    expect(decodePrimaryKey("a", 2)).toBeUndefined();
    expect(decodePrimaryKey("%61_b", 2)).toBeUndefined();
    expect(decodePrimaryKey("a%5f_b", 2)).toBeUndefined();
    expect(decodePrimaryKey(undefined as any, 2)).toBeUndefined();
  });

  it("gives every key field of a model", () => {
    expect(uidOf(descriptor, { org: "ac/me", slug: "news" })).toBe("ac%2Fme/news");
    expect(pkFromUid(descriptor, "ac%2Fme/news")).toEqual({ org: "ac/me", slug: "news" });
    expect(() => pkFromUid(descriptor, "ac/me/news")).toThrow(/Invalid uid/);
    expect(pkFromUid({ ...descriptor, primaryKey: ["uuid"] }, "a/b")).toEqual({ uuid: "a/b" });
    expect(uidOf({ id: "App/Pair", primaryKey: ["a", "b"] } as any, { a: "x_y", b: "z" })).toBe("x%5Fy_z");
    const client: any = { models: { "App/Tag": descriptor, "App/Pair": { primaryKey: ["a", "b"] } } };
    expect(targetUid(client, "App/Tag", { org: "ac/me", slug: "news" })).toBe("ac%2Fme/news");
    expect(targetUid(client, "App/Pair", { a: "x_y", b: "z" })).toBe("x%5Fy_z");
  });
});

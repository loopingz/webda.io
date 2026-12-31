import { UuidModel } from "@webda/core";
import { checkPathPatches } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { MongoRepository, pathStage } from "./mongodb.service.js";

/** Model with the attributes of the checks */
class PathNote extends UuidModel {
  note?: string;
  extra?: string;
  meta?: any;
}
PathNote.registerSerializer();

/**
 * Read a field path the way an aggregation does: through the items of a list
 * @param value - where to read
 * @param keys - the keys of the path
 * @returns the value, undefined when it is missing
 */
function field(value: any, keys: string[]): any {
  if (!keys.length) return value;
  if (Array.isArray(value)) return value.map(item => field(item, keys)).filter(found => found !== undefined);
  if (value === null || typeof value !== "object") return undefined;
  return field(value[keys[0]], keys.slice(1));
}

/**
 * The BSON type an aggregation gives to a value
 * @param value - the value
 * @returns its type name
 */
function typeOf(value: any): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return { object: "object", string: "string", number: "double", boolean: "bool" }[typeof value as "object"];
}

/**
 * Evaluate the aggregation expressions that `MongoRepository.patch` sends
 * @param expression - the expression
 * @param doc - the document
 * @param item - the item of a `$filter`
 * @returns its value, undefined when it is missing
 */
function evaluate(expression: any, doc: any, item?: any): any {
  if (typeof expression === "string" && expression.startsWith("$$")) {
    const [name, ...keys] = expression.slice(2).split(".");
    return field(name === "ROOT" ? doc : item, keys);
  }
  if (typeof expression === "string" && expression.startsWith("$")) return field(doc, expression.slice(1).split("."));
  if (expression === null || typeof expression !== "object") return expression;
  if (Array.isArray(expression)) return expression.map(value => evaluate(value, doc, item));
  const [operator] = Object.keys(expression);
  const argument = expression[operator];
  switch (operator) {
    case "$literal":
      return argument;
    case "$type":
      return typeOf(evaluate(argument, doc, item));
    case "$eq":
      return evaluate(argument[0], doc, item) === evaluate(argument[1], doc, item);
    case "$ne":
      return evaluate(argument[0], doc, item) !== evaluate(argument[1], doc, item);
    case "$cond":
      return evaluate(evaluate(argument[0], doc, item) ? argument[1] : argument[2], doc, item);
    case "$objectToArray":
      return Object.entries(evaluate(argument, doc, item)).map(([k, v]) => ({ k, v }));
    case "$arrayToObject":
      return Object.fromEntries(evaluate(argument, doc, item).map(({ k, v }: any) => [k, v]));
    case "$filter":
      return evaluate(argument.input, doc, item).filter((entry: any) => evaluate(argument.cond, doc, entry));
    case "$mergeObjects":
      return Object.assign(
        {},
        ...argument.map((part: any) => {
          const value = evaluate(part, doc, item);
          // What MongoDB refuses
          assert.ok(value === undefined || typeOf(value) === "object", "$mergeObjects requires object inputs");
          return value;
        })
      );
    default: {
      assert.ok(!operator?.startsWith("$"), `unknown operator ${operator}`);
      // An object: a field whose value is missing is left out
      const result: any = {};
      for (const [key, value] of Object.entries(expression)) {
        const found = evaluate(value, doc, item);
        if (found !== undefined) result[key] = found;
      }
      return result;
    }
  }
}

/**
 * Apply the stages of an update pipeline
 * @param doc - the document
 * @param stages - the stages
 * @returns the document they give
 */
function pipeline(doc: any, stages: any[]): any {
  for (const stage of stages) {
    if (stage.$replaceWith) {
      doc = evaluate(stage.$replaceWith, doc);
    } else if (stage.$unset) {
      doc = { ...doc };
      for (const name of stage.$unset) {
        assert.ok(!name.includes("."), "a dotted $unset goes through the lists");
        delete doc[name];
      }
    } else {
      doc = { ...doc };
      for (const [name, expression] of Object.entries(stage.$set)) {
        assert.ok(!name.includes("."), "a dotted $set goes through the lists");
        const value = evaluate(expression, doc);
        if (value !== undefined) doc[name] = value;
      }
    }
  }
  return doc;
}

/**
 * The calls `MongoRepository` makes for one document, on a map
 * @param documents - the documents by id
 * @returns the collection
 */
function fakeCollection(documents: Map<string, any>): any {
  const matches = (doc: any, filter: any): boolean =>
    doc !== undefined &&
    Object.entries<any>(filter).every(([name, condition]) => {
      if (name === "$and") return condition.every((part: any) => matches(doc, part));
      const expected = condition !== null && typeof condition === "object" ? condition.$eq : condition;
      return (doc[name] ?? null) === (expected ?? null);
    });
  return {
    insertOne: async (doc: any) => void documents.set(doc._id, structuredClone(doc)),
    findOne: async (filter: any) => {
      const doc = documents.get(filter._id);
      return matches(doc, filter) ? structuredClone(doc) : null;
    },
    countDocuments: async (filter: any) => (matches(documents.get(filter._id), filter) ? 1 : 0),
    deleteOne: async (filter: any) => ({ deletedCount: documents.delete(filter._id) ? 1 : 0 }),
    updateOne: async (filter: any, stages: any[]) => {
      const doc = documents.get(filter._id);
      if (!matches(doc, filter)) return { matchedCount: 0 };
      documents.set(filter._id, pipeline(doc, stages));
      return { matchedCount: 1 };
    }
  };
}

@suite
class MongoPathsTest {
  @test
  async pathPatches() {
    const documents = new Map<string, any>();
    await checkPathPatches(new MongoRepository(PathNote as any, ["uuid"], async () => fakeCollection(documents)));
  }

  @test
  async aPatchOfNothing() {
    const documents = new Map<string, any>();
    const repo: any = new MongoRepository(PathNote as any, ["uuid"], async () => fakeCollection(documents));
    await repo.create({ uuid: "n", note: "kept" });
    await repo.patch("n", undefined);
    assert.strictEqual((await repo.get("n")).note, "kept");
  }

  @test
  async aKeyThatAFieldPathCannotName() {
    const documents = new Map<string, any>();
    const repo: any = new MongoRepository(PathNote as any, ["uuid"], async () => fakeCollection(documents));
    await repo.create({ uuid: "n", meta: { kept: 1 } });
    await repo.patch("n", { "meta.$odd": 2 });
    assert.deepStrictEqual((await repo.get("n")).meta, { kept: 1, $odd: 2 });
  }

  @test
  stageOfAPath() {
    const object = (at: string) => ({ $cond: [{ $eq: [{ $type: at }, "object"] }, at, { $literal: {} }] });
    assert.deepStrictEqual(pathStage(["meta", "deep", "x"], 5), {
      $set: {
        meta: {
          $mergeObjects: [object("$meta"), { deep: { $mergeObjects: [object("$meta.deep"), { x: { $literal: 5 } }] } }]
        }
      }
    });
    // A list on the way is replaced, its items are not written
    const stored = { list: [{ n: 1 }, { n: 2 }], other: { list: [{ n: 1 }] } };
    assert.deepStrictEqual(pipeline(stored, [pathStage(["list", "n"], 4)]).list, { n: 4 });
    assert.deepStrictEqual(pipeline(stored, [pathStage(["other", "list", "n", "m"], 4)]).other, {
      list: { n: { m: 4 } }
    });
    // Nothing is removed from its items either
    assert.deepStrictEqual(pipeline(stored, [pathStage(["list", "n"], undefined)]), stored);
    assert.deepStrictEqual(pipeline(stored, [pathStage(["other", "list", "n"], undefined)]), stored);
    assert.deepStrictEqual(pipeline(stored, [pathStage(["absent", "n"], undefined)]), stored);
    assert.deepStrictEqual(pipeline({ a: { b: { c: 1, d: 2 } } }, [pathStage(["a", "b", "c"], undefined)]), {
      a: { b: { d: 2 } }
    });
    // A value that looks like an expression is data
    assert.deepStrictEqual(pipeline({}, [pathStage(["a", "b"], { $type: "$a" })]), { a: { b: { $type: "$a" } } });
  }

  @test
  async limitZeroAndDefaultLimit() {
    let queried = false;
    const cursor = {
      sort: () => cursor,
      skip: () => cursor,
      limit: () => cursor,
      toArray: async () => []
    };
    const repo: any = new MongoRepository(PathNote as any, ["uuid"], async () => ({
      find: () => {
        queried = true;
        return cursor;
      }
    }));
    assert.deepStrictEqual(await repo.query("LIMIT 0"), { results: [] });
    assert.strictEqual(queried, false);
    assert.deepStrictEqual(await repo.query(""), { results: [], continuationToken: undefined });
    assert.strictEqual(queried, true);
  }
}

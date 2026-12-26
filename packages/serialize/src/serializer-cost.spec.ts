import { suite, test } from "@webda/test";
import * as assert from "assert";
import { deserialize, serialize, SerializerContext, serializeRaw } from "./serializer";

/**
 * A value nested in objects
 * @param levels The number of objects
 * @returns The value
 */
function chain(levels: number): any {
  let value: any = { leaf: 1 };
  for (let i = 1; i < levels; i++) {
    value = { a: value };
  }
  return value;
}

/**
 * Count the characters written by `Array.prototype.join`: the paths of the values
 * @param callback What to run
 * @returns The count
 */
function joinedCharacters(callback: () => unknown): number {
  const { join } = Array.prototype;
  let characters = 0;
  Array.prototype.join = function countedJoin(separator?: string) {
    const joined = join.call(this, separator);
    characters += joined.length;
    return joined;
  };
  try {
    callback();
  } finally {
    Array.prototype.join = join;
  }
  return characters;
}

/**
 * The path of a value is only written for a reference to it
 */
@suite
class SerializerCostTest {
  /** Serializing a value costs the same at any depth */
  @test
  noPathWithoutReference() {
    assert.strictEqual(
      joinedCharacters(() => serializeRaw({ list: [chain(500), chain(500)] })),
      0
    );
    const shared = {};
    assert.strictEqual(
      joinedCharacters(() => serializeRaw({ first: { shared }, second: shared })),
      "first/shared".length
    );
  }

  /** The references hold the path of the first place of their target, in every container */
  @test
  referencesHoldThePath() {
    const date = new Date(0);
    const root: any = { "a/b": [0, { date }], map: new Map([["k", { inner: [date] }]]), set: new Set() };
    root.again = date;
    root.map.set("list", root["a/b"]);
    root.set.add(root.map.get("k"));
    root.self = root;
    const { value } = serializeRaw(root);
    assert.deepStrictEqual(value.again, { $ref: "#/a/b/1/date" });
    assert.deepStrictEqual(value.map[0].v.inner, [{ $ref: "#/a/b/1/date" }]);
    assert.deepStrictEqual(value.map[1].v, { $ref: "#/a/b" });
    assert.deepStrictEqual(value.set, [{ $ref: "#/map/0v" }]);
    assert.deepStrictEqual(value.self, { $ref: "#/" });

    const graph: any = { deep: chain(300) };
    graph.target = graph.deep.a.a;
    const copy = deserialize<any>(serialize(graph));
    assert.strictEqual(copy.target, copy.deep.a.a);
  }

  /** A serializer can still move in the stack of the context by itself */
  @test
  customSerializerMovesInTheStack() {
    class Holder {
      constructor(public held: any) {}
    }
    const context = new SerializerContext();
    context.registerSerializer("Holder", {
      constructorType: Holder,
      serializer: (holder: Holder, ctx) => {
        ctx.push("inside");
        const data = ctx.prepareAttribute("held", holder.held);
        assert.strictEqual(ctx.path(), "#/holder/inside");
        ctx.pop();
        return data;
      },
      deserializer: held => new Holder(held)
    });
    const held = { x: 1 };
    assert.deepStrictEqual(context.serializeRaw({ holder: new Holder(held), held }).value.held, {
      $ref: "#/holder/inside/held"
    });
    assert.strictEqual(context.pop().path(), "#/");
  }
}
export { SerializerCostTest };

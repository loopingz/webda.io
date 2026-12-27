import { suite, test } from "@webda/test";
import * as assert from "assert";
import { graphql, GraphQLObjectType, GraphQLSchema } from "graphql";
import { sanitizeFieldArguments } from "./sanitize.js";
import { AnyScalarType } from "./types/any.js";

/**
 * The nesting of an argument is limited, like the one of a REST body
 */
@suite
class GraphQLInputDepthTest {
  /** A variable nesting too much is refused before the resolver runs */
  @test
  async tooDeepVariableIsRefused() {
    let calls = 0;
    const schema = sanitizeFieldArguments(
      new GraphQLSchema({
        query: new GraphQLObjectType({
          name: "Query",
          fields: {
            count: {
              type: AnyScalarType,
              args: { value: { type: AnyScalarType } },
              resolve: () => ++calls
            }
          }
        })
      })
    );
    const send = (levels: number) =>
      graphql({
        schema,
        source: "query ($value: Object) { count(value: $value) }",
        variableValues: { value: JSON.parse("[".repeat(levels) + "]".repeat(levels)) }
      });
    assert.strictEqual((await send(1000)).data.count, 1);
    for (const levels of [1001, 100000]) {
      const { data, errors } = await send(levels);
      assert.strictEqual(data.count, null);
      assert.deepStrictEqual(
        errors.map(({ message }) => message),
        ["Input nests more than 1000 levels"]
      );
    }
    assert.strictEqual(calls, 1);
  }
}
export { GraphQLInputDepthTest };

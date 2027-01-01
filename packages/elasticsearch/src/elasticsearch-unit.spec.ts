import { SimpleOperationContext, UuidModel, WebdaError, useModel } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { ElasticSearchService, ElasticSearchServiceParameters, ESUnknownIndexError } from "./elasticsearch.service.js";

/**
 * Pure unit tests for ElasticSearchService security validation, DTO serialization, and subtype hydration
 */
@suite
class ElasticSearchUnitTest extends WebdaApplicationTest {
  /**
   * Create a lightweight ElasticSearchService instance with a mocked client
   * @param params - parameter overrides
   * @returns service and captured search calls
   */
  makeService(params: Record<string, any> = {}) {
    const searches: any[] = [];
    const UserModel = useModel("Webda/User");
    const service = new ElasticSearchService(
      "ESUnit",
      new ElasticSearchServiceParameters().load({
        node: "http://127.0.0.1:9200",
        indexes: { users: { model: "Webda/User" } },
        ...params
      })
    );
    (service as any)._client = {
      search: async (q: any) => {
        searches.push(q);
        return { hits: { hits: [] } };
      }
    };
    (service as any).indexes = { users: { model: "Webda/User", _model: UserModel } };
    return { service, searches, UserModel };
  }

  @test
  assertSafeSearchBodyAndCheckIndex() {
    const { service } = this.makeService();
    // Prototype keys are rejected by checkIndex
    assert.throws(() => service.checkIndex("toString"), ESUnknownIndexError);
    assert.throws(() => service.checkIndex("constructor"), ESUnknownIndexError);

    // Primitives, arrays, and nested safe bodies pass
    (service as any).assertSafeSearchBody(null);
    (service as any).assertSafeSearchBody("text");
    (service as any).assertSafeSearchBody({ query: { bool: { must: [{ match_all: {} }] } } });

    // Disallowed clauses (including nested inside arrays) are rejected
    for (const clause of ["script", "script_fields", "runtime_mappings", "painless"]) {
      assert.throws(() => (service as any).assertSafeSearchBody({ [clause]: {} }), WebdaError.BadRequest, clause);
      assert.throws(
        () => (service as any).assertSafeSearchBody({ filter: [{ [clause]: "x" }] }),
        WebdaError.BadRequest,
        `nested ${clause}`
      );
    }

    // Excessive nesting depth (> 32) is rejected
    let deep: any = { a: 1 };
    for (let i = 0; i < 35; i++) deep = { nested: deep };
    assert.throws(() => (service as any).assertSafeSearchBody(deep), /maximum nesting depth/);
  }

  @test
  toDocumentUsesToDtoAndStampsType() {
    const { service, UserModel } = this.makeService();
    assert.strictEqual((service as any).toDocument(undefined), undefined);

    // Model instance uses toDTO() and stamps __type when absent
    const user = new (UserModel as any)({ uuid: "u1" });
    user.toDTO = () => ({ uuid: "u1", safe: true });
    assert.deepStrictEqual((service as any).toDocument(user), { uuid: "u1", safe: true, __type: "Webda/User" });

    // Existing __type is preserved
    const alreadyTyped = { __type: "Webda/User", uuid: "u2" };
    assert.deepStrictEqual((service as any).toDocument(alreadyTyped), alreadyTyped);

    // Plain object without registered model metadata and arrays are serialized cleanly
    assert.deepStrictEqual((service as any).toDocument({ plain: 1 }), { plain: 1 });
    assert.deepStrictEqual((service as any).toDocument([1, 2]), [1, 2]);

    // Object whose constructor throws in useModelId (non-registered class) falls back gracefully
    class Unregistered extends UuidModel {}
    delete (Unregistered as any).Metadata;
    assert.deepStrictEqual((service as any).toDocument(new Unregistered({ uuid: "x" })), { uuid: "x" });
  }

  @test
  async searchBoundsAndSubtypeHydration() {
    const { service, searches, UserModel } = this.makeService({ maxSearchSize: 50 });
    const ctx = new SimpleOperationContext();
    ctx.newSession();
    ctx.getSession().login("u1", "u1");

    // Invalid offset and size rejected
    await assert.rejects(() => service.search("users", "*", -1, ctx), /Invalid search offset/);
    await assert.rejects(() => service.search("users", "*", 1.5, ctx), /Invalid search offset/);
    await assert.rejects(() => service.search("users", { size: -1 }, 0, ctx), /Invalid search size/);
    await assert.rejects(() => service.search("users", { size: 1.5 }, 0, ctx), /Invalid search size/);

    // Default maxSearchSize (1000) when not configured, and capping when configured
    const { service: defaultSvc, searches: defaultSearches } = this.makeService();
    defaultSvc.parameters.maxSearchSize = undefined;
    await defaultSvc.search("users", { query: { match_all: {} } }, 0, ctx);
    assert.strictEqual(defaultSearches[0].size, 1000);

    await service.search("users", { query: { match_all: {} } }, 0, ctx);
    assert.strictEqual(searches[0].size, 50);
    await service.search("users", { query: { match_all: {} }, size: 500 }, 0, ctx);
    assert.strictEqual(searches[1].size, 50);
    await service.search("users", { query: { match_all: {} }, size: 10 }, 0, ctx);
    assert.strictEqual(searches[2].size, 10);
    await service.search("users", "*", 0, ctx);
    assert.strictEqual(searches[3].q, "*");

    // Subtype hydration: matching subclass, base class, unrelated model, unknown type, and untyped hit
    const SimpleUserModel = useModel("Webda/SimpleUser");
    (service as any)._client.search = async () => ({
      hits: {
        hits: [
          { _source: { uuid: "u1", __type: "Webda/SimpleUser" } },
          { _source: { uuid: "u1", __type: "Webda/User" } },
          { _source: { uuid: "u1", __type: "Webda/Ident" } },
          { _source: { uuid: "u1", __type: "Unknown/NotAModel" } },
          { _source: { uuid: "u1" } }
        ]
      }
    });
    const hydrated = await service.searchUnchecked("users", "*");
    assert.strictEqual(hydrated.length, 5);
    assert.ok(hydrated[0] instanceof SimpleUserModel);
    assert.ok(hydrated[1] instanceof UserModel);
    assert.ok(hydrated[2] instanceof UserModel);
    assert.ok(hydrated[3] instanceof UserModel);
    assert.ok(hydrated[4] instanceof UserModel);

    // search() runs permission checks against concrete hit model
    const permitted = await service.search("users", "*", 0, ctx);
    assert.ok(permitted.length >= 1);
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/application.js";
import { User } from "../models/user.model.js";
import { withStoredForm } from "@webda/models";

@suite
class PrivateFieldsTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  @test
  async writeSendsModelsWithoutTheirServerOnlyAttributes() {
    const ctx = await this.newContext();
    const user = new User({ uuid: "u1", displayName: "Alice" } as any);
    user.password.setHash("the-hash", 2);
    // Stored with its hash, which the JSON form does not have
    assert.ok(withStoredForm(() => JSON.stringify(user)).includes("the-hash"));
    assert.ok(!JSON.stringify(user).includes("the-hash"));
    ctx.write({ user, list: [user] });
    const body = JSON.parse(<string>ctx.getResponseBody());
    // `Password.__hash` is `@serverOnly`: left out wherever the model is in what is written
    assert.deepStrictEqual(body.user.password, { changedAt: 2 });
    assert.deepStrictEqual(body.list[0].password, { changedAt: 2 });
    assert.ok(!(<string>ctx.getResponseBody()).includes("the-hash"));
  }

  @test
  async writeKeepsTheKeysOfPlainObjects() {
    const ctx = await this.newContext();
    // The name of a key means nothing: a `__` prefix does not hide it
    ctx.write({ a: 1, __b: 2, c: { __d: 3 } });
    assert.deepStrictEqual(JSON.parse(<string>ctx.getResponseBody()), { a: 1, __b: 2, c: { __d: 3 } });
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Service, useService, useUserResolver, WebdaError } from "@webda/core";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { AuthTest } from "./test/authtest.js";
import { Authentication } from "./authentication.service.js";

class FakeProvider extends Service {
  readonly providerName = "fake";
  getPublicInfo() {
    return { name: "fake", type: "oauth" as const, startUrl: "/auth/fake" };
  }
}

@suite
class AuthenticationSkeletonTest extends AuthTest {
  auth: Authentication;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess"]
        },
        Authentication: { type: "Webda/Authentication" },
        fake: { type: "WebdaTest/FakeProvider" }
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModda("WebdaTest/FakeProvider", FakeProvider);
  }

  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
  }

  @test
  async listsProviders() {
    assert.deepStrictEqual(this.auth.getProviders(), [{ name: "fake", type: "oauth", startUrl: "/auth/fake" }]);
    assert.deepStrictEqual(await this.op("Auth.Providers"), [{ name: "fake", type: "oauth", startUrl: "/auth/fake" }]);
  }

  @test
  async meRequiresLogin() {
    await assert.rejects(() => this.op("Auth.Me"), WebdaError.NotFound);
    const user = await this.auth.getUserModel().create({ displayName: "Bob", __hidden: 1 } as any);
    const ctx = await this.ctx();
    ctx.getSession().login(user.getUUID(), "bob:fake");
    const me = await this.op("Auth.Me", undefined, ctx);
    assert.strictEqual(me.displayName, "Bob");
    assert.strictEqual(me.__hidden, undefined);
    // The session of a user deleted since resolves to no user
    const gone = await this.ctx();
    gone.getSession().login("deleted-user", "bob:fake");
    assert.strictEqual(await gone.getCurrentUser(), undefined);
  }

  @test
  async usersAreReadTogether() {
    const ids: string[] = [];
    for (const displayName of ["Ann", "Bob"]) {
      ids.push((await this.auth.getUserModel().create({ displayName } as any)).getUUID());
    }
    const users: any[] = await useUserResolver().resolveMany!([ids[1], "unknown", ids[0]]);
    assert.deepStrictEqual(
      users.map(user => user?.displayName),
      ["Bob", undefined, "Ann"]
    );
  }

  @test
  async duplicateProviderNames() {
    const dup = new FakeProvider("fake2", {} as any);
    this.registerService(dup, "fake2");
    assert.throws(() => this.auth.resolve(), /Duplicate auth provider 'fake'/);
  }

  @test
  async defaults() {
    const params = this.auth.getParameters();
    assert.strictEqual(params.linking, "verified");
    assert.strictEqual(params.registration, true);
    assert.strictEqual(params.compatibility.v3, false);
    assert.strictEqual(params.userModel, "Webda/User");
    assert.strictEqual(params.identModel, "Webda/Ident");
  }
}

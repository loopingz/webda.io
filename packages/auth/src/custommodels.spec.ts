import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Ident, MemoryStore, User, useApplication, useService } from "@webda/core";
import { ModelTypeResolver, registerRepository, setTypeResolver } from "@webda/models";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { AuthTest } from "./test/authtest.js";
import { addStubProviders, stubProvidersConfig } from "./test/stubprovider.js";
import type { Authentication } from "./authentication.service.js";

/** Ident of an application */
class OwnIdent extends Ident {}
/** User of an application */
class OwnUser extends User {}
/** Another subclass of the ident, not the one of the configuration */
class OtherIdent extends Ident {}

/**
 * An application gives its own Ident and User models to accounts created with the ones of the framework
 */
@suite
class CustomModelsTest extends AuthTest {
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
        ...stubProvidersConfig("google", "email")
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    addStubProviders(app, "google", "email");
  }

  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
    this.auth.getParameters().registration = true;
  }

  /**
   * Log in with a google account
   * @param uid - account id
   * @returns the user id
   */
  async login(uid: string): Promise<string> {
    const ctx = await this.ctx();
    const identity = { provider: "google", providerUid: uid, email: `${uid}@x.com`, emailVerified: true };
    const res: any = await this.inContext(ctx, () => this.auth.complete({ ...identity, amr: ["oauth"] } as any));
    assert.strictEqual(res.status, "ok");
    return ctx.getCurrentUserId()!;
  }

  /**
   * Register a model of the application on a store
   * @param clazz - the class
   * @param parent - the framework model it extends
   * @param store - its store
   */
  use(clazz: any, parent: any, store: MemoryStore) {
    const id = `WebdaTest/${clazz.name}`;
    this.registerModel(clazz, id, {
      ...parent.Metadata,
      Identifier: id,
      Ancestors: [parent.Metadata.Identifier],
      Subclasses: []
    });
    clazz.registerSerializer(true, id);
    registerRepository(clazz, store.getRepository(clazz) as any);
  }

  /**
   * Run with the models of the application, then forget them
   * @param run - the test
   */
  async withOwnModels(run: (shared: MemoryStore, forget: () => void) => Promise<void>) {
    const shared: MemoryStore = useService("AuthStore" as any);
    const parameters = this.auth.getParameters();
    const previous = [Ident, User].map(model => (model as any).getRepository());
    const own = ["OwnIdent", "OwnUser", "OtherIdent"].map(name => `WebdaTest/${name}`);
    const forget = () => {
      parameters.identModel = "Webda/Ident";
      parameters.userModel = "Webda/User";
      [Ident, User].forEach((model, i) => registerRepository(model as any, previous[i]));
      const app: any = useApplication();
      for (const id of own) delete app.getModels()[id];
      setTypeResolver(new ModelTypeResolver(app.getModels(), { namespace: "WebdaTest" }));
    };
    try {
      this.use(OwnIdent, Ident, shared);
      this.use(OwnUser, User, shared);
      parameters.identModel = "WebdaTest/OwnIdent";
      parameters.userModel = "WebdaTest/OwnUser";
      await run(shared, forget);
    } finally {
      forget();
    }
  }

  @test
  async ownModelsRemoved() {
    await this.withOwnModels(async (shared, forget) => {
      const user = await this.login("removed");
      const before = [...shared.storage.entries()];
      forget();
      const metadata = [Ident, User].map(model => (model as any).Metadata);
      try {
        // The account exists, its class does not: no second one is created
        for (const [i, model] of [Ident, User].entries()) {
          const type = `WebdaTest/Own${model.name}`;
          await assert.rejects(
            () => this.login("removed"),
            (err: any) => err.code === "UNKNOWN_STORED_TYPE" && err.message.includes(`@WebdaAlias("${type}")`)
          );
          assert.strictEqual(shared.storage.size, before.length);
          (model as any).Metadata = { ...metadata[i], Aliases: [...(metadata[i].Aliases ?? []), type] };
          setTypeResolver(new ModelTypeResolver(useApplication().getModels() as any, { namespace: "WebdaTest" }));
        }
        assert.strictEqual(await this.login("removed"), user);
      } finally {
        [Ident, User].forEach((model, i) => ((model as any).Metadata = metadata[i]));
      }
    });
  }

  @test
  async accountsCreatedBefore() {
    const shared: MemoryStore = useService("AuthStore" as any);
    const parameters = this.auth.getParameters();
    const previous = [Ident, User].map(model => (model as any).getRepository());
    try {
      for (const own of [false, true]) {
        const uid = own ? "own" : "shared";
        const user = await this.login(uid);
        const keys = [...shared.storage.keys()].filter(key => key.includes(uid) || key === user).sort();
        assert.deepStrictEqual(keys, [user, `${uid}:google`, `${uid}@x.com:email`].sort());

        // The application changes its configuration: same store, or one of its own over the same storage
        let stores = [shared, shared];
        if (own) {
          stores = ["OwnIdent", "OwnUser"].map(name => {
            const store = new MemoryStore(name, { models: [`WebdaTest/${name}`] } as any).resolve();
            store.storage = shared.storage;
            return store;
          });
        }
        this.use(OwnIdent, Ident, stores[0]);
        this.use(OwnUser, User, stores[1]);
        this.use(OtherIdent, Ident, shared);
        assert.strictEqual(await (OtherIdent as any).getRepository().exists(`${uid}:google`), false);
        parameters.identModel = "WebdaTest/OwnIdent";
        parameters.userModel = "WebdaTest/OwnUser";
        assert.strictEqual(await this.login(uid), user);
        assert.ok((await (OwnUser as any).ref(user).get()) instanceof OwnUser);
        assert.strictEqual(await (OtherIdent as any).getRepository().exists(`${uid}:google`), false);
        // Accounts created with the new models, and the former ones, are where the earlier versions read them
        const next = await this.login(`${uid}2`);
        assert.deepStrictEqual(
          [...shared.storage.keys()].filter(key => key.includes("$")),
          []
        );
        const typeOf = (key: string) => JSON.parse(shared.storage.get(key)!).__type;
        assert.strictEqual(typeOf(next), "WebdaTest/OwnUser");
        assert.strictEqual(typeOf(`${uid}2:google`), "WebdaTest/OwnIdent");

        // Back to the framework models
        parameters.identModel = "Webda/Ident";
        parameters.userModel = "Webda/User";
        assert.strictEqual(await this.login(uid), user);
        assert.strictEqual(await this.login(`${uid}2`), next);
      }
    } finally {
      parameters.identModel = "Webda/Ident";
      parameters.userModel = "Webda/User";
      [Ident, User].forEach((model, i) => registerRepository(model as any, previous[i]));
      const models = useApplication().getModels() as any;
      for (const clazz of [OwnIdent, OwnUser, OtherIdent]) delete models[`WebdaTest/${clazz.name}`];
    }
  }
}

import { suite, test } from "@webda/test";
import {
  callOperation,
  MemoryStore,
  registerOperation,
  runWithInstanceStorage,
  Service,
  SimpleOperationContext,
  useCore,
  WebdaError
} from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { Repositories } from "@webda/models";
import * as assert from "assert";
import { IAMTest } from "../test/fixture.js";
import { IAMPolicy } from "./iampolicy.model.js";
import { IAMPolicyAttachment } from "./iampolicyattachment.model.js";

/** Rows kept by the database of the test, whatever the application */
const rows: any[] = [
  {
    name: "NoPing",
    statements: [{ effect: "deny", operations: ["Demo.Ping"] }]
  }
];

/** A store whose database, with a stored `deny`, can be down */
class RemoteStore extends MemoryStore {
  static down = false;

  /** @override */
  async init(): Promise<this> {
    if (RemoteStore.down) throw new Error("unable to open database file");
    await super.init();
    for (const row of rows) {
      if (!(await IAMPolicy.ref(row.name).exists())) await IAMPolicy.create(row);
    }
    return this;
  }

  /** @override */
  getRepository(model: any): any {
    const repository: any = super.getRepository(model);
    const iterate = repository.iterate;
    repository.iterate = (...args: any[]) => {
      if (RemoteStore.down) throw new Error("unable to open database file");
      return iterate.apply(repository, args);
    };
    return repository;
  }
}

/** An operation the stored policy refuses, and another one */
class DemoService extends Service {
  /** @override */
  resolve(): this {
    super.resolve();
    for (const id of ["Demo.Ping", "Demo.Allowed"]) {
      registerOperation(id, { service: this.getName(), method: "ping" } as any);
    }
    return this;
  }

  /** @returns the answer of the operation */
  async ping(): Promise<string> {
    return "pong";
  }
}

/** The stored policies when IAM or its store does not start */
@suite
class IAMStartupTest extends IAMTest {
  services: any = {};

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return { version: 4, parameters: { ignoreBeans: true }, services: this.services };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    const services = app.getCurrentConfiguration().services as any;
    const registry = services.Registry;
    await super.tweakApp(app);
    if (this.services.Registry) services.Registry = registry;
    app.addModda("WebdaTest/RemoteStore", RemoteStore as any);
    app.addModda("WebdaTest/DemoService", DemoService as any);
  }

  /** Each test starts its own application */
  async beforeAll(): Promise<void> {}

  /** The database answers by default */
  async beforeEach(): Promise<void> {
    RemoteStore.down = false;
  }

  /**
   * Start an application where everything is allowed but the stored `deny`
   * @param services - the services of the test
   * @param run - called with the started Core and the call of an operation
   */
  async launch(services: any, run: (core: any, call: (id: string) => Promise<any>) => Promise<void>): Promise<void> {
    this.services = {
      IAM: {
        type: "Webda/IAMService",
        reloadInterval: 0,
        reloadDelay: 0,
        policies: [{ name: "All", statements: [{ effect: "allow", operations: ["*"] }] }],
        attachments: { anonymous: ["All", "NoPing"] }
      },
      Demo: { type: "WebdaTest/DemoService" },
      ...services
    };
    // A process starts one application: nothing is registered by a previous one
    for (const model of [IAMPolicy, IAMPolicyAttachment]) Repositories.delete(model as any);
    await runWithInstanceStorage({}, async () => {
      const core: any = await this.buildWebda();
      core.retryDelay = 60000;
      try {
        await core.init();
        await run(core, async id => {
          const context = new SimpleOperationContext();
          await context.init();
          return callOperation(context, id);
        });
      } finally {
        await useCore().stop();
      }
    });
  }

  @test
  async theStoredDenyHoldsWhileItsStoreIsDown() {
    for (const services of [
      { Registry: { type: "WebdaTest/RemoteStore" } },
      { IAMStore: { type: "WebdaTest/RemoteStore", models: ["Webda/IAMPolicy", "Webda/IAMPolicyAttachment"] } }
    ]) {
      RemoteStore.down = true;
      await this.launch(services, async (core, call) => {
        await assert.rejects(() => call("Demo.Ping"), WebdaError.Forbidden);
        const failed = core.getFailedServices().critical;
        assert.ok(failed.includes(Object.keys(services)[0]) && failed.includes("IAM"), failed.join());
        await core.retryFailedServices();
        await assert.rejects(() => call("Demo.Ping"), WebdaError.Forbidden);
        RemoteStore.down = false;
        await core.retryFailedServices();
        assert.deepStrictEqual(core.getFailedServices().critical, []);
        // The policies are loaded: the refusal is the one of the stored statement
        const iam = core.getService("IAM");
        assert.deepStrictEqual(
          iam.storedPolicies.map((policy: any) => policy.name),
          ["NoPing"]
        );
        await call("Demo.Allowed");
        await assert.rejects(() => call("Demo.Ping"), WebdaError.Forbidden);
      });
    }
  }

  @test
  async policiesReloadedMeanwhileAreKept() {
    RemoteStore.down = true;
    await this.launch({ Registry: { type: "WebdaTest/RemoteStore" } }, async core => {
      const iam = core.getService("IAM");
      RemoteStore.down = false;
      await iam.reload();
      const engine = iam.engine;
      assert.ok(engine);
      await iam.retryInit();
      assert.strictEqual(iam.engine, engine);
    });
  }

  @test
  async anUnknownTypeStopsTheStart() {
    await assert.rejects(
      () => this.launch({ IAM: { type: "Webda/IAMServices" } }, async () => {}),
      /IAM \(Webda\/IAMServices\): unknown type/
    );
  }
}

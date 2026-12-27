import { suite, test } from "@webda/test";
import { runWithInstanceStorage, Service, WebdaError } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { IAMTest } from "../test/fixture.js";
import { IAMPolicy } from "./iampolicy.model.js";

/** Fills the store before IAM reads it */
class Seeder extends Service {
  static policies: any[] = [];

  /** @override */
  async init(): Promise<this> {
    await super.init();
    for (const policy of Seeder.policies) await IAMPolicy.create(policy);
    return this;
  }
}

/** A policy that names an operation must name one that exists */
@suite
class IAMOperationRulesTest extends IAMTest {
  iam: any = {};

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        IAMStore: { type: "Webda/MemoryStore", models: ["Webda/IAMPolicy", "Webda/IAMPolicyAttachment"] },
        DomainService: { type: "Webda/DomainService" },
        Seeder: { type: "WebdaTest/Seeder" },
        IAM: { type: "Webda/IAMService", reloadInterval: 0, reloadDelay: 0, ...this.iam }
      }
    };
  }

  /**
   * Expose the IAM models, as an application does with subclasses in its own namespace
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/Seeder", Seeder);
    const isFinalModel = app.isFinalModel.bind(app);
    app.isFinalModel = (model: string) => model.startsWith("Webda/IAM") || isFinalModel(model);
  }

  /**
   * Start an application of its own
   * @param iam - the parameters of the IAM service
   * @param stored - the policies found in the store
   * @param run - called with the started application
   * @returns the error that stopped the start, if any, and the warnings and errors on the policies
   */
  async start(iam: any, stored: any[] = [], run?: (service: any) => Promise<void>) {
    this.iam = iam;
    Seeder.policies = stored;
    const logs: string[] = [];
    const listener = (message: any) => {
      if (["WARN", "ERROR"].includes(message.log?.level)) {
        logs.push(`${message.log.level} ${message.log.args.join(" ")}`);
      }
    };
    useWorkerOutput().on("message", listener);
    let error: Error | undefined;
    try {
      await runWithInstanceStorage({}, async () => {
        const core: any = await this.buildWebda();
        try {
          await core.init();
          await run?.(core.getServices().IAM);
        } catch (err) {
          error = err as Error;
        } finally {
          await core.stop();
        }
      });
    } finally {
      useWorkerOutput().removeListener("message", listener);
      this.iam = {};
    }
    return { error, logs: logs.filter(l => l.includes(" names ")) };
  }

  @test
  async aDenyOrAScopeOnAnUnknownOperationStopsTheStart() {
    const { error } = await this.start({
      scope: ["IAMPolicy.Query", "IAMPolicies.*"],
      policies: [
        {
          name: "Readers",
          statements: [
            { sid: "nolist", effect: "deny", operations: ["IAMPolicy.Query"] },
            { effect: "allow", operations: ["Nope.*", "IAMPolicy.Get"] }
          ]
        }
      ]
    });
    assert.ok(error instanceof WebdaError.FatalInitError);
    assert.strictEqual(
      error.message,
      "Operation rules without effect:\n" +
        " - The scope of IAM names IAMPolicy.Query, which is not a registered operation: use IAMPolicies.Query\n" +
        " - The deny statement nolist of the IAM policy Readers names IAMPolicy.Query, which is not a registered " +
        "operation: use IAMPolicies.Query\n" +
        " - The allow statement 1 of the IAM policy Readers names Nope.*, which is not a registered operation"
    );
  }

  @test
  async theRightIdsStart() {
    const policies = [
      { name: "Readers", statements: [{ effect: "deny", operations: ["IAMPolicies.Query", "IAMPolicy.*", "*"] }] }
    ];
    assert.deepStrictEqual(await this.start({ policies }), { error: undefined, logs: [] });
  }

  @test
  async aStoredDenyStopsTheStartToo() {
    const deny = { name: "NoList", statements: [{ effect: "deny", operations: ["IAMPolicy.Query"] }] };
    const { error } = await this.start({}, [deny]);
    assert.match(
      error!.message,
      /The deny statement 0 of the stored IAM policy NoList names IAMPolicy\.Query, .*: use IAMPolicies\.Query$/
    );
    // An allow that names nothing leaves the operation refused
    const allow = { name: "List", statements: [{ effect: "allow", operations: ["IAMPolicy.Query"] }] };
    const allowed = await this.start({}, [allow]);
    assert.strictEqual(allowed.error, undefined);
    assert.deepStrictEqual(allowed.logs, [
      "WARN The allow statement 0 of the stored IAM policy List names IAMPolicy.Query, which is not a registered " +
        "operation: use IAMPolicies.Query"
    ]);
  }

  @test
  async aPolicyStoredLaterIsReported() {
    const { error, logs } = await this.start({}, [], async service => {
      await IAMPolicy.create({
        name: "NoList",
        statements: [{ effect: "deny", operations: ["IAMPolicy.Query"] }]
      } as any);
      await service.reload();
    });
    assert.strictEqual(error, undefined);
    assert.ok(logs.length > 0);
    assert.match(logs[0], /^ERROR The deny statement 0 of the stored IAM policy NoList names IAMPolicy\.Query/);
  }
}

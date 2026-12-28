import { suite, test } from "@webda/test";
import {
  callOperation,
  collectServiceCommands,
  Core,
  executeServiceCommand,
  runWithInstanceStorage,
  Service,
  SimpleOperationContext,
  useApplication,
  useCore,
  useInstanceStorage,
  WebdaError
} from "@webda/core";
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
    return this.launch(run);
  }

  /**
   * Start an application on the store of the test
   * @param run - called with the started application
   * @param options - the options of the Core
   * @returns the error that stopped the start, if any, and the warnings and errors on the policies
   */
  async launch(run?: (service: any) => Promise<void>, options?: any) {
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
        const built = await this.buildWebda();
        const core: any = options ? new Core(useInstanceStorage().application as any, options) : built;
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
        " - The allow statement 1 of the IAM policy Readers names Nope.*, which is not a registered operation" +
        "\nIf the module of an operation is absent on purpose, name the operation in parameters.optionalOperations"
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
  /** Allow the administrator of the tests to manage the policies */
  admin = {
    policies: [{ name: "Admin", statements: [{ effect: "allow", operations: ["*"] }] }],
    attachments: { anonymous: ["Admin"] }
  };

  /**
   * Call an operation as the administrator, through the authorizer
   * @param id - the operation
   * @param input - its input
   */
  async call(id: string, input: any): Promise<void> {
    const context = new SimpleOperationContext();
    context.setInput(Buffer.from(JSON.stringify(input)));
    if (id !== "IAMPolicy.Create") context.setParameters({ name: input.name });
    await context.init();
    await callOperation(context, id);
  }

  @test
  async theStatementsOfAServiceAreCheckedTogether() {
    // As an application whose GraphQL asked for IAMPolicy.Query
    const run = async (service: any) => {
      service.getCheckedOperations = () => [{ id: "IAMPolicies.Query", previousId: "IAMPolicy.Query" }];
    };
    const deny = (name: string, ...operations: string[]) => ({ name, statements: [{ effect: "deny", operations }] });
    const check = (error?: Error) =>
      error && /covers IAMPolicy\.Query, which is now IAMPolicies\.Query/.test(error.message);
    const start = async (stored: any[], policies: any[] = []) => {
      const { error } = await this.start({ policies }, stored, async service => {
        await run(service);
        (useCore() as any).checkOperationRules();
      });
      return check(error) === undefined ? error : "stopped";
    };
    assert.strictEqual(await start([deny("One", "IAMPolicy.*")]), "stopped");
    assert.strictEqual(await start([deny("One", "IAMPolicy.*"), deny("Two", "IAMPolicies.Query")]), undefined);
    assert.strictEqual(await start([deny("One", "IAMPolicies.Query")], [deny("Two", "IAMPolicy.*")]), undefined);
    // An allow restricts nothing
    const allow = { name: "Two", statements: [{ effect: "allow", operations: ["IAMPolicies.Query"] }] };
    assert.strictEqual(await start([deny("One", "IAMPolicy.*"), allow]), "stopped");
  }

  @test
  async aWriteThatWouldStopTheStartIsRefused() {
    const statements = (...operations: string[]) => [{ effect: "deny", operations }];
    const refused = async (promise: Promise<void>, message: RegExp) =>
      assert.rejects(promise, (err: any) => err instanceof WebdaError.BadRequest && message.test(err.message));
    const { error } = await this.start(this.admin, [], async service => {
      const unknown = /names IAMPolicy\.Query, which is not a registered operation: use IAMPolicies\.Query/;
      await refused(this.call("IAMPolicy.Create", { name: "P", statements: statements("IAMPolicy.Query") }), unknown);
      await this.call("IAMPolicy.Create", { name: "P", statements: statements("IAMPolicies.Query") });
      await refused(this.call("IAMPolicy.Update", { name: "P", statements: statements("IAMPolicy.Query") }), unknown);
      await refused(this.call("IAMPolicy.Patch", { name: "P", statements: statements("IAMPolicy.Query") }), unknown);
      assert.deepStrictEqual((await IAMPolicy.ref("P").get()).statements, statements("IAMPolicies.Query"));

      service.getCheckedOperations = () => [{ id: "IAMPolicies.Query", previousId: "IAMPolicy.Query" }];
      // Q leaves the list to P, which cannot leave any more
      await this.call("IAMPolicy.Create", { name: "Q", statements: statements("IAMPolicy.Get*", "IAMPolicy.*") });
      const covers = /statement 0 of the stored IAM policy Q covers IAMPolicy\.Query/;
      await refused(this.call("IAMPolicy.Delete", { name: "P" }), covers);
      await refused(this.call("IAMPolicy.Patch", { name: "P", statements: statements("IAMPolicy.Get") }), covers);
      await this.call("IAMPolicy.Patch", { name: "P", description: "kept" });
      await this.call("IAMPolicy.Delete", { name: "Q" });
      await this.call("IAMPolicy.Delete", { name: "P" });

      // What the write does not cause does not block it, even an invalid policy
      await IAMPolicy.create({ name: "Old", statements: statements("IAMPolicy.Query") } as any);
      await IAMPolicy.create({ name: "Invalid", statements: [{ effect: "deny" }] } as any);
      await this.call("IAMPolicy.Create", { name: "New", statements: statements("IAMPolicies.Query") });
      await refused(this.call("IAMPolicy.Update", { name: "Old", statements: statements("IAMPolicy.Query") }), unknown);
      await this.call("IAMPolicy.Delete", { name: "Old" });
    });
    assert.strictEqual(error, undefined);
  }

  /** The ids that the service asks for, as GraphQL does */
  checked: any[] = [];

  /**
   * Run `webda iam repair-policies` on the stored policies
   * @param stored - the policies found in the store
   * @param calls - the arguments of each run
   * @returns the results of the runs, exit code or message, and the policies stored in the end
   */
  async repair(stored: any[], ...calls: any[]) {
    Seeder.policies = stored;
    const results: any[] = [];
    let policies: any[] = [];
    const { checked } = this;
    this.checked = [];
    const { error } = await this.launch(
      async service => {
        service.getCheckedOperations = () => checked;
        const name = "iam repair-policies";
        const info = collectServiceCommands(useApplication() as any)[name];
        assert.deepStrictEqual(info.phases, ["repair"]);
        for (const args of calls) {
          results.push(
            await executeServiceCommand(name, info, args, useCore().getServices() as any).catch(err => err.message)
          );
        }
        policies = [];
        for (const { name } of stored) policies.push((await IAMPolicy.ref(name).get()).statements);
      },
      { repair: true }
    );
    assert.strictEqual(error, undefined);
    return { results, policies };
  }

  @test
  async theCommandRepairsAStoreThatStopsTheStart() {
    const deny = (...operations: string[]) => ({ effect: "deny", operations });
    const stored = () => [
      { name: "List", statements: [deny("IAMPolicy.Query", "IAMPolicies.Query"), deny("Gone.Run")] },
      { name: "Other", statements: [deny("IAMPolicy.Get")] }
    ];
    assert.ok((await this.start({}, stored())).error instanceof WebdaError.FatalInitError);
    const policy = "List";
    const apply = true;
    const usage = "Use --policy <name> --from <id> with --to <ids> or --remove";
    const { results, policies } = await this.repair(
      stored(),
      {},
      { policy, apply },
      { from: "Gone.Run", remove: true, apply },
      { policy, from: "IAMPolicy.Query", apply },
      { to: "IAMPolicies.Query", apply },
      { apply },
      { policy: "Unknown", from: "Gone.Run", remove: true, apply },
      { policy: "Other", from: "Gone.Run", remove: true, apply },
      { policy, from: "IAMPolicies.Query", remove: true, apply },
      { policy, from: "IAMPolicy.Query", to: "IAMPolicies.Query, Gone.Run", apply },
      { policy, from: "IAMPolicy.Query", to: "IAMPolicies.Query, IAMPolicy.Get", apply },
      { policy, from: "Gone.Run", remove: true, apply },
      {}
    );
    assert.deepStrictEqual(results, [
      1,
      usage,
      usage,
      usage,
      usage,
      usage,
      "Gone.Run is not reported as wrong in a stored policy Unknown",
      "Gone.Run is not reported as wrong in a stored policy Other",
      "IAMPolicies.Query is not reported as wrong in a stored policy List",
      "Gone.Run names no operation",
      // The other id is left, then nothing
      1,
      0,
      0
    ]);
    assert.deepStrictEqual(policies, [[deny("IAMPolicies.Query", "IAMPolicy.Get")], [deny("IAMPolicy.Get")]]);
    const repaired = [{ name: "List", statements: policies[0] }];
    assert.strictEqual((await this.start({}, repaired)).error, undefined);
  }

  @test
  async theCommandOnlyChangesWhatIsReported() {
    const deny = (...operations: string[]) => ({ effect: "deny", operations });
    const allow = (...operations: string[]) => ({ effect: "allow", operations });
    const policy = "P";
    const apply = true;
    // Nothing is written without --apply
    const query = [deny("IAMPolicy.Query"), allow("IAMPolicy.Query", "IAMPolicy.Get")];
    const printed = await this.repair([{ name: policy, statements: query }], {
      policy,
      from: "IAMPolicy.Query",
      to: "IAMPolicies.Query"
    });
    assert.deepStrictEqual(printed, { results: [1], policies: [query] });
    // An id that is right cannot be changed, in any statement
    const right = await this.repair([{ name: policy, statements: [deny("IAMPolicies.*"), allow("IAMPolicies.*")] }], {
      policy,
      from: "IAMPolicies.*",
      to: "*",
      apply
    });
    assert.deepStrictEqual(right, {
      results: ["IAMPolicies.* is not reported as wrong in a stored policy P"],
      policies: [[deny("IAMPolicies.*"), allow("IAMPolicies.*")]]
    });
    // An allow only follows the operation: the deny takes more, and leaves nothing
    const wider = await this.repair(
      [{ name: policy, statements: query }],
      { policy, from: "IAMPolicy.Query", to: "IAMPolicy.Get", apply },
      { policy, from: "IAMPolicy.Query", to: "IAMPolicies.*", apply },
      { policy, from: "IAMPolicy.Query", to: "IAMPolicies.Query", apply }
    );
    assert.deepStrictEqual(wider.results, [
      "The deny statement 0 of the stored IAM policy P would leave IAMPolicies.Query: name it in --to",
      0,
      0
    ]);
    assert.deepStrictEqual(wider.policies, [[deny("IAMPolicies.*"), allow("IAMPolicies.Query", "IAMPolicy.Get")]]);
  }

  @test
  async theCommandKeepsADenyWhoseNewIdIsKnown() {
    const deny = (...operations: string[]) => ({ effect: "deny", operations });
    const remove = { policy: "P", from: "IAMPolicy.Query", remove: true, apply: true };
    const { results, policies } = await this.repair([{ name: "P", statements: [deny("IAMPolicy.Query")] }], remove, {
      ...remove,
      apply: false
    });
    const refused =
      "The deny statement 0 of the stored IAM policy P would leave IAMPolicies.Query: name it in --to, not --remove";
    assert.deepStrictEqual(results, [refused, refused]);
    assert.deepStrictEqual(policies, [[deny("IAMPolicy.Query")]]);
    // Nothing is left open when the statement already names the new id, nor by an allow
    const covered = [deny("IAMPolicy.Query", "IAMPolicies.*"), { effect: "allow", operations: ["IAMPolicy.Query"] }];
    assert.deepStrictEqual(await this.repair([{ name: "P", statements: covered }], remove), {
      results: [0],
      policies: [[deny("IAMPolicies.*")]]
    });
  }

  @test
  async theCommandReadsThePolicyAgain() {
    const deny = (...operations: string[]) => ({ effect: "deny", operations });
    Seeder.policies = [{ name: "P", statements: [deny("Gone.Run")] }];
    const logs: string[] = [];
    const { error } = await this.launch(
      async service => {
        service.log = (level: string, message: string) => level === "WARN" && logs.push(message);
        // Written by another instance since the start of the command
        await IAMPolicy.ref("P").patch({ statements: [deny("Gone.Run"), deny("IAMPolicies.*")] } as any);
        assert.strictEqual(await service.repairPolicies("P", "Gone.Run", undefined, true, true), 0);
        assert.deepStrictEqual((await IAMPolicy.ref("P").get()).statements, [deny("IAMPolicies.*")]);
      },
      { repair: true }
    );
    assert.strictEqual(error, undefined);
    // The operation may be the one of another application
    assert.strictEqual(logs.length, 1);
    assert.match(
      logs[0],
      /statement 0 of the stored IAM policy P no longer refuses Gone\.Run: .* another one that shares/
    );
  }

  @test
  async theCommandCompletesADenyOnly() {
    const deny = (...operations: string[]) => ({ effect: "deny", operations });
    const statements = [deny("IAMPolicy.*"), { effect: "allow", operations: ["IAMPolicy.*"] }];
    this.checked = [{ id: "IAMPolicies.Query", previousId: "IAMPolicy.Query" }];
    const correct = { policy: "P", from: "IAMPolicy.*", apply: true };
    const { results, policies } = await this.repair(
      [{ name: "P", statements }],
      {},
      { ...correct, to: "IAMPolicies.Query" },
      { ...correct, to: "IAMPolicy.*" },
      { ...correct, remove: true },
      { ...correct, to: "IAMPolicy.*,IAMPolicies.Query" }
    );
    assert.strictEqual(results[0], 1);
    assert.match(results[1], /would leave IAMPolicy\.\w+, .*: name it in --to$/);
    assert.match(results[2], /would leave IAMPolicies\.Query: name it in --to$/);
    assert.match(results[3], /^IAMPolicy\.\* names operations, it cannot be removed: IAMPolicy\./);
    assert.strictEqual(results[4], 0);
    assert.deepStrictEqual(policies, [[deny("IAMPolicy.*", "IAMPolicies.Query"), statements[1]]]);
  }
}

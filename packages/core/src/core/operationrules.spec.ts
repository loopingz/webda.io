import { suite, test } from "@webda/test";
import { useWorkerOutput } from "@webda/workout";
import { globMatch } from "@webda/utils";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/application.js";
import { TestApplication } from "../test/objects.js";
import { FatalInitError } from "../errors/errors.js";
import { Service } from "../services/service.js";
import { registerOperationFeatureFlag } from "../services/featureflags.js";
import { getScopeRule } from "../session/scope.js";
import { CoreModel } from "../models/coremodel.model.js";
import { createCoreForCommand, selectPhase } from "../bin/cli-phase.js";
import type { Core } from "./core.js";
import type { CheckedOperation, OperationRule } from "./operationrules.js";
import { registerOperation } from "./operations.js";
import { runWithInstanceStorage, useInstanceStorage } from "./instancestorage.js";

/** A service with rules, that asks for an operation of its own under a new id */
class Guard extends Service {
  static rules: OperationRule[] = [];

  /** @override */
  getOperationRules(): OperationRule[] {
    return Guard.rules;
  }

  /** @override */
  getCheckedOperations(): CheckedOperation[] {
    return [
      { id: "Virtual.Read" },
      { id: "Notes.Read", previousId: "Note.Read" },
      { id: "Same.Op", previousId: "Same.Op" }
    ];
  }
}

/** A model served as Task.Get and Tasks.Query */
class RuleTask extends CoreModel {
  /** @returns true, anybody can use it */
  static canAct(): boolean {
    return true;
  }
}
RuleTask.registerSerializer(true, "OperationRulesTask");

/** A rule that names an operation must name one that exists */
@suite
class OperationRulesTest extends WebdaApplicationTest {
  services: any = {};
  parameters: any = {};
  create?: (app: any) => Core;

  /** @override */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    this.parameters = {};
    this.create = undefined;
  }

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true, ...this.parameters },
      services: {
        Store: { type: "Webda/MemoryStore", models: ["WebdaDemo/Task"] },
        DomainService: { type: "Webda/DomainService" },
        Guard: { type: "WebdaTest/Guard" },
        ...this.services
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/Guard", Guard);
    const schema: any = { type: "object", properties: { uuid: { type: "string" } } };
    app.addModel("WebdaDemo/Task", RuleTask, {
      Identifier: "WebdaDemo/Task",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: schema, Output: schema, Stored: schema },
      Actions: {},
      Import: "",
      Plural: "Tasks",
      Reflection: {}
    } as any);
  }

  /**
   * Start an application of its own
   * @param services - the services to add to the configuration
   * @param rules - the rules of the Guard service
   * @param run - called with the started application
   * @returns the error that stopped the start, if any, and the warnings and errors logged
   */
  async start(services: any, rules: OperationRule[] = [], run?: (core: Core) => void | Promise<void>) {
    this.services = services;
    Guard.rules = rules;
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
        const core = this.create?.(useInstanceStorage().application) ?? built;
        try {
          await core.init();
          await run?.(core);
        } catch (err) {
          error = err as Error;
        } finally {
          await core.stop();
        }
      });
    } finally {
      useWorkerOutput().removeListener("message", listener);
      Guard.rules = [];
      this.services = {};
    }
    return { error, logs: logs.filter(l => l.includes(" names ") || l.includes(" covers ")) };
  }

  @test
  async aFeatureFlagOnAnUnknownOperationStopsTheStart() {
    const flags = (operations: any) => ({
      Flags: { type: "Webda/FeatureFlags", flags: { beta: false }, operations }
    });
    const { error } = await this.start(flags({ "Task.Query": "beta", "Tasks.Get": "beta", "Nope.Run": "other" }));
    assert.ok(error instanceof FatalInitError);
    assert.strictEqual(
      error.message,
      "Operation rules without effect:\n" +
        " - The feature flag beta names Task.Query, which is not a registered operation: use Tasks.Query\n" +
        " - The feature flag beta names Tasks.Get, which is not a registered operation: use Task.Get\n" +
        " - The feature flag other names Nope.Run, which is not a registered operation" +
        "\nIf the module of an operation is absent on purpose, name the operation in parameters.optionalOperations"
    );
    const right = await this.start(flags({ "Tasks.Query": "beta", "Task.*": "beta", "*": "all", "Virtual.Read": "v" }));
    assert.deepStrictEqual(right, { error: undefined, logs: [] });
  }

  @test
  async aRuleMustFollowAnOperationThatChangedId() {
    const rule = { name: "The rule", matches: globMatch, restricts: "the rules" };
    const { error } = await this.start({}, [{ ...rule, patterns: ["*e.Read", "Task.*"] }]);
    assert.strictEqual(
      error?.message,
      "Operation rules without effect:\n - The rule names *e.Read, which is not a registered operation: use Notes.Read"
    );
    // It still names an operation, but not that one any more
    const partial = await this.start({}, [{ ...rule, patterns: ["*e.*"] }]);
    assert.strictEqual(
      partial.error?.message,
      "Operation rules without effect:\n" +
        " - The rule covers Note.Read, which is now Notes.Read: add Notes.Read, or name each operation it covers"
    );
    for (const patterns of [["Notes.Read"], ["*e.*", "Notes.*"], ["Task.Get", "Same.Op"], ["*"], []]) {
      assert.deepStrictEqual(await this.start({}, [{ ...rule, patterns }]), { error: undefined, logs: [] });
    }
  }

  @test
  async theRulesThatRestrictTogetherAreCheckedTogether() {
    const rule = { name: "The rule", matches: globMatch, restricts: "the rules", patterns: ["*e.*"] };
    const other = { ...rule, name: "The other", patterns: ["Notes.*"] };
    const together = await this.start({}, [rule, other]);
    assert.strictEqual(together.error, undefined);
    assert.deepStrictEqual(together.logs, [
      "WARN The rule covers Note.Read, which is now Notes.Read and only named by another rule: The other"
    ]);
    const apart = await this.start({}, [rule, { ...other, restricts: "others" }]);
    assert.match(apart.error!.message, /The rule covers Note\.Read, which is now Notes\.Read: add Notes\.Read/);
    // Each flag is a rule
    const flags = { Flags: { type: "Webda/FeatureFlags", operations: { "Task.*": "beta", "Tasks.Query": "other" } } };
    assert.strictEqual((await this.start(flags)).error, undefined);
  }

  @test
  async anExclusionThatLeavesAnOperationOfTheModel() {
    const start = (...operations: string[]) => this.start({ Rest: { type: "Webda/OperationsTransport", operations } });
    const message = "WARN The operations of Rest (exclusion) names Task.*, which leaves Tasks.Query of the same model";
    assert.deepStrictEqual(await start("*", "!Task.*"), { error: undefined, logs: [`${message}: name it too`] });
    const items = await start("!Tasks.*");
    assert.strictEqual(items.logs.length, 1);
    assert.match(items.logs[0], /names Tasks\.\*, which leaves .*Task\.Get.* of the same model: name it too$/);
    for (const operations of [
      ["*", "!Task.*", "!Tasks.*"],
      ["*", "!Task.Get"],
      ["*", "!*"],
      ["Virtual.Read", "!Task.*"]
    ]) {
      assert.deepStrictEqual(await start(...operations), { error: undefined, logs: [] }, operations.join());
    }
    // Served on purpose
    assert.deepStrictEqual((await start("*", "Tasks.Query", "!Task.*")).logs, []);
  }

  @test
  async theOperationsOfAnAbsentModule() {
    const rule = { name: "The rule", matches: globMatch, restricts: "the rules" };
    const regexp = { name: "The regexp", matches: (id: string, p: string) => new RegExp(p).test(id) };
    this.parameters = { optionalOperations: ["Mailer.*", "Task.*", "Same.Op"] };
    const absent = await this.start({}, [
      { ...rule, patterns: ["Mailer.Send"] },
      { ...regexp, patterns: ["^Mailer\\.Send$"] }
    ]);
    assert.strictEqual(absent.error, undefined);
    assert.deepStrictEqual(absent.logs, [
      "WARN The rule names Mailer.Send, which is not a registered operation",
      "WARN The regexp names ^Mailer\\.Send$, which is not a registered operation"
    ]);
    // The module is there, the rule has another name, or the id changed
    for (const pattern of ["Task.Typo", "Mailr.Send", "Mailer", "Task.Query"]) {
      const { error } = await this.start({}, [{ ...rule, patterns: [pattern] }]);
      assert.ok(error instanceof FatalInitError, pattern);
    }
  }

  @test
  async theDryRunNamesOperations() {
    this.parameters = { dryRun: { enforce: ["Task.Remove"], exclude: ["Task.Remove"] } };
    const wrong = await this.start({});
    assert.match(wrong.error!.message, /The dryRun\.enforce parameter names Task\.Remove, which is not a registered/);
    assert.deepStrictEqual(wrong.logs, [
      "WARN The dryRun.exclude parameter names Task.Remove, which is not a registered operation"
    ]);
    this.parameters = { dryRun: { enforce: ["Task.Del*"] } };
    assert.deepStrictEqual(await this.start({}), { error: undefined, logs: [] });
  }

  @test
  async aRepairCommandStarts() {
    const phases = (...values: any[]) => ({ phases: values });
    const names = "The rule names Nope.Run, which is not a registered operation";
    const rule = { name: "The rule", matches: globMatch, patterns: ["Nope.Run"] };
    this.create = app => createCoreForCommand(app, phases("repair"));
    const repair = await this.start({}, [rule]);
    assert.strictEqual(repair.error, undefined);
    assert.ok(repair.logs.length === 1 && repair.logs[0].startsWith(`ERROR ${names}`));
    this.create = app => createCoreForCommand(app, phases("initialized"));
    assert.ok((await this.start({}, [rule])).error instanceof FatalInitError);
    assert.strictEqual(selectPhase(["repair", "repair"]), "repair");
    assert.throws(() => selectPhase(["repair", undefined]), /inconsistent phases/);
  }

  @test
  async theListsOfTheTransports() {
    const transport = (operations: string[]) => ({ Rest: { type: "Webda/OperationsTransport", operations } });
    const excluded = await this.start(transport(["*", "!Task.Query"]));
    assert.match(
      excluded.error!.message,
      /The operations of Rest \(exclusion\) names Task\.Query, which is not a registered operation: use Tasks\.Query$/
    );
    // An inclusion opens nothing, and can wait for its operation
    const included = await this.start(transport(["Task.Get", "Later.*"]));
    assert.strictEqual(included.error, undefined);
    assert.deepStrictEqual(included.logs, [
      "WARN The operations of Rest names Later.*, which is not a registered operation"
    ]);
    const audit = await this.start({ Audit: { type: "Webda/AuditService", operations: ["Task.*", "!Task.Query"] } });
    assert.match(audit.error!.message, /The operations of Audit names Task\.Query, .*: use Tasks\.Query$/);
  }

  @test
  async aScopeOfTheConfigurationIsAWarning() {
    const { error, logs } = await this.start({}, [
      getScopeRule("The scope", ["Task.Query", "Task.*", "offline_access"])
    ]);
    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(logs, [
      "WARN The scope names Task.Query, which is not a registered operation: use Tasks.Query"
    ]);
  }

  @test
  async theCodeOfTheApplicationIsCheckedToo() {
    const { error } = await this.start({}, [], async () => {
      registerOperationFeatureFlag("Later.Run", "code");
      const core: any = useInstanceStorage().core;
      assert.throws(() => core.checkOperationRules(), /The feature flag code names Later\.Run/);
      registerOperation("Later.Run", { service: "Guard", method: "getName", input: "void", output: "void" } as any);
      core.checkOperationRules();
    });
    assert.strictEqual(error, undefined);
  }

  @test
  async aNewConfigurationIsReported() {
    const { error, logs } = await this.start(
      { Flags: { type: "Webda/FeatureFlags", operations: { "Task.Get": "beta" } } },
      [],
      async core => {
        Guard.rules = [getScopeRule("The scope", ["Nope.*"])];
        await (core as any).updateConfiguration({ services: { Flags: { operations: { "Task.Query": "beta" } } } });
      }
    );
    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(logs, [
      "ERROR The feature flag beta names Task.Query, which is not a registered operation: use Tasks.Query",
      "WARN The scope names Nope.*, which is not a registered operation"
    ]);
  }
}

import { suite, test } from "@webda/test";
import { CoreModel, runWithInstanceStorage } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { GraphQLService } from "./graphql.service.js";

/** A model whose class has not the name of its identifier */
class RuleMemoModel extends CoreModel {}
RuleMemoModel.registerSerializer(true, "GraphQLRulesMemo");

/** The rules on the ids GraphQL used to check must not be left without effect */
@suite
class GraphQLOperationRulesTest extends WebdaApplicationTest {
  services: any = {};
  naming = "mixed";

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService", operationNaming: this.naming },
        GraphQL: { type: "Webda/GraphQLService", models: ["WebdaDemo/Memo"] },
        ...this.services
      }
    };
  }

  /**
   * Register the model of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService);
    const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
    app.getSchemas()["WebdaDemo/Memo"] = schema;
    app.addModel("WebdaDemo/Memo", RuleMemoModel, {
      Identifier: "WebdaDemo/Memo",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: schema },
      Actions: {},
      Import: "",
      Plural: "Memos",
      Reflection: {}
    } as any);
  }

  /**
   * Start an application of its own
   * @param operations - the operations of the feature flag `beta`
   * @param services - other services of the configuration
   * @returns the message of the error that stopped the start, if any
   */
  async start(operations: string[], services: any = {}): Promise<string | undefined> {
    this.services = {
      Flags: { type: "Webda/FeatureFlags", operations: Object.fromEntries(operations.map(o => [o, "beta"])) },
      ...services
    };
    return runWithInstanceStorage({}, async () => {
      const core = await this.buildWebda();
      try {
        await core.init();
        return undefined;
      } catch (err) {
        return (err as Error).message;
      } finally {
        await core.stop();
      }
    });
  }

  @test
  async aFlagLeftOnTheOldIdStopsTheStart() {
    const prefix = "Operation rules without effect:\n - The feature flag beta ";
    assert.strictEqual(
      await this.start(["Memo.Query"]),
      `${prefix}names Memo.Query, which is not a registered operation: use Memos.Query`
    );
    assert.strictEqual(
      await this.start(["RuleMemoModel.Get"]),
      `${prefix}names RuleMemoModel.Get, which is not a registered operation: use Memo.Get`
    );
    for (const operations of [["Memos.Query"], ["Memo.*", "Memos.*"], ["Auth.Me"], ["*"]]) {
      assert.strictEqual(await this.start(operations), undefined);
    }
  }

  @test
  async aGroupThatLostTheListStopsTheStart() {
    // The class is named like its model, as usual
    const name = Object.getOwnPropertyDescriptor(RuleMemoModel, "name")!;
    Object.defineProperty(RuleMemoModel, "name", { ...name, value: "Memo" });
    try {
      assert.strictEqual(
        await this.start(["Memo.*"]),
        "Operation rules without effect:\n - The feature flag beta covers Memo.Query, which is now Memos.Query: " +
          "add Memos.Query, or name each operation it covers"
      );
      assert.strictEqual(await this.start(["Memo.*", "Memos.Query"]), undefined);
      assert.strictEqual(await this.start(["Memo.Get", "Memo.Create"]), undefined);
      this.naming = "singular";
      assert.strictEqual(await this.start(["Memo.*"]), undefined);
    } finally {
      this.naming = "mixed";
      Object.defineProperty(RuleMemoModel, "name", name);
    }
  }

  @test
  async anUnknownExclusionStopsTheStart() {
    const GraphQL = { type: "Webda/GraphQLService", models: ["WebdaDemo/Memo"], exposeMe: false };
    assert.match(
      (await this.start(["Auth.Me"], { GraphQL: { ...GraphQL, exposeOperations: ["*", "!Memo.Query"] } }))!,
      /The feature flag beta names Auth\.Me.*\n - The exposeOperations of GraphQL \(exclusion\) names Memo\.Query, .*: use Memos\.Query\nIf the module/
    );
  }
  @test
  async theListsThatServeMoreThanTheyNameAreReported() {
    const logs: string[] = [];
    const listener = (message: any) => {
      const line = String(message.log?.args?.join(" "));
      if (message.log?.level === "WARN" && line.includes("exposeOperations"))
        logs.push(line.replace(/^\[GraphQL\] /, ""));
    };
    const start = async (...exposeOperations: string[]) => {
      logs.length = 0;
      const GraphQL = { type: "Webda/GraphQLService", models: ["WebdaDemo/Memo"], exposeOperations };
      assert.strictEqual(await this.start([], { GraphQL }), undefined);
      return [...logs];
    };
    const included = (pattern: string) =>
      `exposeOperations includes ${pattern}, but the inclusions do not select the operations of the models: the others ` +
      "are served too. Choose the models with `models`, or exclude operations";
    useWorkerOutput().on("message", listener);
    try {
      assert.deepStrictEqual(await start("Memos.Query", "Memo.*"), [included("Memos.Query"), included("Memo.*")]);
      assert.deepStrictEqual(await start("*", "!Memo.*"), [
        "The exposeOperations of GraphQL (exclusion) names Memo.*, which leaves Memos.Query of the same model: name it too"
      ]);
      for (const list of [["*"], [], ["*", "!Memo.*", "!Memos.Query"], ["!Memo.Get"]]) {
        assert.deepStrictEqual(await start(...list), [], list.join());
      }
    } finally {
      useWorkerOutput().removeListener("message", listener);
    }
  }
}

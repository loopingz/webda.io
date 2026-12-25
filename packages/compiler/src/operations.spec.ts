import { suite, test } from "@webda/test";
import * as assert from "assert";
import { generateOperations } from "./operations.js";
import { WebdaModule } from "./definition.js";

@suite
class OperationsTest {
  @test
  carriesFeatureFlagsOfModelAndBehaviorActions() {
    const mod = {
      models: {
        "App/Task": {
          Relations: { behaviors: [{ attribute: "approval", behavior: "App/Approval" }] },
          Actions: { archive: { featureFlag: "archive-v2" }, export: { global: true, featureFlag: true }, plain: {} }
        }
      },
      behaviors: { "App/Approval": { Actions: { set: { featureFlag: "approvals" }, clear: {} } } },
      schemas: {}
    } as any as WebdaModule;
    const result = generateOperations(mod);
    assert.strictEqual(result.operations["Task.Archive"].featureFlag, "archive-v2");
    assert.strictEqual(result.operations["Task.Export"].featureFlag, true);
    assert.strictEqual(result.operations["Task.Plain"].featureFlag, undefined);
    assert.strictEqual(result.operations["Task.Approval.Set"].featureFlag, "approvals");
    assert.strictEqual(result.operations["Task.Approval.Clear"].featureFlag, undefined);
  }

  @test
  carriesTheAccessRules() {
    const schemas = Object.fromEntries(
      ["guarded", "internal", "open", "dynamic"].map(method => [`TaskService.${method}.input`, { type: "object" }])
    );
    const operations = {
      guarded: { permission: "role = 'admin'", maxMfaAge: "10m", featureFlag: true, rest: false, grpc: false },
      internal: { hidden: true },
      open: {},
      dynamic: { hidden: true, unreadable: ["permission"] }
    };
    /**
     * Rules exported for the operations of the service
     * @param beans - the beans of the application
     * @returns the operations without their id and schemas, by id
     */
    const rulesOf = (beans: any) =>
      Object.fromEntries(
        Object.values(generateOperations({ beans, moddas: { "Lib/Other": {} }, schemas } as any).operations).map(
          ({ id, input: _input, output: _output, ...rules }) => [id, rules]
        )
      );
    // Nobody but the system: the application loading the export cannot tell who may call the operation
    const closed = { hidden: true, permission: "FALSE" };
    assert.deepStrictEqual(rulesOf({ "App/TaskService": { operations } }), {
      "TaskService.Guarded": operations.guarded,
      "TaskService.Internal": operations.internal,
      "TaskService.Open": {},
      "TaskService.Dynamic": closed
    });
    const unknown = {
      "TaskService.Guarded": closed,
      "TaskService.Internal": closed,
      "TaskService.Open": closed,
      "TaskService.Dynamic": closed
    };
    assert.deepStrictEqual(rulesOf({ "App/TaskService": {} }), unknown, "module built before the rules were recorded");
    // Two services of the same class name share their operation ids
    const shared = (lib: any) => rulesOf({ "App/TaskService": { operations }, "Lib/TaskService": lib });
    assert.deepStrictEqual(shared({ operations }), unknown, "both have the operations");
    assert.deepStrictEqual(shared({}), unknown, "the operations of one are unknown");
    assert.deepStrictEqual(shared({ operations: {} }), rulesOf({ "App/TaskService": { operations } }));
    // Not a rule: a member every object has
    assert.deepStrictEqual(
      generateOperations({
        beans: { "App/TaskService": { operations: {} } },
        schemas: { "TaskService.toString.input": { type: "object" } }
      } as any).operations["TaskService.ToString"].permission,
      "FALSE"
    );
  }

  @test
  carriesTheVersionOfTheFormat() {
    // The one `AsyncJobService` of `@webda/async` trusts
    assert.strictEqual(generateOperations({} as any).format, 2);
  }

  @test
  carriesTheAccessRulesOfModelAndBehaviorActions() {
    const { operations } = generateOperations({
      models: {
        "App/Task": {
          Relations: { behaviors: [{ attribute: "approval", behavior: "App/Approval" }] },
          ActionsAccess: true,
          Actions: { archive: { maxMfaAge: 600, permission: "role = 'hr'", rest: false }, plain: {} }
        }
      },
      behaviors: {
        "App/Approval": { ActionsAccess: true, Actions: { set: { maxMfaAge: "10m", hidden: true, grpc: false } } }
      },
      schemas: {}
    } as any);
    assert.strictEqual(operations["Task.Archive"].maxMfaAge, 600);
    assert.strictEqual(operations["Task.Archive"].permission, "role = 'hr'");
    assert.strictEqual(operations["Task.Archive"].rest, false);
    assert.strictEqual(operations["Task.Approval.Set"].maxMfaAge, "10m");
    assert.strictEqual(operations["Task.Approval.Set"].hidden, true);
    assert.strictEqual(operations["Task.Approval.Set"].grpc, false);
    assert.deepStrictEqual(Object.keys(operations["Task.Plain"]).sort(), ["id", "input", "output", "rest"]);
  }

  @test
  leavesOutWhatRestrictKeepsOutOfTheDomain() {
    const Actions = {
      create: {},
      update: {},
      get: {},
      query: { global: true },
      archive: {},
      plain: {}
    };
    const Relations = { behaviors: [{ attribute: "approval", behavior: "App/Approval" }] };
    const idsOf = (Restrict: any, parent?: any, RestrictReplace?: any) =>
      Object.keys(
        generateOperations({
          models: {
            ...(parent ? { "Lib/Base": { Restrict: parent, Relations: {}, Actions: {} } } : {}),
            "App/Task": { Relations, Actions, Restrict, RestrictReplace, Ancestors: ["Lib/Base", "Lib/Unknown"] }
          },
          behaviors: { "App/Approval": { Actions: { set: {}, clear: {} } } },
          schemas: {}
        } as any as WebdaModule).operations
      ).sort();
    const all = idsOf(undefined);
    assert.deepStrictEqual(all, [
      "Task.Approval.Clear",
      "Task.Approval.Set",
      "Task.Archive",
      "Task.Create",
      "Task.Get",
      "Task.Patch",
      "Task.Plain",
      "Task.Update",
      "Tasks.Query"
    ]);
    const without = (...ids: string[]) => all.filter(id => !ids.includes(id));
    assert.deepStrictEqual(idsOf(true), []);
    assert.deepStrictEqual(idsOf(["update"]), without("Task.Update"));
    assert.deepStrictEqual(idsOf(["patch"]), without("Task.Patch"));
    assert.deepStrictEqual(
      idsOf(["create", "query", "archive", "approval.set"]),
      without("Task.Create", "Tasks.Query", "Task.Archive", "Task.Approval.Set")
    );
    // What a dependency declares on an ancestor
    assert.deepStrictEqual(idsOf(["create"], ["get"]), without("Task.Create", "Task.Get"));
    assert.deepStrictEqual(idsOf(["create"], true), []);
    // Replaced: the ancestors no longer count
    assert.deepStrictEqual(idsOf(["create"], ["get"], true), without("Task.Create"));
    assert.deepStrictEqual(idsOf(["create"], true, true), without("Task.Create"));
    // A value the compiler never writes discards nothing
    for (const replace of ["true", 1, {}]) assert.deepStrictEqual(idsOf(["create"], true, replace), []);
    assert.deepStrictEqual(idsOf([], true, true), []);
    assert.deepStrictEqual(idsOf(undefined, true, true), []);
    assert.deepStrictEqual(idsOf(true, ["get"], true), []);
    // Replaced by an ancestor, below a restricted class
    const belowReplacement = (Restrict?: string[], RestrictReplace: any = true) =>
      Object.keys(
        generateOperations({
          models: {
            "Lib/Base": { Restrict: true, Relations: {}, Actions: {} },
            "Lib/Open": {
              Restrict: ["delete", "get"],
              RestrictReplace,
              Relations: {},
              Actions: {},
              Ancestors: ["Lib/Base"]
            },
            "App/Task": { Relations, Actions, Restrict, Ancestors: ["Lib/Open", "Lib/Base"] }
          },
          behaviors: { "App/Approval": { Actions: { set: {}, clear: {} } } },
          schemas: {}
        } as any as WebdaModule).operations
      )
        .filter(id => /^Tasks?\./.test(id))
        .sort();
    assert.deepStrictEqual(belowReplacement(), without("Task.Get"));
    assert.deepStrictEqual(belowReplacement(["create"]), without("Task.Get", "Task.Create"));
    assert.deepStrictEqual(belowReplacement(undefined, false), []);
  }

  @test
  closesTheActionsOfAModuleWithoutTheirAccessOptions() {
    const model = (rest: any) => ({
      Relations: { behaviors: [{ attribute: "approval", behavior: "App/Approval" }] },
      Actions: { create: {}, archive: {}, dropped: {} },
      Restrict: ["dropped"],
      ...rest
    });
    const run = (modelRest: any, behaviors: any) =>
      generateOperations({ models: { "App/Task": model(modelRest) }, behaviors, schemas: {} } as any).operations as any;
    const closed = (operation: any) => operation.hidden === true && operation.permission === "FALSE";
    const recorded = { "App/Approval": { ActionsAccess: true, Actions: { set: {} } } };

    let operations = run({}, { "App/Approval": { Actions: { set: {} } } });
    assert.deepStrictEqual(Object.keys(operations).sort(), ["Task.Approval.Set", "Task.Archive", "Task.Create"]);
    assert.ok(closed(operations["Task.Archive"]) && closed(operations["Task.Approval.Set"]));
    assert.ok(!closed(operations["Task.Create"]), "the operations of the domain have no option");

    operations = run({ ActionsAccess: true }, recorded);
    assert.ok(!closed(operations["Task.Archive"]) && !closed(operations["Task.Approval.Set"]));
    // The behavior of another module, built after or before the one of the model
    operations = run({}, recorded);
    assert.ok(closed(operations["Task.Archive"]) && !closed(operations["Task.Approval.Set"]));
    operations = run({ ActionsAccess: true }, { "App/Approval": { Actions: { set: {} } } });
    assert.ok(!closed(operations["Task.Archive"]) && closed(operations["Task.Approval.Set"]));
    // Nothing to close
    assert.deepStrictEqual(Object.keys(run({ ActionsAccess: true }, {})).sort(), ["Task.Archive", "Task.Create"]);
    assert.deepStrictEqual(run({ Actions: undefined }, { "App/Approval": {} }), {});
  }

  @test
  behaviorAttributeWithLeadingUnderscoreKeepsItsNameInThePath() {
    const mod = {
      models: {
        "App/Job": { Relations: { behaviors: [{ attribute: "_outputs", behavior: "App/Files" }] }, Actions: {} }
      },
      behaviors: { "App/Files": { Actions: { attach: {} } } },
      schemas: {}
    } as any as WebdaModule;
    const result = generateOperations(mod);
    assert.strictEqual(result.operations["Job._outputs.Attach"], undefined);
    assert.strictEqual(result.operations["Job.Outputs.Attach"].input, "App/Job._outputs.attach.request");
    assert.strictEqual((result.operations["Job.Outputs.Attach"].rest as any).path, "{uuid}/_outputs.attach");
  }

  @test
  exportsDefaultQueriesAndBehaviorRouteVariants() {
    const mod = {
      models: {
        "App/Task": {
          Relations: { behaviors: [{ attribute: "approval", behavior: "App/Approval" }] },
          Actions: { list: { global: true, methods: ["GET"], rest: { path: "{category}/list" } } }
        }
      },
      behaviors: {
        "App/Approval": {
          Actions: {
            read: { rest: { route: ".", method: "get" } },
            clear: {},
            set: { rest: { method: "post", body: "payload" } }
          }
        }
      },
      schemas: {
        "App/Task.list.input": {
          properties: { category: { type: "string" }, limit: { type: "number" }, offset: { type: "number" } },
          required: ["limit"]
        },
        "App/Approval.read.output": { type: "boolean" },
        "App/Approval.set.input": {
          properties: { payload: { type: "object" } },
          "x-webda-arguments": ["context", "payload"],
          "x-webda-context": ["context"]
        }
      }
    } as any as WebdaModule;
    const result = generateOperations(mod);
    assert.deepStrictEqual(result.operations["Task.List"].rest, {
      method: "get",
      path: "{category}/list{?limit,offset?}"
    });
    assert.deepStrictEqual(result.operations["Task.Approval.Read"].rest, {
      method: "get",
      path: "{uuid}/approval"
    });
    assert.strictEqual(result.operations["Task.Approval.Read"].output, "App/Approval.read.output");
    assert.strictEqual(result.operations["Task.Approval.Clear"].rest.path, "{uuid}/approval.clear");
    assert.deepStrictEqual(result.operations["Task.Approval.Set"].rest, {
      method: "post",
      path: "{uuid}/approval.set",
      body: "payload"
    });
    assert.deepStrictEqual((result.schemas["App/Task.approval.set.request"] as any)["x-webda-arguments"], [
      "uuid",
      "context",
      "payload"
    ]);
  }

  @test
  async exportsCompositeActionsBehaviorRequestsAndRestBindings() {
    const mod = {
      models: {
        "MyApp/Task": {
          PrimaryKey: ["tenant", "slug"],
          Relations: { behaviors: [{ attribute: "approval", behavior: "MyApp/Approval" }] },
          Actions: { rename: { rest: { method: "post", path: "rename{?force?}" } } }
        }
      },
      behaviors: {
        "MyApp/Approval": { Actions: { verify: { rest: { method: "post", path: "verify{?remember?}" } } } }
      },
      schemas: {
        "MyApp/Task.rename.input": {
          type: "object",
          properties: { name: { type: "string" }, force: { type: "boolean" } },
          required: ["name"]
        },
        "MyApp/Approval.verify.input": {
          type: "object",
          properties: { code: { type: "string" }, remember: { type: "boolean" } },
          required: ["code"]
        },
        "TaskService.list.input": {
          type: "object",
          properties: { projectId: { type: "string" }, status: { type: "string" }, limit: { type: "number" } },
          "x-webda-rest": {
            method: "get",
            template: "projects/{projectId}/tasks{?status}",
            path: ["projectId"],
            query: [
              { name: "status", required: true },
              { name: "limit", required: false }
            ],
            body: []
          }
        }
      },
      beans: { "MyApp/TaskService": {} }
    } as any as WebdaModule;
    const result = generateOperations(mod);
    assert.deepStrictEqual(result.operations["Task.Rename"].rest, {
      method: "post",
      path: "{tenant}/{slug}/rename{?force?}"
    });
    const rename: any = result.schemas[result.operations["Task.Rename"].input];
    assert.deepStrictEqual(rename.required, ["tenant", "slug", "name"]);
    assert.deepStrictEqual(rename["x-webda-arguments"], ["tenant", "slug", "name", "force"]);
    const verify = result.operations["Task.Approval.Verify"];
    assert.deepStrictEqual(verify.rest, { method: "post", path: "{tenant}/{slug}/approval/verify{?remember?}" });
    assert.deepStrictEqual(result.schemas[verify.input].required, ["tenant", "slug", "code"]);
    assert.deepStrictEqual(result.operations["TaskService.List"].rest, {
      method: "get",
      path: "projects/{projectId}/tasks{?status,limit?}"
    });
  }

  @test
  async rejectsAnActionParameterNamedLikeThePrimaryKey() {
    const mod: WebdaModule = {
      beans: {},
      deployers: {},
      moddas: {},
      models: {
        "MyApp/Task": {
          Identifier: "MyApp/Task",
          Import: "lib/task:Task",
          Plural: "Tasks",
          Relations: {},
          Ancestors: [],
          Subclasses: [],
          PrimaryKey: ["uuid"],
          Events: [],
          Reflection: {},
          Schemas: {},
          Actions: { link: {} }
        }
      },
      schemas: {
        "MyApp/Task.link.input": { type: "object", properties: { uuid: { type: "string" } }, required: ["uuid"] }
      }
    } as any;
    assert.throws(
      () => generateOperations(mod),
      /MyApp\/Task\.link: parameter "uuid" conflicts with the object primary key/
    );
  }

  @test
  async generateFromModels() {
    const mod: WebdaModule = {
      beans: {},
      deployers: {},
      moddas: {},
      models: {
        "MyApp/Task": {
          Identifier: "MyApp/Task",
          Import: "lib/task:Task",
          Plural: "Tasks",
          Relations: {},
          Ancestors: [],
          Subclasses: [],
          PrimaryKey: ["uuid"],
          Events: [],
          Reflection: {},
          Schemas: {
            Input: { type: "object", properties: { title: { type: "string" } } }
          },
          Actions: {
            create: {},
            update: {},
            delete: {},
            get: {},
            query: {},
            archive: {},
            reopen: {},
            publish: { global: true, description: "Publish all tasks" }
          }
        }
      },
      schemas: {
        "MyApp/Task.archive.input": { type: "object", properties: { reason: { type: "string" } } },
        "MyApp/Task.archive.output": { type: "object", properties: { success: { type: "boolean" } } },
        "MyApp/Task.publish.input": { type: "object", properties: { target: { type: "string" } } },
        "MyApp/Task.publish.output": { type: "object", properties: { count: { type: "number" } } }
      }
    };

    const result = generateOperations(mod);

    // CRUD operations
    assert.notStrictEqual(result.operations["Task.Create"], undefined, "Create operation should exist");
    assert.strictEqual(result.operations["Task.Create"].input, "void");
    assert.strictEqual(result.operations["Task.Create"].output, "MyApp/Task");

    assert.notStrictEqual(result.operations["Task.Update"], undefined, "Update operation should exist");
    assert.strictEqual(result.operations["Task.Update"].input, "uuidRequest");
    assert.strictEqual(result.operations["Task.Update"].output, "MyApp/Task");

    assert.notStrictEqual(result.operations["Task.Patch"], undefined, "Patch operation should exist");
    assert.strictEqual(result.operations["Task.Patch"].input, "uuidRequest");

    assert.notStrictEqual(result.operations["Task.Delete"], undefined, "Delete operation should exist");
    assert.strictEqual(result.operations["Task.Delete"].input, "uuidRequest");

    assert.notStrictEqual(result.operations["Task.Get"], undefined, "Get operation should exist");
    assert.strictEqual(result.operations["Task.Get"].input, "uuidRequest");
    assert.strictEqual(result.operations["Task.Get"].output, "MyApp/Task");

    assert.notStrictEqual(result.operations["Tasks.Query"], undefined, "Query operation should exist");
    assert.strictEqual(result.operations["Tasks.Query"].input, "searchRequest");

    // Custom action (instance): the object uuid then the action parameters
    assert.notStrictEqual(result.operations["Task.Archive"], undefined, "Archive operation should exist");
    assert.strictEqual(result.operations["Task.Archive"].input, "MyApp/Task.archive.request");
    assert.deepStrictEqual(result.schemas["MyApp/Task.archive.request"], {
      type: "object",
      properties: { uuid: { type: "string" }, reason: { type: "string" } },
      required: ["uuid"],
      "x-webda-arguments": ["uuid", "reason"]
    });
    // Instance action without input schema: only the uuid
    assert.strictEqual(result.operations["Task.Reopen"].input, "MyApp/Task.primaryKey");
    assert.strictEqual(result.operations["Task.Archive"].output, "MyApp/Task.archive.output");

    // Custom action (global/static)
    assert.notStrictEqual(result.operations["Task.Publish"], undefined, "Publish operation should exist");
    assert.strictEqual(result.operations["Task.Publish"].input, "MyApp/Task.publish.input");
    assert.strictEqual(result.operations["Task.Publish"].output, "MyApp/Task.publish.output");

    // Schemas should include referenced schemas
    // Instance action input schemas are wrapped in their request schema, so they are not referenced
    assert.strictEqual(
      result.schemas["MyApp/Task.archive.input"],
      undefined,
      "Instance action input schema not referenced"
    );
    assert.notStrictEqual(result.schemas["MyApp/Task.archive.output"], undefined);
    assert.notStrictEqual(result.schemas["MyApp/Task.publish.input"], undefined);
    assert.notStrictEqual(result.schemas["MyApp/Task"], undefined, "Model input schema should be included");
  }

  @test
  async generateFromServices() {
    const mod: WebdaModule = {
      beans: {
        "MyApp/NotificationService": {
          Import: "lib/notification:NotificationService",
          Schema: {}
        }
      },
      deployers: {},
      moddas: {
        "MyApp/Publisher": {
          Import: "lib/publisher:Publisher",
          Schema: {}
        }
      },
      models: {},
      schemas: {
        "NotificationService.sendAlert.input": { type: "object", properties: { message: { type: "string" } } },
        "NotificationService.sendAlert.output": { type: "object", properties: { sent: { type: "boolean" } } },
        "Publisher.publish.input": { type: "object", properties: { content: { type: "string" } } },
        "Publisher.publish.output": { type: "object", properties: { url: { type: "string" } } }
      }
    };

    const result = generateOperations(mod);

    // Bean operation
    assert.notStrictEqual(result.operations["NotificationService.SendAlert"], undefined, "Bean operation should exist");
    assert.strictEqual(result.operations["NotificationService.SendAlert"].input, "NotificationService.sendAlert.input");
    assert.strictEqual(
      result.operations["NotificationService.SendAlert"].output,
      "NotificationService.sendAlert.output"
    );

    // Modda operation
    assert.notStrictEqual(result.operations["Publisher.Publish"], undefined, "Modda operation should exist");
    assert.strictEqual(result.operations["Publisher.Publish"].input, "Publisher.publish.input");
    assert.strictEqual(result.operations["Publisher.Publish"].output, "Publisher.publish.output");

    // Schemas should be included
    assert.notStrictEqual(result.schemas["NotificationService.sendAlert.input"], undefined);
    assert.notStrictEqual(result.schemas["Publisher.publish.output"], undefined);
  }

  @test
  async generateEmpty() {
    const mod: WebdaModule = {
      beans: {},
      deployers: {},
      moddas: {},
      models: {},
      schemas: {}
    };

    const result = generateOperations(mod);
    assert.deepStrictEqual(result.operations, {});
    assert.deepStrictEqual(result.schemas, {});
  }

  @test
  async generateMixed() {
    // Test with both models and services
    const mod: WebdaModule = {
      beans: {
        "MyApp/Mailer": { Import: "lib/mailer:Mailer", Schema: {} }
      },
      deployers: {},
      moddas: {},
      models: {
        "MyApp/User": {
          Identifier: "MyApp/User",
          Import: "lib/user:User",
          Plural: "Users",
          Relations: {},
          Ancestors: [],
          Subclasses: [],
          PrimaryKey: ["uuid"],
          Events: [],
          Reflection: {},
          Schemas: {
            Input: { type: "object", properties: { name: { type: "string" } } }
          },
          Actions: {
            get: {},
            login: { global: true }
          }
        }
      },
      schemas: {
        "MyApp/User.login.input": { type: "object", properties: { email: { type: "string" } } },
        "MyApp/User.login.output": { type: "object", properties: { token: { type: "string" } } },
        "Mailer.send.input": { type: "object", properties: { to: { type: "string" } } },
        "Mailer.send.output": { type: "object", properties: { messageId: { type: "string" } } }
      }
    };

    const result = generateOperations(mod);

    // Model CRUD
    assert.notStrictEqual(result.operations["User.Get"], undefined);

    // Model custom action (global)
    assert.notStrictEqual(result.operations["User.Login"], undefined);
    assert.strictEqual(
      result.operations["User.Login"].input,
      "MyApp/User.login.input",
      "Global action should use its own input schema"
    );

    // Bean operation
    assert.notStrictEqual(result.operations["Mailer.Send"], undefined);
  }

  @test
  async serviceSchemaNotMatchingModels() {
    // Ensure model schemas like "MyApp/Task.archive.input" are NOT treated as service operations
    const mod: WebdaModule = {
      beans: {},
      deployers: {},
      moddas: {},
      models: {
        "MyApp/Task": {
          Identifier: "MyApp/Task",
          Import: "lib/task:Task",
          Plural: "Tasks",
          Relations: {},
          Ancestors: [],
          Subclasses: [],
          PrimaryKey: ["uuid"],
          Events: [],
          Reflection: {},
          Schemas: {},
          Actions: {
            archive: {}
          }
        }
      },
      schemas: {
        "MyApp/Task.archive.input": { type: "object", properties: {} },
        "MyApp/Task.archive.output": { type: "object", properties: {} }
      }
    };

    const result = generateOperations(mod);

    // Model schemas contain "/" so they should NOT match the service pattern
    // Only the model action operation should exist
    assert.notStrictEqual(result.operations["Task.Archive"], undefined);
    // No spurious service operations
    const opKeys = Object.keys(result.operations);
    assert.strictEqual(opKeys.length, 1, "Should only have the model action operation");

    // Module without schemas
    const noSchemasResult = generateOperations({ models: {}, beans: {} } as any);
    assert.deepStrictEqual(noSchemasResult.operations, {});
  }
}

import { suite, test } from "@webda/test";
import { callOperation, Core, runWithInstanceStorage, Service, SimpleOperationContext, WebdaError } from "@webda/core";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { vi } from "vitest";
import { IAMTest } from "../test/fixture.js";
import { IAMPolicy } from "./iampolicy.model.js";
import { IAMPolicyAttachment } from "./iampolicyattachment.model.js";
import { PolicyEngine } from "./engine.js";

/** Names its applications, as the OIDCVerifier */
class Verifier extends Service {
  /** @returns the namespaces */
  getApplicationNamespaces(): string[] {
    return ["internal"];
  }
}

/** Initialized after IAM, as the HTTP server */
class Server extends Service {
  static serving = false;

  /** @override */
  async init(): Promise<this> {
    await super.init();
    Server.serving = true;
    return this;
  }
}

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

const statement = (effect: string) => [{ effect, operations: ["*"] }];

/** What stops an application, and what a rebuild keeps */
@suite
class IAMStartTest extends IAMTest {
  iam: any = {};

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        IAMStore: { type: "Webda/MemoryStore", models: ["Webda/IAMPolicy", "Webda/IAMPolicyAttachment"] },
        Verifier: { type: "WebdaTest/Verifier" },
        DomainService: { type: "Webda/DomainService" },
        Seeder: { type: "WebdaTest/Seeder" },
        IAM: { type: "Webda/IAMService", reloadInterval: 0, reloadDelay: 60000, ...this.iam },
        Server: { type: "WebdaTest/Server" }
      }
    };
  }

  /**
   * Add the services of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    const isFinalModel = app.isFinalModel.bind(app);
    app.isFinalModel = (model: string) => model.startsWith("Webda/IAM") || isFinalModel(model);
    app.addModda("WebdaTest/Verifier", Verifier);
    app.addModda("WebdaTest/Seeder", Seeder);
    app.addModda("WebdaTest/Server", Server);
  }

  /**
   * Start an application of its own
   * @param iam - the parameters of the IAM service
   * @param run - called with the IAM service, started or not
   * @returns the error that stopped the start, if any, and whether the application serves
   */
  async start(iam: any, run?: (service: any) => Promise<void>): Promise<{ error?: Error; serving: boolean }> {
    this.iam = iam;
    Server.serving = false;
    let error: Error | undefined;
    await runWithInstanceStorage({}, async () => {
      const core: Core = await this.buildWebda();
      try {
        await core.init().catch(err => (error = err));
        await run?.(core.getServices().IAM);
      } finally {
        await core.stop();
      }
    });
    return { error, serving: Server.serving };
  }

  @test
  async aConfiguredDenyOfAFormerNameStopsTheApplication() {
    const policies = [{ name: "Blocked", statements: statement("deny") }];
    const refused = await this.start({ policies, attachments: { "app:orders": ["Blocked"] } }, async service => {
      // No rebuild opens what the start refused
      await service.reload();
      assert.strictEqual(service.engine, undefined);
    });
    assert.ok(refused.error instanceof WebdaError.FatalInitError, String(refused.error));
    assert.match(refused.error.message, /app:orders to Blocked denies/);
    assert.strictEqual(refused.serving, false);
    assert.deepStrictEqual(await this.start({ policies, attachments: { "app:internal/orders": ["Blocked"] } }), {
      error: undefined,
      serving: true
    });
    // The deny comes from a stored policy
    Seeder.policies = [{ name: "Stored", statements: statement("deny") }];
    try {
      const stored = await this.start({ attachments: { "app:orders": ["Stored"] } });
      assert.ok(stored.error instanceof WebdaError.FatalInitError, String(stored.error));
      assert.strictEqual(stored.serving, false);
      // The failure of a store does not hide it
      Seeder.policies = [{ name: "Blocked", statements: statement("allow") }];
      const shadowed = await this.start({ policies, attachments: { "app:orders": ["Blocked"] } });
      assert.ok(shadowed.error instanceof WebdaError.FatalInitError, String(shadowed.error));
    } finally {
      Seeder.policies = [];
    }
  }

  @test
  async anInvalidConfiguredPolicyStopsTheApplication() {
    for (const iam of [
      { policies: [{ name: "Wrong", statements: [{ effect: "allow", operations: ["*"], condition: "r.ctx.(" }] }] },
      { scope: ["not a pattern"] }
    ]) {
      const { error, serving } = await this.start(iam);
      assert.ok(error, JSON.stringify(iam));
      assert.strictEqual(serving, false);
    }
  }

  @test
  async aFailedRebuildKeepsEveryDeny() {
    Seeder.policies = [{ name: "Stored", statements: statement("allow") }];
    const decide = (service: any) => {
      const application = { principal: "internal/orders", issuer: "i", subject: "app:orders", groups: [], claims: {} };
      service.buildRequest = async () => ({
        principals: ["app:internal/orders", "authenticated-app"],
        ctx: { application, now: 0 }
      });
      return service.decide({ isGlobalContext: () => false }, "Any.Operation", { probe: true });
    };
    try {
      const { error } = await this.start(
        {
          policies: [{ name: "Apps", statements: statement("allow") }],
          attachments: { "app:orders": ["Stored"], "authenticated-app": ["Apps"] }
        },
        async service => {
          assert.strictEqual(await decide(service), true);
          const logger = new MemoryLogger(useWorkerOutput(), "ERROR");
          try {
            // A configured attachment becomes a deny of a former name: it applies as far as the name is recognised
            await IAMPolicy.ref("Stored" as any).patch({ statements: statement("deny") } as any);
            await service.reload();
            assert.match(await decide(service), /denied by/);
            assert.match(JSON.stringify(logger.getLogs()), /stored policy to correct: .*app:orders to Stored denies/);
          } finally {
            logger.close?.();
          }
          // The deny of a stored attachment is kept when a later rebuild finds none, then fails
          service.parameters.attachments = { "authenticated-app": ["Apps"] };
          const attachment = await IAMPolicyAttachment.create({ principal: "app:orders", policy: "Stored" } as any);
          await service.reload();
          assert.match(await decide(service), /denied by/);
          await attachment.delete();
          const build = PolicyEngine.build;
          PolicyEngine.build = async () => {
            throw new Error("engine");
          };
          try {
            await service.reload();
          } finally {
            PolicyEngine.build = build;
          }
          assert.match(await decide(service), /denied by/);
          // Stopped while the user is loaded
          const request = service.buildRequest;
          service.buildRequest = async () => {
            service.engine = undefined;
            return request();
          };
          assert.strictEqual(
            await service.decide({ isGlobalContext: () => false }, "Any.Operation", { probe: true }),
            "IAM policies are not loaded"
          );
        }
      );
      assert.strictEqual(error, undefined);
    } finally {
      Seeder.policies = [];
    }
  }

  /**
   * Call an operation on the policies as the administrator, through the authorizer
   * @param id - the operation
   * @param input - the body
   * @param name - the policy of the url
   */
  async write(id: string, input: any, name?: string): Promise<void> {
    const context = new SimpleOperationContext();
    context.setInput(Buffer.from(JSON.stringify(input)));
    if (name) context.setParameters({ name });
    await context.init();
    await callOperation(context, id);
  }

  /**
   * Ask the service for a decision
   * @param service - the IAM service
   * @param principal - the principal of the caller
   * @param operation - the operation
   * @returns true when allowed
   */
  async allowed(service: any, principal: string, operation: string = "Any.Operation"): Promise<boolean> {
    const { buildRequest } = service;
    service.buildRequest = async () => ({ principals: [principal], ctx: { now: 0 } });
    try {
      return (await service.decide({ isGlobalContext: () => false }, operation, { probe: true })) === true;
    } finally {
      service.buildRequest = buildRequest;
    }
  }

  /** Two policies that the configuration attaches to a former name, and users allowed everything */
  shared = {
    policies: [{ name: "All", statements: statement("allow") }],
    attachments: {
      anonymous: ["All"],
      "user:eve": ["All"],
      "user:bob": ["All"],
      "app:orders": ["Shared", "Later"]
    }
  };

  @test
  async aWriteThatDeniesAFormerNameIsRefused() {
    Seeder.policies = [{ name: "Shared", statements: statement("allow") }];
    const refused = (promise: Promise<void>, policy: string) =>
      assert.rejects(
        promise,
        (err: any) =>
          err instanceof WebdaError.BadRequest && err.message.includes(`app:orders to ${policy} denies operations`)
      );
    const statements = statement("deny");
    try {
      const { error } = await this.start(this.shared, async service => {
        await refused(this.write("IAMPolicy.Create", { name: "Later", statements }), "Later");
        await refused(this.write("IAMPolicy.Update", { name: "Shared", statements }, "Shared"), "Shared");
        // The name only comes from the url
        await refused(this.write("IAMPolicy.Patch", { statements }, "Shared"), "Shared");
        await this.write("IAMPolicy.Patch", { description: "kept" }, "Shared");
        await this.write("IAMPolicy.Delete", {}, "Shared");
        await refused(this.write("IAMPolicy.Create", { name: "Shared", statements }), "Shared");
        await this.write("IAMPolicy.Create", { name: "Shared", statements: statement("allow") });
        // A deny for somebody else is accepted, and applied
        await this.write("IAMPolicy.Create", { name: "NoEve", statements });
        await this.write("IAMPolicyAttachment.Create", { principal: "user:eve", policy: "NoEve" });
        await service.reload();
        assert.strictEqual(service.limit, undefined);
        assert.strictEqual(await this.allowed(service, "user:eve"), false);
        assert.strictEqual(await this.allowed(service, "user:bob"), true);
      });
      assert.strictEqual(error, undefined);
    } finally {
      Seeder.policies = [];
    }
  }

  @test
  async aStoredPolicyNeverKeepsTheOthersFromDenying() {
    const invalid = [{ effect: "deny" }];
    for (const [name, statements, message] of <[string, any, RegExp][]>[
      ["Later", statement("deny"), /app:orders to Later denies/],
      ["Broken", invalid, /Policy Broken/],
      ["All", statement("allow"), /Policy All shadows/]
    ]) {
      const { error } = await this.start(this.shared, async service => {
        const attach = (principal: string, policy: string) => IAMPolicyAttachment.create({ principal, policy } as any);
        const logger = new MemoryLogger(useWorkerOutput(), "ERROR");
        try {
          // Written straight to the store
          await IAMPolicy.create({ name, statements } as any);
          await IAMPolicy.create({ name: "NoEve", statements: statement("deny") } as any);
          await IAMPolicy.create({ name: "More", statements: statement("allow") } as any);
          await attach("user:eve", "NoEve");
          await attach("user:new", "More");
          await service.reload();
          assert.match(JSON.stringify(logger.getLogs()), message);
        } finally {
          logger.close?.();
        }
        assert.strictEqual(await this.allowed(service, "user:eve"), false, name);
        assert.strictEqual(await this.allowed(service, "user:bob"), true, name);
        assert.strictEqual(await this.allowed(service, "user:new"), false, "nothing more is allowed");
        // A deny applied meanwhile is kept when its policy is broken in turn, and what is allowed is still bounded
        await IAMPolicy.ref("NoEve" as any).patch({ statements: invalid } as any);
        await service.reload();
        assert.strictEqual(await this.allowed(service, "user:eve"), false, name);
        assert.strictEqual(await this.allowed(service, "user:new"), false, name);
        // Corrected: everything applies
        await IAMPolicy.ref("NoEve" as any).delete();
        await IAMPolicy.ref(name as any).delete();
        await service.reload();
        assert.strictEqual(await this.allowed(service, "user:eve"), true, name);
        assert.strictEqual(await this.allowed(service, "user:new"), true, name);
      });
      assert.strictEqual(error, undefined);
    }
  }

  @test
  async anInvalidPolicyDoesNotHideTheOneThatStopsTheStart() {
    Seeder.policies = [
      { name: "Broken", statements: [{ effect: "deny" }] },
      { name: "Shared", statements: statement("deny") }
    ];
    try {
      const { error, serving } = await this.start(this.shared);
      assert.ok(error instanceof WebdaError.FatalInitError, String(error));
      assert.strictEqual(serving, false);
    } finally {
      Seeder.policies = [];
    }
  }

  @test
  async aChangeOfTheConfiguredPoliciesApplies() {
    const attachments = { "app:internal/orders": ["Policy"] };
    const policies = (effect: string) => [{ name: "Policy", statements: statement(effect) }];
    const { error } = await this.start({ policies: policies("allow"), attachments }, async service => {
      const engine = service.engine;
      const change = (IAM: any) => changeParameters({ IAM: { policies: policies("deny"), attachments, ...IAM } });
      assert.deepStrictEqual(await change({}), []);
      await vi.waitFor(() => assert.ok(service.engine !== engine), { timeout: 10000 });
      assert.strictEqual(service.configRows[0][2], "deny");
      const rows = service.configRows;
      // What the start refuses, a change does not bring
      for (const [refused, reason] of <[any, RegExp][]>[
        [{ scope: ["not a pattern"] }, /Invalid scope pattern/],
        [{ policies: policies("deny"), attachments: { "app:orders": ["Policy"] } }, /app:orders to Policy denies/]
      ]) {
        const [message, ...others] = await change(refused);
        assert.match(message, /ERROR IAM refuses its new parameters and keeps the former ones/);
        assert.match(message, reason);
        assert.deepStrictEqual(others, []);
        assert.deepStrictEqual(service.configRows, rows);
        assert.deepStrictEqual(service.getParameters().scope, ["*"]);
        assert.deepStrictEqual(service.getParameters().attachments, attachments);
      }
    });
    assert.strictEqual(error, undefined);
  }

  @test
  async theTimersFollowTheConfiguration() {
    const { error } = await this.start({}, async service => {
      // Nothing is left to the warning of a read at the start
      assert.deepStrictEqual(getStartReads("IAM"), []);
      assert.strictEqual(service.intervalTimer, undefined);
      const check = service.checkTimer;
      const cleared = vi.spyOn(globalThis, "clearInterval");
      const set = vi.spyOn(globalThis, "setInterval");
      try {
        assert.deepStrictEqual(await changeParameters({ IAM: { reloadInterval: 120, versionInterval: 30 } }), []);
        assert.ok(cleared.mock.calls.some(([timer]) => timer === check));
        assert.deepStrictEqual(set.mock.calls.map(([, delay]) => delay).sort(), [120000, 30000]);
        assert.notStrictEqual(service.checkTimer, check);
        const reload = service.intervalTimer;
        // Not checked anymore: the former timers are released, none is set
        assert.deepStrictEqual(await changeParameters({ IAM: { reloadInterval: 0, versionInterval: 0 } }), []);
        assert.ok(cleared.mock.calls.some(([timer]) => timer === reload));
        assert.strictEqual(service.intervalTimer, undefined);
        assert.strictEqual(service.checkTimer, undefined);
        // A stopped service sets none
        await service.stop();
        service.getParameters().update({ versionInterval: 30 }, { versionInterval: true });
        assert.strictEqual(service.checkTimer, undefined);
      } finally {
        vi.restoreAllMocks();
      }
    });
    assert.strictEqual(error, undefined);
  }
}

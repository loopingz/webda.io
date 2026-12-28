import { suite, test } from "@webda/test";
import { Core, runWithInstanceStorage, Service, WebdaError } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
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
            // A configured attachment becomes a deny of a former name
            const { engine } = service;
            await IAMPolicy.ref("Stored" as any).patch({ statements: statement("deny") } as any);
            await service.reload();
            assert.ok(service.engine === engine, "the previous policies are kept");
            assert.match(JSON.stringify(logger.getLogs()), /IAM rebuild failed, keeping the previous policies/);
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
}

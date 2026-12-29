import { suite, test } from "@webda/test";
import * as assert from "assert";
import { existsSync, rmSync } from "fs";
import { vi } from "vitest";
import { request } from "http";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import type { TestApplication } from "../test/objects.js";
import { Core, type CoreOptions } from "./core.js";
import { useApplication } from "../application/hooks.js";
import { runWithInstanceStorage, useInstanceStorage } from "./instancestorage.js";
import { bootCoreForCommand } from "../bin/cli-phase.js";
import { MemoryStore } from "../stores/memory.service.js";
import { useDynamicService } from "./hooks.js";
import { useRouter } from "../rest/hooks.js";
import { Service } from "../services/service.js";
import PubSubService from "../queues/pubsubservice.js";
import { FatalInitError } from "../errors/errors.js";
import { registerOperation, callOperation } from "./operations.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { useRepository } from "@webda/models";
import { AuditEntry } from "../services/audit.model.js";
import type { HttpServer } from "../services/httpserver.service.js";

/** A store whose database can be down */
class RemoteStore extends MemoryStore {
  static down = false;
  static inits = 0;
  static error: () => Error = () => new Error("connection refused");

  /** Refuse while the database is down */
  static check() {
    if (RemoteStore.down) throw RemoteStore.error();
  }

  /** @override */
  async init(): Promise<this> {
    RemoteStore.inits++;
    RemoteStore.check();
    return super.init();
  }

  /** @override */
  getRepository(model: any): any {
    const repository: any = super.getRepository(model);
    for (const method of ["get", "create", "iterate", "query", "exists", "put", "upsert"]) {
      const original = repository[method];
      if (typeof original !== "function") continue;
      repository[method] = (...args: any[]) => {
        RemoteStore.check();
        return original.apply(repository, args);
      };
    }
    return repository;
  }
}

/** A service whose constructor refuses its configuration */
class Refusing extends Service {
  constructor(name: string, params: any) {
    super(name, params);
    throw new Error("the 'region' parameter is required");
  }
}

/** A service whose `resolve()` refuses its configuration */
class Unresolvable extends Service {
  /** @override */
  resolve(): this {
    super.resolve();
    throw new Error('The "path" argument must be of type string');
  }
}

/** A service that cannot resolve without another one */
class Dependent extends Service {
  /** @override */
  resolve(): this {
    super.resolve();
    if (!useDynamicService("Guard")) throw new Error("no Guard");
    return this;
  }
}

/** A service the application can run without, asking for another optional one */
class Accessory extends Service {
  static error: Error | undefined;
  static inits = 0;

  /** @override */
  async init(): Promise<this> {
    Accessory.inits++;
    useDynamicService("OptionalMailer");
    if (Accessory.error) throw Accessory.error;
    return super.init();
  }
}

/** A pub/sub whose server does not answer yet */
class LatePubSub extends PubSubService {
  static down = true;

  /** @override */
  async init(): Promise<this> {
    if (LatePubSub.down) throw new Error("connection refused");
    return super.init();
  }

  /** @override */
  async sendMessage(): Promise<void> {}

  /** @override */
  async size(): Promise<number> {
    return 0;
  }

  /** @override */
  consume(): any {}
}

/** A service that protects the application */
class Protection extends Service {
  static attempts = 0;
  static stops = 0;
  static onInit: (() => Promise<void>) | undefined;

  /** @override */
  isCritical(): boolean {
    return true;
  }

  /** @override */
  async init(): Promise<this> {
    Protection.attempts++;
    await Protection.onInit?.();
    return super.init();
  }

  /** @override */
  async stop(): Promise<void> {
    Protection.stops++;
    await super.stop();
  }
}

/** A service whose filter its module does not declare */
class UndeclaredFilter extends Service {
  static error: Error | undefined;

  /** @override */
  isCritical(): boolean {
    return (this.parameters as any).critical ?? super.isCritical();
  }

  /** @returns true if the service registers itself */
  get registering(): boolean {
    return (this.parameters as any).registering;
  }

  /** @override */
  async init(): Promise<this> {
    if (UndeclaredFilter.error) throw UndeclaredFilter.error;
    if (this.registering) {
      useRouter().registerRequestFilter(this);
      useRouter().registerCORSFilter(this);
      useRouter().registerRequestFilter(this);
      useRouter().registerCORSFilter(this);
    }
    return super.init();
  }

  /** @returns false */
  async checkRequest(): Promise<boolean> {
    return false;
  }
}

/** A filter disabled by its configuration */
class DisabledFilter extends UndeclaredFilter {
  /** @override */
  getCapabilities(): Record<string, any> {
    return {};
  }
}

/** What an application does with a service that cannot start */
@suite
class StartupTest extends WebdaApplicationTest {
  services: any = {};
  application: any = {};

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return { version: 4, application: this.application, parameters: { ignoreBeans: true }, services: this.services };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    const registry = app.getCurrentConfiguration().services.Registry;
    await super.tweakApp(app);
    if (this.services.Registry) app.getCurrentConfiguration().services.Registry = registry;
    app.addModda("WebdaTest/RemoteStore", RemoteStore as any);
    app.addModda("WebdaTest/Refusing", Refusing as any);
    app.addModda("WebdaTest/Unresolvable", Unresolvable as any);
    app.addModda("WebdaTest/Dependent", Dependent as any);
    app.addModda("WebdaTest/Accessory", Accessory as any);
    app.addModda("WebdaTest/LatePubSub", LatePubSub as any);
    app.addModda("WebdaTest/Protection", Protection as any);
    app.addModda("WebdaTest/UndeclaredFilter", UndeclaredFilter as any);
    app.addModda("WebdaTest/DisabledFilter", DisabledFilter as any);
    (app.getModules().moddas as any)["WebdaTest/DisabledFilter"] = { capabilities: ["request-filter"] };
    // Declared by its module, whose code did not load
    (app.getModules().moddas as any)["WebdaTest/NotLoaded"] = { Import: "lib/notloaded:NotLoaded" };
  }

  /** Each test starts its own application */
  async beforeAll(): Promise<void> {}

  /** Reset the states of the services */
  async beforeEach(): Promise<void> {
    RemoteStore.down = false;
    RemoteStore.inits = 0;
    RemoteStore.error = () => new Error("connection refused");
    Accessory.error = undefined;
    Accessory.inits = 0;
    UndeclaredFilter.error = undefined;
    Protection.attempts = 0;
    Protection.stops = 0;
    Protection.onInit = undefined;
  }

  /**
   * Start an application
   * @param services - its services
   * @param run - called with the Core before its start
   * @param options - the options of the Core
   */
  async startWith(services: any, run: (core: any) => Promise<void>, options?: CoreOptions): Promise<void> {
    this.services = services;
    await runWithInstanceStorage({}, async () => {
      let core: Core = await this.buildWebda();
      if (options) core = new Core(useInstanceStorage().application as any, options);
      try {
        await run(core);
      } finally {
        await core.stop();
      }
    });
  }

  /**
   * Ask the health of an application
   * @param core - the started Core
   * @returns the status code and the answer
   */
  async health(core: any): Promise<{ code: number; body: any }> {
    const server = core.getService("HttpServer") as HttpServer;
    await server.start("127.0.0.1", 0);
    const port = (server.server.address() as any).port;
    return new Promise((resolve, reject) => {
      request({ hostname: "127.0.0.1", port, path: "/healthz", agent: false }, res => {
        let body = "";
        res.on("data", chunk => (body += chunk));
        res.on("end", () => resolve({ code: res.statusCode, body: JSON.parse(body) }));
      })
        .on("error", reject)
        .end();
    });
  }

  /**
   * Wait for a condition
   * @param condition - the condition
   */
  async until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 1000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(condition());
  }

  @test
  async everyMissingServiceIsReportedAtOnce() {
    await this.startWith(
      {
        Consumer: { type: "WebdaTest/Dependent" },
        Guard: { type: "Webda/ClientCertificateFilterz" },
        Flags: { type: "WebdaTest/NotLoaded" },
        Region: { type: "WebdaTest/Refusing" }
      },
      async core => {
        await assert.rejects(
          () => core.init(),
          (err: Error) => {
            assert.ok(err instanceof FatalInitError);
            assert.match(err.message, /Guard \(Webda\/ClientCertificateFilterz\): unknown type: install the package/);
            assert.match(err.message, /Flags \(WebdaTest\/NotLoaded\): its module cannot be loaded/);
            assert.match(err.message, /Region \(WebdaTest\/Refusing\): cannot be created.*'region' parameter/);
            assert.match(err.message, /Remove the entry/);
            // Consumer is right: it only misses the others
            assert.match(err.message, /They need the ones above:\n - Consumer \(WebdaTest\/Dependent\): .*no Guard$/);
            return true;
          }
        );
      }
    );
  }

  @test
  async aServiceThatDoesNotResolveIsNamed() {
    const services = {
      Guard: { type: "WebdaTest/Unresolvable" },
      Consumer: { type: "WebdaTest/Dependent" },
      Queue: { type: "WebdaTest/Unresolvable" },
      Region: { type: "WebdaTest/Refusing" },
      Dead: { type: "Webda/Removed" }
    };
    const check = (err: any) => {
      assert.ok(err instanceof FatalInitError);
      const [faulty, dependents] = err.message.split("They need the ones above:");
      for (const name of ["Guard", "Queue"]) {
        assert.match(faulty, new RegExp(`- ${name} \\(WebdaTest/Unresolvable\\): cannot be resolved.*"path" argument`));
      }
      assert.match(faulty, /- Region \(WebdaTest\/Refusing\): cannot be created/);
      assert.match(faulty, /- Dead \(Webda\/Removed\): unknown type/);
      assert.doesNotMatch(faulty, /Consumer/);
      assert.match(dependents, /- Consumer \(WebdaTest\/Dependent\): cannot be resolved/);
      assert.match(String((err.cause as Error).message), /"path" argument/);
      return true;
    };
    await this.startWith(services, core => assert.rejects(() => core.init(), check));
    // The build names them as well
    await this.startWith(services, core => assert.rejects(() => core.resolve(), check));
    // Including the one the configuration comes from
    this.application = { configurationService: "Guard" };
    try {
      await this.startWith({ Guard: { type: "Webda/ConfigurationService", sources: ["Registry:it"] } }, core =>
        assert.rejects(
          () => core.init(),
          /Guard \(Webda\/ConfigurationService\): cannot be resolved.*service .Registry. (does not|is not)/
        )
      );
    } finally {
      this.application = {};
    }
  }

  @test
  async servicesThatNeedEachOtherAreAllNamed() {
    class One extends Service {
      /** @override */
      resolve(): this {
        super.resolve();
        useDynamicService(this.getName() === "One" ? "Two" : "One");
        throw new Error("no other");
      }
    }
    await this.startWith({ One: { type: "WebdaTest/Accessory" }, Two: { type: "WebdaTest/Accessory" } }, async core => {
      core.moddas.One = core.moddas.Two = One;
      await assert.rejects(() => core.init(), /cannot start:\n - One .*\n - Two /);
    });
  }

  @test
  async protectionsOfUnknownTypeStopTheStart() {
    for (const type of ["FeatureFlagsServicez", "ClientCertificateFilterz", "RelationIntegrityz", "AuditServicez"]) {
      await this.startWith({ Protection: { type: `Webda/${type}` } }, core =>
        assert.rejects(() => core.init(), new RegExp(`Protection \\(Webda/${type}\\): unknown type`))
      );
    }
  }

  @test
  async errorsBeforeTheServicesAreKept() {
    await this.startWith({ Region: { type: "WebdaTest/Refusing" } }, async core => {
      core.decryptConfiguration = async () => {
        throw new Error("cannot decrypt");
      };
      await assert.rejects(() => core.init(), /^Error: cannot decrypt$/);
    });
    await this.startWith({ Consumer: { type: "WebdaTest/Dependent" } }, core =>
      assert.rejects(() => core.init(), /Consumer \(WebdaTest\/Dependent\): cannot be resolved.*: no Guard/)
    );
  }

  @test
  async buildRunsWithAMissingServiceAndAStoreDown() {
    RemoteStore.down = true;
    for (const phase of ["resolved", "packaging"] as const) {
      await this.startWith(
        { Dead: { type: "Webda/Removed" }, Store: { type: "WebdaTest/RemoteStore" } },
        async core => {
          await bootCoreForCommand(core, "build", { phases: [phase], services: [] } as any);
          assert.strictEqual(RemoteStore.inits, 0);
          assert.ok(core.getService("Store"));
        }
      );
    }
    // The other commands, `migrate` for instance, name it as the server does
    await this.startWith({ Dead: { type: "Webda/Removed" } }, core =>
      assert.rejects(
        () => bootCoreForCommand(core, "migrate", { phases: ["initialized"], services: [] } as any),
        /Dead \(Webda\/Removed\)/
      )
    );
  }

  @test
  async repairRunsWithAMissingService() {
    const logs = new MemoryLogger(useWorkerOutput(), "ERROR");
    try {
      await this.startWith({ Dead: { type: "Webda/Removed" } }, core => core.init(), { repair: true });
      assert.ok(logs.getLogs().some(entry => /Dead \(Webda\/Removed\)/.test(entry.log?.args.join(" ") ?? "")));
    } finally {
      logs.close();
    }
  }

  @test
  async aFilterThatNothingCallsStopsTheStart() {
    const undeclared = { type: "WebdaTest/UndeclaredFilter" };
    await this.startWith({ Quota: undeclared, Office: undeclared }, core =>
      assert.rejects(
        () => core.init(),
        (err: Error) => {
          assert.ok(err instanceof FatalInitError);
          assert.match(err.message, /never called:\n - Quota \(WebdaTest\/UndeclaredFilter\)\n - Office \(/);
          assert.match(err.message, /Add `implements RequestFilter`/);
          return true;
        }
      )
    );
    const logs = new MemoryLogger(useWorkerOutput(), "ERROR");
    try {
      await this.startWith({ Quota: undeclared }, core => core.init(), { repair: true });
      assert.ok(logs.getLogs().some(entry => /never called:\n - Quota/.test(entry.log?.args.join(" ") ?? "")));
    } finally {
      logs.close();
    }
    await this.startWith({ Quota: { ...undeclared, registering: true } }, async core => {
      await core.init();
      const { _requestFilters: requests, _requestCORSFilters: origins } = useRouter() as any;
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(origins.filter((filter: any) => filter === requests[0]).length, 1);
    });
    await this.startWith({ Quota: { type: "WebdaTest/DisabledFilter" } }, async core => {
      await core.init();
      assert.strictEqual((useRouter() as any)._requestFilters.length, 0);
    });
  }

  @test
  async aFilterRegisteredOnceInitializedIsWaitedFor() {
    UndeclaredFilter.error = new Error("connection refused");
    const filter = { type: "WebdaTest/UndeclaredFilter", registering: true };
    // Nothing refuses the requests meanwhile
    await this.startWith({ Quota: filter }, core => assert.rejects(() => core.init(), /never called:\n - Quota/));
    const HttpServer = { type: "Webda/HttpServer", healthPath: "/healthz" };
    await this.startWith({ Quota: { ...filter, critical: true }, HttpServer }, async core => {
      await core.init();
      clearTimeout(core.retryTimer);
      assert.strictEqual((await this.health(core)).code, 503);
      UndeclaredFilter.error = undefined;
      await core.retryFailedServices();
      assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
      assert.strictEqual((useRouter() as any)._requestFilters.length, 1);
    });
    // Initialized, but still not a filter
    UndeclaredFilter.error = new Error("connection refused");
    await this.startWith({ Quota: { ...filter, registering: false, critical: true }, HttpServer }, async core => {
      await core.init();
      clearTimeout(core.retryTimer);
      UndeclaredFilter.error = undefined;
      await core.retryFailedServices();
      assert.match(core.initErrors.Quota.message, /never called:\n - Quota/);
      assert.strictEqual((await this.health(core)).code, 503);
    });
  }

  @test
  async optionalServicesStayOptional() {
    const logs = new MemoryLogger(useWorkerOutput(), "ERROR");
    try {
      await this.startWith(
        {
          Accessory: { type: "WebdaTest/Accessory" },
          HttpServer: { type: "Webda/HttpServer", healthPath: "/healthz" }
        },
        async core => {
          await core.init();
          assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
          // An optional service asked for during the initialization has nothing to initialize
          await core.initService("OptionalMailer");
          assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
          assert.deepStrictEqual(await this.health(core), { code: 200, body: { status: "ok" } });
        }
      );
      assert.ok(!logs.getLogs().some(entry => /Init service OptionalMailer/.test(entry.log?.args.join(" ") ?? "")));
    } finally {
      logs.close();
    }
  }

  @test
  async anAccessoryKeepsTheHealth() {
    Accessory.error = new Error("no smtp");
    for (const healthDetails of [false, true]) {
      await this.startWith(
        {
          Accessory: { type: "WebdaTest/Accessory" },
          HttpServer: { type: "Webda/HttpServer", healthPath: "/healthz", healthDetails }
        },
        async core => {
          await core.init();
          assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: ["Accessory"] });
          assert.notStrictEqual(core.retryTimer, undefined);
          assert.deepStrictEqual(await this.health(core), {
            code: 200,
            body: healthDetails ? { status: "ok", failed: ["Accessory"] } : { status: "ok" }
          });
        }
      );
    }
  }

  @test
  async aLatePubSubTellsThatMessagesAreLost() {
    LatePubSub.down = true;
    await this.startWith({ Bus: { type: "WebdaTest/LatePubSub" } }, async core => {
      await core.init();
      clearTimeout(core.retryTimer);
      let missed = 0;
      (core.getService("Bus") as any).on("PubSub.MessagesMissed", () => void missed++);
      await core.retryFailedServices();
      assert.strictEqual(missed, 0);
      LatePubSub.down = false;
      await core.retryFailedServices();
      assert.strictEqual(missed, 1);
      await core.retryFailedServices();
      assert.strictEqual(missed, 1);
    });
  }

  @test
  async anAccessoryIsInitializedAgain() {
    Accessory.error = new Error("no smtp");
    RemoteStore.down = true;
    const logs = new MemoryLogger(useWorkerOutput(), "WARN");
    const failed = () => logs.getLogs().filter(e => /Accessory still fails: no smtp/.test(e.log?.args.join(" ") ?? ""));
    try {
      await this.startWith(
        {
          Accessory: { type: "WebdaTest/Accessory" },
          Registry: { type: "WebdaTest/RemoteStore" },
          HttpServer: { type: "Webda/HttpServer", healthPath: "/healthz", healthDetails: true }
        },
        async core => {
          core.retryDelay = 60000;
          await core.init();
          const server = core.getService("HttpServer") as HttpServer;
          assert.strictEqual(server.getHealthStatus(), "unavailable");
          RemoteStore.down = false;
          await core.retryFailedServices();
          assert.strictEqual(failed().length, 1);
          assert.deepStrictEqual(await this.health(core), { code: 200, body: { status: "ok", failed: ["Accessory"] } });
          Accessory.error = undefined;
          await core.retryFailedServices();
          assert.strictEqual(Accessory.inits, 3);
          assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
        }
      );
    } finally {
      logs.close();
    }
  }

  @test
  async aStoreDownIsUnavailableThenRecovers() {
    RemoteStore.down = true;
    const http = { type: "Webda/HttpServer", healthPath: "/healthz" };
    await this.startWith({ Registry: { type: "WebdaTest/RemoteStore" }, HttpServer: http }, async core => {
      core.retryDelay = 60000;
      await core.init();
      assert.ok(core.getFailedServices().critical.includes("Registry"));
      assert.ok(core.getService("RelationIntegrity").isCritical());
      // Nothing for a stranger to learn
      assert.deepStrictEqual(await this.health(core), { code: 503, body: { status: "unavailable" } });
      await core.retryFailedServices();
      assert.ok(core.getFailedServices().critical.includes("Registry"));
      RemoteStore.down = false;
      await core.retryFailedServices();
      assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
      assert.strictEqual((core.getService("HttpServer") as HttpServer).getHealthStatus(), "ok");
    });
    RemoteStore.down = true;
    // `webda debug` names them
    await this.startWith(
      { Registry: { type: "WebdaTest/RemoteStore" }, HttpServer: http },
      async core => {
        await core.init();
        const { code, body } = await this.health(core);
        assert.strictEqual(code, 503);
        assert.ok(body.failed.includes("Registry"));
      },
      { debug: true }
    );
  }

  @test
  async failedServicesAreInitializedAgainOnTheirOwn() {
    let failures = 3;
    Protection.onInit = async () => {
      if (failures-- > 0) throw new Error("not yet");
    };
    await this.startWith({ Protection: { type: "WebdaTest/Protection" } }, async core => {
      core.retryDelay = 5;
      await core.init();
      await this.until(() => core.getFailedServices().critical.length === 0);
      assert.strictEqual(Protection.attempts, 4);
      assert.strictEqual(core.retryDelay, 40);
    });
    // An attempt that breaks does not end the attempts
    failures = 1;
    await this.startWith({ Protection: { type: "WebdaTest/Protection" } }, async core => {
      core.retryDelay = 5;
      const retry = core.retryFailedServices.bind(core);
      let broken = false;
      core.retryFailedServices = async () => {
        if (!broken) {
          broken = true;
          throw new Error("unexpected");
        }
        await retry();
      };
      await core.init();
      await this.until(() => core.getFailedServices().critical.length === 0);
      assert.ok(broken);
    });
  }

  @test
  async nothingStartsOnceStopped() {
    let release: () => void = () => {};
    let blocked = false;
    Protection.onInit = async () => {
      if (Protection.attempts === 1) throw new Error("not yet");
      blocked = true;
      await new Promise<void>(resolve => (release = resolve));
    };
    await this.startWith({ Protection: { type: "WebdaTest/Protection" } }, async core => {
      core.retryDelay = 60000;
      await core.init();
      const retry = core.retryFailedServices();
      await this.until(() => blocked);
      await core.stop();
      const stops = Protection.stops;
      release();
      await retry;
      assert.strictEqual(Protection.stops, stops + 1);
      core.initErrors.Protection = new Error("again");
      await core.retryFailedServices();
      assert.strictEqual(Protection.attempts, 2);
      core.retryTimer = undefined;
      core.scheduleRetry();
      assert.strictEqual(core.retryTimer, undefined);
    });
  }

  @test
  async aStoreThatCannotRegisterItsModelsIsLogged() {
    RemoteStore.down = true;
    const compute = MemoryStore.computeStores;
    const logs = new MemoryLogger(useWorkerOutput(), "ERROR");
    try {
      (MemoryStore as any).__proto__.computeStores = () => {
        throw new Error("no registry");
      };
      await this.startWith({ Registry: { type: "WebdaTest/RemoteStore" } }, async core => {
        core.retryDelay = 60000;
        await core.init();
      });
      assert.ok(logs.getLogs().some(e => /Cannot register the repositories/.test(e.log?.args.join(" ") ?? "")));
    } finally {
      (MemoryStore as any).__proto__.computeStores = compute;
      logs.close();
    }
  }

  @test
  async keysAreNotReplacedWhileTheRegistryIsDown() {
    RemoteStore.down = true;
    await this.startWith(
      { Registry: { type: "WebdaTest/RemoteStore" }, CryptoService: { type: "Webda/CryptoService", autoCreate: true } },
      async core => {
        core.retryDelay = 60000;
        await core.init();
        assert.deepStrictEqual(core.getFailedServices().critical, ["Registry", "CryptoService"]);
        await assert.rejects(() => core.getService("CryptoService").getCurrentKeys(), /not initialized/);
        RemoteStore.down = false;
        await core.retryFailedServices();
        assert.ok((await core.getService("CryptoService").getCurrentKeys()).id);
      }
    );
  }

  @test
  async aMissingKeysFileStopsTheStart() {
    await this.startWith(
      { CryptoService: { type: "Webda/CryptoService", keysFile: "./does-not-exist/keys.json" } },
      core =>
        assert.rejects(() => core.init(), { name: "FatalInitError", message: /CryptoService: Cannot read keysFile/ })
    );
  }

  @test
  async auditRecordsOnceItsStoreIsBack() {
    RemoteStore.down = true;
    await this.startWith(
      {
        AuditStore: { type: "WebdaTest/RemoteStore", models: ["Webda/AuditEntry"] },
        Audit: { type: "Webda/AuditService" }
      },
      async core => {
        core.retryDelay = 60000;
        await core.init();
        assert.ok(core.getService("Audit").isCritical());
        registerOperation("Accessories.Ping", { service: "Audit", method: "getOperationRules" } as any);
        const call = () => {
          const context = new OperationContext();
          return runWithContext(context, () => callOperation(context, "Accessories.Ping"));
        };
        assert.deepStrictEqual(core.getFailedServices().critical, ["AuditStore"]);
        await call();
        RemoteStore.down = false;
        assert.strictEqual((await useRepository(AuditEntry).query("")).results.length, 0);
        await core.retryFailedServices();
        assert.deepStrictEqual(core.getFailedServices().critical, []);
        await call();
        // An operation does not wait for its record
        await vi.waitFor(async () => assert.strictEqual((await useRepository(AuditEntry).query("")).results.length, 1));
      }
    );
  }

  @test
  async aMissingConfigurationSourceStopsTheStart() {
    const source = "./test/startup-policies.json";
    let file = "";
    this.application = { configurationService: "Dynamic" };
    try {
      // Built where the source does not exist, unlike the other commands
      for (const command of ["build", "sdk manifest"]) {
        await this.startWith({ Dynamic: { type: "Webda/FileConfiguration", sources: [source] } }, async core => {
          const boot = bootCoreForCommand(core, command, { phases: ["resolved"], services: [] } as any);
          await (command === "build" ? boot : assert.rejects(boot, /Configuration file not found/));
        });
      }
      for (const defaults of [undefined, {}, { services: {}, parameters: {} }]) {
        await this.startWith(
          { Dynamic: { type: "Webda/FileConfiguration", sources: [source], default: defaults } },
          async core => {
            file = useApplication().getPath(source);
            await assert.rejects(() => core.init(), /Configuration file not found: .*policies\.json/);
          }
        );
        assert.ok(!existsSync(file));
      }
      // Created when a default is configured, and said so
      const logs = new MemoryLogger(useWorkerOutput(), "WARN");
      try {
        await this.startWith(
          {
            Dynamic: { type: "Webda/FileConfiguration", sources: [source], default: { parameters: { sample: true } } }
          },
          core => core.init()
        );
        assert.ok(existsSync(file));
        assert.ok(logs.getLogs().some(e => /is created from the 'default'/.test(e.log?.args.join(" ") ?? "")));
      } finally {
        logs.close();
      }
    } finally {
      this.application = {};
      rmSync(file, { force: true });
    }
  }
}

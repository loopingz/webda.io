import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCoreEvents, useRegistry, WebContext, Bean, Service, WebdaError } from "../index.js";
import { TestApplication, WebdaInternalSimpleTest, WebdaInternalTest } from "../test/index.js";
import { UnpackedConfiguration } from "../application/iconfiguration.js";
import { useApplication } from "../application/hooks.js";
import { BinaryService } from "../services/binary.service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { JSONUtils } from "@webda/utils";
import { MemoryRepository, Model } from "@webda/models";
import { checkAuthorizer } from "./authorizer.js";
import { Core } from "./core.js";
import { useInstanceStorage } from "./instancestorage.js";

class BadService {
  constructor() {
    throw new Error();
  }
}

@suite
class CoreTest extends WebdaInternalTest {
  ctx?: WebContext;
  async beforeAll() {
    await super.beforeAll();
    this.ctx = await this.newContext({});
  }

  @test
  async initServiceFatalError() {
    const failing = (error: Error) =>
      new (class extends Service {
        async init(): Promise<this> {
          throw error;
        }
      })("failing", {});
    const services = this.webda.getServices();
    try {
      // A regular init error is logged, the other services keep starting
      services["failing"] = failing(new Error("not fatal"));
      await this.webda["initService"]("failing");
      // A fatal one stops the startup
      services["failing"] = failing(new WebdaError.FatalInitError("fatal"));
      await assert.rejects(() => this.webda["initService"]("failing"), /fatal/);
    } finally {
      delete services["failing"];
    }
  }

  @test
  getServiceSample() {
    console.log(this.webda.getServices());
    assert.notStrictEqual(this.webda.getService("SampleService"), undefined);
  }

  @test
  async registry() {
    const registry = useRegistry();
    await registry.put("test", { anyData: "plop" });
    // getRepository() now returns an EventRepository wrapping the MemoryRepository;
    // unwrap to reach the backing storage map.
    const repo: any = registry.getRepository();
    const backing = (repo.repository ?? repo) as MemoryRepository<any>;
    const test = JSON.parse(backing["storage"].get("test")!);
    assert.strictEqual(test.$serializer?.type, "@webda/models/Webda/RegistryEntry");
    assert.strictEqual((await registry.get("test")).anyData, "plop");
  }

  @test
  getVersion() {
    assert.strictEqual(this.webda.getVersion(), JSONUtils.loadFile("package.json").version);
  }

  @test
  async updateConfiguration() {
    const service = this.webda.getService<any>("SampleService");
    assert.strictEqual(service.getParameters().password.regexp, ".{8,}");
    assert.strictEqual(service.getParameters().email.mailer, "DefinedMailer");
    let deltaFired: any;
    useCoreEvents("Webda.Configuration.Applying", ({ delta }) => {
      deltaFired = delta;
    });
    this.webda.updateConfiguration({
      services: {
        SampleService: {
          password: {
            regexp: ".{12,}"
          }
        }
      }
    });
    assert.strictEqual(service.getParameters().password.regexp, ".{12,}");
    assert.strictEqual(service.getParameters().email.mailer, "DefinedMailer");
    assert.deepStrictEqual(Object.keys(deltaFired), ["SampleService"]);
  }

  @test
  async updateConfigurationUnknownService() {
    const stub = this.stub(this.webda, "log");
    this.webda.updateConfiguration({
      services: {
        NonExistentService: {
          someSetting: "value"
        }
      }
    });
    // Should warn about unknown service
    const warnCalls = stub.getCalls().filter(c => c.args[0] === "WARN" && c.args[1].includes("unknown service"));
    assert.ok(warnCalls.length > 0, "Should warn about unknown service");
  }

  @test
  async updateConfigurationTypeChange() {
    const stub = this.stub(this.webda, "log");
    this.webda.updateConfiguration({
      services: {
        SampleService: {
          type: "DifferentType"
        }
      }
    });
    // Should warn about type change
    const warnCalls = stub.getCalls().filter(c => c.args[0] === "WARN" && c.args[1].includes("Cannot update type"));
    assert.ok(warnCalls.length > 0, "Should warn about type change");
  }

  @test
  async updateConfigurationNoChange() {
    const stub = this.stub(this.webda, "log");
    // Update with empty services - should detect no changes
    this.webda.updateConfiguration({
      services: {},
      parameters: {}
    });
    const debugCalls = stub.getCalls().filter(c => c.args[0] === "DEBUG" && c.args[1] === "No configuration changes");
    assert.ok(debugCalls.length > 0, "Should log no configuration changes");
  }

  @test
  async updateConfigurationSchemaValidation() {
    const app = this.webda["application"] as any;
    const origGetSchema = app.getSchema.bind(app);
    const schema = {
      type: "object",
      required: ["type", "requiredField"],
      additionalProperties: false,
      properties: {
        type: { type: "string" },
        password: { type: "object" },
        requiredField: { type: "string" }
      }
    };
    app.getSchema = (type: string) =>
      type === this.webda.getConfiguration().SampleService.type ? schema : origGetSchema(type);
    const logStub = this.stub(this.webda, "log");
    try {
      this.webda.updateConfiguration({
        services: {
          SampleService: {
            type: this.webda.getConfiguration().SampleService.type,
            unknownField: "oops",
            password: { regexp: ".{10,}" }
          }
        }
      });
      const warnMessages = logStub
        .getCalls()
        .filter(c => c.args[0] === "WARN")
        .map(c => String(c.args[1]));
      assert.ok(warnMessages.some(m => m.includes("Unknown parameter 'unknownField' for service SampleService")));
      assert.ok(
        warnMessages.some(m => m.includes("Missing required parameter 'requiredField' for service SampleService"))
      );

      // Cover schema without required, additionalProperties without properties, present requiredField, and serviceName fallback
      logStub.resetHistory();
      const noReqSchema = {
        type: "object",
        additionalProperties: false
      };
      app.getSchema = (type: string) =>
        type === this.webda.getConfiguration().SampleService.type
          ? { ...schema, required: ["type", "password"] }
          : type === "WebdaTest/NoReq"
            ? noReqSchema
            : origGetSchema(type);
      this.webda.updateConfiguration({
        services: {
          SampleService: {
            password: { regexp: ".{12,}" }
          }
        }
      });
      // serviceConfig without type falls back to serviceName; schema without required or properties produces no warnings
      this.webda["configuration"] = { ...this.webda["configuration"], NoReq: {} };
      this.webda["validateServicesConfiguration"](["NoReq"]);
      app.getSchema = (type: string) =>
        type === this.webda.getConfiguration().SampleService.type ? noReqSchema : origGetSchema(type);
      this.webda.updateConfiguration({
        services: {
          SampleService: {
            password: { regexp: ".{14,}" }
          }
        }
      });
      assert.strictEqual(
        logStub.getCalls().filter(c => c.args[0] === "WARN").length,
        0,
        "Should not warn when required params are present or schema has no required/properties"
      );
    } finally {
      app.getSchema = origGetSchema;
    }
  }

  @test
  toJSON() {
    const json = this.webda.toJSON();
    assert.ok(json.configuration);
    assert.ok(json.application);
  }

  @test
  isDebug() {
    assert.strictEqual(this.webda.isDebug(), false);
    // No setter and no public field: the flag cannot be turned on once the Core exists
    assert.ok(!Object.keys(this.webda).some(key => /debug/i.test(key)));
    assert.ok(!("setDebug" in this.webda));
    (this.webda as any).debug = true;
    assert.strictEqual(this.webda.isDebug(), false);
    delete (this.webda as any).debug;
  }

  @test
  isDebugFromOptions() {
    const previous = useInstanceStorage().core;
    try {
      assert.strictEqual(new Core(useApplication(), { debug: true }).isDebug(), true);
      assert.strictEqual(new Core(useApplication()).isDebug(), false);
    } finally {
      useInstanceStorage().core = previous;
    }
  }

  @test
  getServices() {
    const services = this.webda.getServices();
    assert.ok(typeof services === "object");
    assert.ok(Object.keys(services).length > 0);
  }

  @test
  getConfiguration() {
    const config = this.webda.getConfiguration();
    assert.ok(typeof config === "object");
  }

  @test
  getBeans() {
    const beans = this.webda.getBeans();
    assert.ok(typeof beans === "object");
  }

  @test
  async cov() {
    this.webda.getInstanceId();
    // a8b7f4a4-62aa-4b2a-b6a8-0ffdc0d82c96
    const registry = this.webda.getService("Registry");
    Object.defineProperty(registry, "stop", {
      value: async () => {
        throw new Error("Test");
      },
      configurable: true
    });
    const stub = this.stub(this.webda, "log");
    // Stop webda
    await this.webda.stop();
    assert.deepStrictEqual(stub.getCall(0).args.slice(0, 2), ["ERROR", `Cannot stop service Registry`]);
  }

  /**
   * `getBinaryStoreCached` walks live service instances and picks the
   * binary service with the highest `handleBinary` score. Score 2 is
   * an explicit (model + attribute) match and short-circuits; partial
   * matches (1 / 0) compete by highest score wins. The previous
   * implementation walked the modda registry with `instanceof` and
   * never matched any concrete service.
   */
  @test
  async getBinaryStoreCachedPicksHighestScoreInstance() {
    const { BinaryService } = await import("../services/binary.service.js");
    const services = this.webda.getServices();
    // Seed two stand-in BinaryService instances. We don't bother giving
    // them real parameters — `getBinaryStoreCached` only calls
    // `handleBinary(model, attribute)` on each.
    const made = (score2For: { model: string; attr: string }, fallback: number = -1) => {
      const fake: any = Object.create(BinaryService.prototype);
      fake.handleBinary = (m: string, a: string) => (m === score2For.model && a === score2For.attr ? 2 : fallback);
      return fake;
    };

    const exact = made({ model: "WebdaTest/Image", attr: "thumbnail" });
    const wildcard: any = Object.create(BinaryService.prototype);
    wildcard.handleBinary = () => 0; // catch-all
    services["__test_exact"] = exact;
    services["__test_wild"] = wildcard;

    try {
      // Score 2 wins
      assert.strictEqual(this.webda.getBinaryStore("WebdaTest/Image", "thumbnail"), exact);
      // No exact match → wildcard wins (only score-0 instance)
      assert.strictEqual(this.webda.getBinaryStore("WebdaTest/Other", "x"), wildcard);
    } finally {
      delete services["__test_exact"];
      delete services["__test_wild"];
      // The cache stamps results — clear it on the cache key by re-flushing.
      // `@InstanceCache()` keys by argument tuple; calling again with new
      // args is the simplest invalidation here. Tests after this one will
      // use different `(model, attribute)` pairs.
    }
  }

  @test
  getBinaryStorePrefersTheMostSpecificPartialMatch() {
    const services = this.webda.getServices();
    const partial = (score: number) => {
      const fake: any = Object.create(BinaryService.prototype);
      fake.handleBinary = () => score;
      return fake;
    };
    const wildcard = partial(0);
    const modelLevel = partial(1);
    try {
      // Whatever the order of the services, the model match wins over the catch-all
      services["__test_wild"] = wildcard;
      services["__test_model"] = modelLevel;
      assert.strictEqual(this.webda.getBinaryStore("WebdaTest/Partial1", "x"), modelLevel);
      delete services["__test_wild"];
      services["__test_wild"] = wildcard;
      assert.strictEqual(this.webda.getBinaryStore("WebdaTest/Partial2", "x"), modelLevel);
    } finally {
      delete services["__test_wild"];
      delete services["__test_model"];
    }
  }

  @test
  getModelStorePicksTheClosestStore() {
    const scored = (score: number): any => ({ handleModel: () => score });
    const closest = scored(1);
    const exact = scored(0);
    const stores: any = { far: scored(3), unrelated: scored(-1), closest, farther: scored(2) };
    const stub = this.stub(useApplication(), "getImplementations").callsFake(() => stores);
    try {
      // The lowest positive score wins, a store not handling the model is ignored
      assert.strictEqual(this.webda.getModelStore(class Closest extends Model {} as any), closest);
      // An exact match stops the search
      stores.exact = exact;
      assert.strictEqual(this.webda.getModelStore(class Exact extends Model {} as any), exact);
    } finally {
      stub.restore();
    }
  }

  @test
  registerBeansSkipsMissingAndConfiguredOnes() {
    const core: any = this.webda;
    const application: any = core.application;
    const beans = application.beans;
    const configuration = core.configuration;
    class Unfiltered {}
    try {
      // An application without beans
      application.beans = undefined;
      core.registerBeans();
      assert.strictEqual(core.configuration, configuration);
      application.beans = {
        // A bean that could not be loaded
        "WebdaTest/Unloaded": undefined,
        // A service with the bean name is already configured
        "WebdaTest/SampleService": class SampleServiceBean {},
        // No parameters filter: the global parameters are used as is
        "WebdaTest/Unfiltered": Unfiltered
      };
      core.registerBeans();
      assert.strictEqual(core.configuration.Unloaded, undefined);
      assert.strictEqual(core.configuration.SampleService, configuration.SampleService);
      assert.deepStrictEqual(core.configuration.Unfiltered, {
        ...core.applicationConfiguration.parameters,
        type: "WebdaTest/Unfiltered"
      });
      assert.strictEqual(core.moddas.Unfiltered, Unfiltered);
      // Its configuration can be updated like any other service
      this.webda.updateConfiguration({ services: { Unfiltered: { custom: "value" } } });
      assert.strictEqual(core.configuration.Unfiltered.custom, "value");
      assert.strictEqual(core.configuration.Unfiltered.type, "WebdaTest/Unfiltered");
    } finally {
      application.beans = beans;
      delete core.moddas.Unfiltered;
      core.configuration = configuration;
    }
  }

  @test
  createServiceKeepsTheConstructorError() {
    const core: any = this.webda;
    const stub = this.stub(this.webda, "log");
    core.moddas.Bad = BadService;
    core.moddas.BadString = class {
      constructor() {
        throw "not an error";
      }
    };
    try {
      assert.strictEqual(core.createService("Bad"), undefined);
      assert.ok(core.serviceErrors.Bad instanceof Error);
      // An error without message is logged itself
      assert.strictEqual(stub.lastCall.args[3], core.serviceErrors.Bad);
      assert.strictEqual(core.createService("BadString"), undefined);
      assert.strictEqual(stub.lastCall.args[3], "not an error");
    } finally {
      stub.restore();
      delete core.moddas.Bad;
      delete core.moddas.BadString;
      delete core.serviceErrors.Bad;
      delete core.serviceErrors.BadString;
    }
  }
}

/** Service only recording that it was created */
class TypelessService extends Service {
  static createConfiguration = (params: any) => new ServiceParameters().load(params);
  static filterParameters = (params: any) => params;
}

@suite
class CoreServiceTypeFromNameTest extends WebdaInternalSimpleTest {
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda(app.completeNamespace("Typeless"), TypelessService);
    app.addModda(app.completeNamespace("Bad"), BadService as any);
  }

  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      application: { configurationService: "Bad" },
      parameters: { ignoreBeans: true },
      services: {
        // No type: the service name is its type
        Typeless: {},
        Bad: {},
        NoSuchType: {}
      } as any
    };
  }

  async beforeAll(): Promise<void> {
    // The tests drive the init
    await super.beforeAll(false);
  }

  @test
  async serviceNameIsTheDefaultType() {
    const core: any = this.webda;
    assert.strictEqual(core.moddas.Typeless, TypelessService);
    assert.strictEqual(core.moddas.Bad, BadService);
    assert.strictEqual(core.moddas.NoSuchType, undefined);
    // The configuration service cannot be created: its error is reported, even without message
    await assert.rejects(
      () => this.webda.resolve(),
      (err: any) => {
        assert.strictEqual(err.message, "Cannot create configuration service Bad: Error");
        assert.ok(err.cause instanceof Error);
        return true;
      }
    );
    // Without configuration service the other services start, the unknown type is skipped
    core.configurationService = undefined;
    await this.webda.init();
    assert.ok(this.webda.getService("Typeless") instanceof TypelessService);
    assert.strictEqual(this.webda.getServices()["NoSuchType"], undefined);
  }
}

/** Configuration service whose source only exists at runtime (a secret mounted in the pod) */
class RuntimeSourceConfiguration extends Service {
  static createConfiguration = (params: any) => new ServiceParameters().load(params);
  static filterParameters = (params: any) => params;
  static bootstraps = 0;
  async bootstrap(): Promise<void> {
    RuntimeSourceConfiguration.bootstraps++;
    throw new Error("Kubernetes configuration source not found: /secret");
  }
}

@suite
class CoreResolveWithoutConfigurationSourcesTest extends WebdaInternalSimpleTest {
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda(app.completeNamespace("RuntimeSource"), RuntimeSourceConfiguration as any);
    app.addModda(app.completeNamespace("Typeless"), TypelessService);
  }

  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      application: { configurationService: "RuntimeSource" },
      parameters: { ignoreBeans: true },
      services: { RuntimeSource: {}, Typeless: {} } as any
    };
  }

  async beforeAll(): Promise<void> {
    // The tests drive the resolution
    await super.beforeAll(false);
  }

  @test
  async packagingResolvesWithoutBootstrappingTheConfigurationService() {
    RuntimeSourceConfiguration.bootstraps = 0;
    await this.webda.resolve({ configurationSources: false });
    assert.strictEqual(RuntimeSourceConfiguration.bootstraps, 0);
    // The services are created, the configuration service like any other one
    assert.ok(this.webda.getService("Typeless") instanceof TypelessService);
    assert.ok(this.webda.getService("RuntimeSource") instanceof RuntimeSourceConfiguration);
    // A regular resolution bootstraps it, and fails without its source
    await assert.rejects(() => (this.webda as any).resolve(), /source not found: \/secret/);
    assert.strictEqual(RuntimeSourceConfiguration.bootstraps, 1);
  }
}

@suite
class BeanDecoratorTest {
  @test
  beanRegistersConstructor() {
    class TestBean {
      value: string = "test";
    }
    Bean(TestBean);
    // @ts-ignore
    assert.strictEqual(process.webdaBeans["TestBean"], TestBean);
    // Clean up
    // @ts-ignore
    delete process.webdaBeans["TestBean"];
  }
}

@suite
class AuthorizerTest {
  @test
  async allDeny() {
    const result = await checkAuthorizer([() => false, () => false]);
    assert.ok(!result);
  }

  @test
  async oneAllows() {
    const result = await checkAuthorizer([() => false, () => true, () => false]);
    assert.ok(result);
  }

  @test
  async asyncAuthorizers() {
    const result = await checkAuthorizer([async () => false, async () => true]);
    assert.ok(result);
  }

  @test
  async emptyAuthorizers() {
    const result = await checkAuthorizer([]);
    assert.strictEqual(result, undefined);
  }
}

@suite
class AdditionalCoreDirectoryCoverageTest extends WebdaInternalTest {
  @test
  async coverAsyncQueueCoreHooksInstanceStorageAndOperations() {
    const { AsyncQueue } = await import("./asyncqueue.js");
    const { Core } = await import("./core.js");
    const { useModelRepository } = await import("./hooks.js");
    const {
      createCoreHook,
      createHook,
      registerInteruptableProcess,
      unregisterInteruptableProcess,
      useInstanceStorage
    } = await import("./instancestorage.js");
    const {
      callOperation,
      checkOperationPermission,
      parseSubjectKey,
      resolveArguments,
      resolveOperationSubject,
      serializeSubjectKey,
      setOperationSubject
    } = await import("./operations.js");
    const { User } = await import("../models/user.model.js");
    const { SimpleOperationContext } = await import("../contexts/simplecontext.js");
    const { useApplication } = await import("../application/hooks.js");

    // 1. AsyncQueue.ended
    const q = new AsyncQueue<number>();
    assert.strictEqual(q.ended, false);
    q.end();
    assert.strictEqual(q.ended, true);

    // 2. instancestorage hooks & interruptable processes
    const [getRouterHook, setRouterHook] = createCoreHook("router");
    const fakeRouter: any = { routed: true };
    setRouterHook(fakeRouter);
    assert.strictEqual(getRouterHook(), fakeRouter);
    setRouterHook(undefined);

    const [getCustom, setCustom] = createHook("myCustomKey");
    setCustom("myCustomKey");
    assert.strictEqual(getCustom(), "myCustomKey");

    let canceled = 0;
    const proc = {
      cancel: async () => {
        canceled++;
      }
    };
    registerInteruptableProcess(proc);
    unregisterInteruptableProcess(proc);
    registerInteruptableProcess(proc);

    // 3. hooks.ts useModelRepository
    assert.ok(useModelRepository("Webda/User"));

    // 4. core.ts getModelStore(instance), getModelStore(undefined), getModelStoreCached scores, getApiUrl, getLocales, slow initService, stop with interruptables, deserialize
    assert.ok(this.webda.getModelStore(new User()));
    assert.throws(() => this.webda.getModelStore(undefined as any), /Model not found/);

    const app = useApplication();
    const origGetImpl = app.getImplementations.bind(app);
    try {
      const storeScore2: any = { handleModel: () => 2 };
      const storeScore1: any = { handleModel: () => 1 };
      const storeScore0: any = { handleModel: () => 0 };
      app.getImplementations = () => ({ s2: storeScore2, s1: storeScore1 }) as any;
      class DummyModel1 {}
      assert.strictEqual((this.webda as any).getModelStoreCached(DummyModel1), storeScore1);
      app.getImplementations = () => ({ s0: storeScore0 }) as any;
      class DummyModel0 {}
      assert.strictEqual((this.webda as any).getModelStoreCached(DummyModel0), storeScore0);
    } finally {
      app.getImplementations = origGetImpl;
    }

    // The application parameters, not a key of the services configuration
    const applicationConfiguration = this.webda.applicationConfiguration;
    this.webda.applicationConfiguration = {
      ...applicationConfiguration,
      parameters: { ...applicationConfiguration.parameters, apiUrl: "http://localhost:18080" }
    };
    (this.webda as any).applicationParameters = undefined;
    assert.strictEqual(this.webda.getConfiguration().parameters, undefined);
    assert.strictEqual(this.webda.getApiUrl("v1/users"), "http://localhost:18080/v1/users");
    assert.strictEqual(this.webda.getApiUrl("/v1/users"), "http://localhost:18080/v1/users");
    // The locales of the test application, en-GB without any
    assert.deepStrictEqual(this.webda.getLocales(), ["es-ES", "en", "fr-FR"]);
    delete this.webda.applicationConfiguration.parameters.locales;
    assert.deepStrictEqual(this.webda.getLocales(), ["en-GB"]);
    this.webda.applicationConfiguration.parameters.locales = ["fr-FR"];
    assert.deepStrictEqual(this.webda.getLocales(), ["fr-FR"]);
    // The configuration service updates the parameters too
    this.webda.updateConfiguration({ parameters: { apiUrl: "https://api.example.com" } });
    assert.strictEqual(this.webda.getApiUrl("/v1"), "https://api.example.com/v1");
    assert.deepStrictEqual(this.webda.getLocales(), ["fr-FR"]);
    // Missing parameters fall back to empty objects
    this.webda.applicationConfiguration = { ...applicationConfiguration, parameters: undefined };
    (this.webda as any).applicationParameters = undefined;
    assert.deepStrictEqual(this.webda.getParameters(), {});
    this.webda.updateConfiguration({});
    assert.deepStrictEqual(this.webda.getParameters(), {});
    this.webda.applicationConfiguration = applicationConfiguration;
    (this.webda as any).applicationParameters = undefined;

    // initService > 1000ms warning
    this.webda.getServices()["__slow"] = {
      init: async () => {}
    } as any;
    const origNow = Date.now;
    let tick = 1000;
    Date.now = () => {
      tick += 1500;
      return tick;
    };
    try {
      await (this.webda as any).initService("__slow");
    } finally {
      Date.now = origNow;
      delete this.webda.getServices()["__slow"];
    }

    await this.webda.stop();
    assert.strictEqual(canceled, 1);
    unregisterInteruptableProcess(proc);

    // 5. operations.ts uncovered branches
    const ctx = new SimpleOperationContext();
    await ctx.init();
    assert.throws(() => checkOperationPermission(ctx, "Unknown.Op"), /Unknown\.Op Unknown/);
    assert.strictEqual(serializeSubjectKey(["a", "b"], "scalar"), undefined);
    assert.strictEqual(parseSubjectKey(["a", "b"], '"not-an-object"'), undefined);
    assert.strictEqual(parseSubjectKey(["a", "b"], { a: "1" }), undefined);

    const { runWithContext } = await import("../contexts/execution.js");
    ctx.setExtension("operation", "Some.Op");
    assert.throws(
      () => runWithContext(ctx, () => setOperationSubject({ model: "Webda/User", key: undefined })),
      /Invalid operation subject/
    );

    class UnregisteredModel {}
    assert.strictEqual(
      resolveOperationSubject(ctx, { id: "U", method: "m", model: UnregisteredModel as any, static: false }, ["id1"]),
      undefined
    );

    // validatedStream non-ValidationError rethrow
    const streamCtx = new SimpleOperationContext();
    await streamCtx.init();
    streamCtx.setExtension(
      "operationInputStream",
      (async function* gen() {
        yield { x: 1 };
      })()
    );
    const [iter] = await resolveArguments(streamCtx, {
      id: "Stream.Op",
      method: "m",
      input: "BoomStreamSchema",
      streaming: "client"
    });
    await assert.rejects(async () => {
      for await (const _ of iter) {
        // consume
      }
    }, /Schema not found: BoomStreamSchema/);

    // subjectOf catch block during callOperation when context.model is unresolvable
    useInstanceStorage().operations["BadSubject.Op"] = {
      id: "BadSubject.Op",
      service: "Registry",
      method: "getName",
      context: { model: "Webda/DefinitelyMissingModel" }
    };
    const callCtx = new SimpleOperationContext();
    await callCtx.init();
    await callOperation(callCtx, "BadSubject.Op");
    delete useInstanceStorage().operations["BadSubject.Op"];
  }

  @test
  async constructsCoreWithoutApplicationArgument() {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Core } = await import("./core.js");
    const { runWithInstanceStorage } = await import("./instancestorage.js");
    const dir = mkdtempSync(join(tmpdir(), "webda-core-default-"));
    const prevCwd = process.cwd();
    writeFileSync(join(dir, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
    writeFileSync(
      join(dir, "webda.module.json"),
      JSON.stringify({ moddas: {}, beans: {}, deployers: {}, models: {}, schemas: {} })
    );
    try {
      process.chdir(dir);
      await runWithInstanceStorage({} as any, async () => {
        const c = new Core();
        assert.ok((c as any).application);
        const d = Core.deserialize({} as any);
        assert.ok((d as any).application);
        const { useWorkerOutput } = await import("@webda/workout");
        const e = new Core({
          getWorkerOutput: () => useWorkerOutput(),
          getConfiguration: () => ({ version: 4 })
        } as any);
        assert.ok((e as any).application);
        (e as any).applicationConfiguration = undefined;
        assert.deepStrictEqual(e.getParameters(), {});
      });
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

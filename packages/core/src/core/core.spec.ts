import { SecretString } from "../services/cryptoservice.service.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCoreEvents, useRegistry, WebContext, Bean, Service, WebdaError } from "../index.js";
import { TestApplication, WebdaInternalSimpleTest, WebdaInternalTest } from "../test/index.js";
import { UnpackedConfiguration } from "../application/iconfiguration.js";
import { useApplication } from "../application/hooks.js";
import { installConfigurationFactories } from "../application/application.js";
import { BinaryService } from "../services/binary.service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { CancelablePromise, JSONUtils, State } from "@webda/utils";
import { vi } from "vitest";
import { MemoryRepository, Model, useRepository } from "@webda/models";
import { MemoryStore } from "../stores/memory.service.js";
import { Store } from "../stores/store.js";
import { Core, STOP_MARGIN } from "./core.js";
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
  parametersWithADefaultAreNotRequired() {
    // What `load()` gives a value to must not be reported as missing at start
    const moddas = JSONUtils.loadFile("webda.module.json").moddas;
    for (const [type, name] of [
      ["Webda/HttpServer", "trustedProxies"],
      ["Webda/ConsoleLogger", "logLevel"],
      ["Webda/MemoryLogger", "logLevel"],
      ["Webda/Binary", "models"],
      ["Webda/FileConfiguration", "source"],
      ["Webda/FileConfiguration", "sources"]
    ]) {
      assert.ok(name in moddas[type].Schema.properties, `${type}.${name}`);
      assert.ok(!moddas[type].Schema.required.includes(name), `${type}.${name} is required`);
    }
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
  createServiceFatalError() {
    const refusing = (error: Error) => ({
      createConfiguration: () => {
        throw error;
      }
    });
    const core: any = this.webda;
    try {
      // A service that cannot be created is logged, the others are created
      core.moddas["refusing"] = refusing(new Error("not fatal"));
      assert.strictEqual(core.createService("refusing"), undefined);
      // Unless it says that the application must not start
      core.moddas["refusing"] = refusing(new WebdaError.FatalInitError("fatal"));
      assert.throws(() => core.createService("refusing"), /fatal/);
    } finally {
      delete core.moddas["refusing"];
      delete core.serviceErrors["refusing"];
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
  async unknownParameterOfAServiceIsReported() {
    const core: any = this.webda;
    const stub = this.stub(this.webda, "log");
    const saved = {
      applicationConfiguration: core.applicationConfiguration,
      moddas: core.moddas,
      configuration: core.configuration
    };
    class Target {}
    installConfigurationFactories(Target, ServiceParameters, { properties: { type: {}, url: {} } } as any);
    const warnings = () =>
      stub
        .getCalls()
        .filter(c => c.args[0] === "WARN")
        .map(c => c.args[1]);
    try {
      core.moddas = { Typo: Target, Clean: Target, Untyped: undefined, Named: Target };
      core.applicationConfiguration = {
        // Given to every service: a service that does not use them is not a mistake
        parameters: { region: "eu", url: "/global" },
        services: {
          Typo: { type: "Test/Target", url: "/a", ulr: "/b", prot: 1, unset: undefined },
          Clean: { type: "Test/Target" },
          Untyped: { type: "Test/Unknown", anything: true },
          // Its name is its type
          Named: { ulr: "/e" }
        }
      };
      core.computeServicesConfiguration();
      assert.deepStrictEqual(core.configuration.Typo, { type: "Test/Target", url: "/a" });
      assert.deepStrictEqual(core.configuration.Clean, { type: "Test/Target", url: "/global" });
      assert.deepStrictEqual(warnings(), [
        "Service Typo (Test/Target) ignores 'ulr', 'prot': not a parameter of this service",
        "Service Named (Named) ignores 'ulr': not a parameter of this service"
      ]);
      // Computed again once the configuration is decrypted: reported once
      core.computeServicesConfiguration();
      assert.strictEqual(warnings().length, 2);
      // A reload reports what it adds
      this.webda.updateConfiguration({ services: { Typo: { ulr: "/c", urll: "/d" } } });
      assert.deepStrictEqual(warnings().slice(2), [
        "Service Typo (Test/Target) ignores 'urll': not a parameter of this service"
      ]);
    } finally {
      Object.assign(core, saved);
    }
  }

  @test
  async parameterThatItsSchemaRefusesIsReported() {
    const core: any = this.webda;
    const stub = this.stub(this.webda, "log");
    const saved = {
      applicationConfiguration: core.applicationConfiguration,
      moddas: core.moddas,
      configuration: core.configuration
    };
    class Target {}
    installConfigurationFactories(Target, ServiceParameters, {
      type: "object",
      properties: {
        type: { type: "string" },
        port: { type: "number" },
        level: { type: "string", enum: ["all", "write"] },
        mailer: { type: "string", enum: ["KnownWhenBuilt"] },
        token: { type: "string" },
        options: { type: "object", properties: { retries: { type: "number" } } }
      },
      required: ["port"]
    } as any);
    class Broken {}
    installConfigurationFactories(Broken, ServiceParameters, {
      type: "object",
      properties: { type: {}, port: { $ref: "#/definitions/missing" } }
    } as any);
    // A subclass without parameters of its own is not checked
    class Inherited extends Target {}
    const warnings = () =>
      stub
        .getCalls()
        .filter(c => c.args[0] === "WARN")
        .map(c => c.args[1]);
    try {
      core.moddas = {
        Wrong: Target,
        Right: Target,
        Late: Target,
        Mailer: Target,
        Sub: Inherited,
        Bad: Broken,
        Named: Target
      };
      core.applicationConfiguration = {
        parameters: {},
        services: {
          Wrong: { type: "Test/Target", port: "80", level: "everything", options: { retries: "3" } },
          Right: { type: "Test/Target", port: 80, level: "all", mailer: "Mailer", token: new SecretString("s", "x") },
          // Unset, a placeholder, and the name of a service that the package did not know
          Late: { type: "Test/Target", port: "${PORT}", level: null, mailer: "Mailer" },
          Mailer: { type: "Test/Target", port: 25, mailer: "Nobody" },
          Sub: { type: "Test/Inherited", port: "80" },
          Bad: { type: "Test/Broken", port: 1 },
          // Its name is its type, and it misses a required parameter
          Named: { level: "all" }
        }
      };
      core.computeServicesConfiguration();
      assert.deepStrictEqual(warnings(), [
        "Service Wrong (Test/Target) has parameters that its schema refuses: 'port' must be number; " +
          "'level' must be equal to one of the allowed values; 'options/retries' must be number",
        "Service Mailer (Test/Target) has parameters that its schema refuses: " +
          "'mailer' must be equal to one of the allowed values",
        "Service Bad (Test/Broken) has parameters that its schema refuses: " +
          "can't resolve reference #/definitions/missing from id #",
        "Service Named (Named) has parameters that its schema refuses: must have required property 'port'"
      ]);
      // The service keeps what it was given
      assert.strictEqual(core.configuration.Wrong.port, "80");
      // Reported once, and a reload reports what it adds
      core.computeServicesConfiguration();
      assert.strictEqual(warnings().length, 4);
      this.webda.updateConfiguration({ services: { Right: { port: "81" }, Mailer: { port: undefined } } });
      assert.deepStrictEqual(warnings().slice(4), [
        "Service Right (Test/Target) has parameters that its schema refuses: 'port' must be number"
      ]);
    } finally {
      Object.assign(core, saved);
    }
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

  @test
  async onceListenersRunOnce() {
    const { useCoreEvents, emitCoreEvent, waitCoreEvent, askCoreEvent } = await import("../events/events.js");
    const { AsyncEventEmitterImpl, EventEmitterUtils } = await import("../events/asynceventemitter.js");
    const { EventEmitter } = await import("node:events");
    let calls = 0;
    const listener = async () => {
      calls++;
    };
    const payload: any = { configuration: {}, delta: {} };
    for (const emit of [emitCoreEvent, waitCoreEvent, askCoreEvent]) {
      calls = 0;
      useCoreEvents("Webda.Configuration.Applying", listener, true);
      await emit("Webda.Configuration.Applying", payload);
      await emit("Webda.Configuration.Applying", payload);
      assert.strictEqual(calls, 1, emit.name);
    }
    // A service, and any emitter given to the helper
    class Emitter extends AsyncEventEmitterImpl<{ ping: number }> {}
    const emitter = new Emitter();
    const seen: number[] = [];
    emitter.once("ping", async value => {
      await new Promise(resolve => setTimeout(resolve, 1));
      seen.push(value);
    });
    emitter.on("ping", value => void seen.push(-value));
    await emitter.emit("ping", 1);
    await emitter.emit("ping", 2);
    assert.deepStrictEqual(seen, [-1, 1, -2]);
    assert.strictEqual(emitter.rawListeners("ping").length, 1);
    for (const target of [emitter, new EventEmitter(), { listeners: () => [(value: number) => seen.push(value)] }]) {
      seen.length = 0;
      (target as any).once?.("pong", (value: number) => void seen.push(value));
      await EventEmitterUtils.emit(target as any, "pong", 3, () => {});
      await EventEmitterUtils.emit(target as any, "pong", 4, () => {});
      assert.deepStrictEqual(seen, "once" in target ? [3] : [3, 4]);
    }
  }

  @test
  async aServiceThatIsNotConfiguredIsNotLookedForTwice() {
    const webda: any = this.webda;
    const logs = this.stub(webda, "log");
    const orders = webda.initOrders.length;
    assert.strictEqual(webda.getService("__NotConfigured"), undefined);
    assert.strictEqual(webda.getService("__NotConfigured"), undefined);
    // An optional dependency that is not there is no error, and is not a service to initialize
    assert.deepStrictEqual(
      logs.getCalls().filter((call: any) => call.args[0] === "ERROR"),
      []
    );
    assert.strictEqual(webda.initOrders.length, orders);
    assert.ok(!("__NotConfigured" in webda.services));
  }

  @test
  async aStopDuringTheStartInitializesNoOtherService() {
    const webda: any = this.webda;
    const calls: string[] = [];
    const fake = (name: string, onInit?: () => void, failingStop?: boolean) => ({
      init: async () => {
        calls.push(`${name}.init`);
        onInit?.();
      },
      stop: async () => {
        calls.push(`${name}.stop`);
        if (failingStop) throw new Error("cannot stop");
      }
    });
    const former = { orders: webda.initOrders, stopRequested: webda.stopRequested };
    const logs = this.stub(webda, "log");
    try {
      webda.stopRequested = false;
      // Asked to stop while the second service starts
      webda.services.__first = fake("first");
      webda.services.__second = fake("second", () => (webda.stopRequested = true), true);
      webda.services.__third = fake("third");
      webda.initOrders = ["__first", "__second", "__third"];
      assert.strictEqual(await webda.initServices(), false);
      assert.deepStrictEqual(calls, ["first.init", "second.init", "second.stop"]);
      assert.ok(logs.getCalls().some((call: any) => call.args[1] === "Cannot stop service __second"));
      // Asked before: nothing starts
      assert.strictEqual(await webda.initServices(), false);
      assert.deepStrictEqual(calls.splice(0), ["first.init", "second.init", "second.stop", "first.stop"]);
      assert.ok(logs.getCalls().some((call: any) => String(call.args[1]).startsWith("Asked to stop while starting")));
      // init() ends there
      const stopped: any = {
        resolve: async () => {},
        checkServices: () => {},
        initServices: async () => false,
        checkOperationRules: () => assert.fail("the start went on")
      };
      await Core.prototype.init.call(stopped);
      webda.stopRequested = false;
      webda.services.__second = fake("second");
      assert.strictEqual(await webda.initServices(), true);
      assert.deepStrictEqual(calls, ["first.init", "second.init", "third.init"]);
    } finally {
      webda.stopRequested = former.stopRequested;
      webda.initOrders = former.orders;
      for (const name of ["__first", "__second", "__third"]) delete webda.services[name];
    }
  }

  @test
  async stopReachesEveryServiceAndStopsTheStoresLast() {
    const { registerInteruptableProcess, unregisterInteruptableProcess } = await import("./instancestorage.js");
    const order: string[] = [];
    const services = this.webda.getServices();
    const stores = Object.keys(services).filter(name => services[name] instanceof Store);
    const others = Object.keys(services).filter(name => services[name] && !(services[name] instanceof Store));
    assert.ok(stores.length > 0 && others.length > 1);
    for (const name of [...stores, ...others]) {
      Object.defineProperty(services[name], "stop", {
        value: async () => {
          // A service can still write while it stops
          await new Promise(resolve => setTimeout(resolve, stores.includes(name) ? 0 : 5));
          order.push(name);
          if (name === others[0] || name === stores[0]) throw new Error(`${name} cannot stop`);
        },
        configurable: true
      });
    }
    const failing = [
      {
        cancel: () => {
          throw new Error("cannot cancel");
        }
      },
      { cancel: async () => Promise.reject(new Error("cancel rejected")) }
    ];
    failing.forEach(registerInteruptableProcess);
    const logs: any[][] = [];
    this.stub(this.webda, "log").callsFake((...args: any[]) => void logs.push(args));
    try {
      await this.webda.stop();
    } finally {
      failing.forEach(unregisterInteruptableProcess);
    }
    // Every service was stopped, the stores once the other ones are done
    assert.deepStrictEqual([...order].sort(), [...stores, ...others].sort());
    assert.deepStrictEqual(order.slice(-stores.length).sort(), [...stores].sort());
    const errors = logs.filter(args => args[0] === "ERROR").map(args => args[1]);
    assert.deepStrictEqual(
      errors.slice().sort(),
      [
        "Cannot cancel an interruptable process",
        "Cannot cancel an interruptable process",
        `Cannot stop service ${others[0]}`,
        `Cannot stop service ${stores[0]}`
      ].sort()
    );
    assert.strictEqual(State.getCurrentState(this.webda), "stopped");
  }

  @test
  async stopCancelsTheConsumersBeforeItStopsTheServices() {
    const order: string[] = [];
    const services = this.webda.getServices();
    const names = Object.keys(services).filter(name => services[name]);
    for (const name of names) {
      Object.defineProperty(services[name], "stop", {
        value: async () => void order.push(services[name] instanceof Store ? "store" : "service"),
        configurable: true
      });
    }
    // A direct stop, without the signal handler of the command line: the consumer of a queue
    const consumer = new CancelablePromise<void>(undefined, async () => {
      // Its callback in progress still uses the services
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push("consumer");
    });
    const cancelled = assert.rejects(consumer, /Cancelled/);
    // One that never ends gets the time it waits for its callbacks, and the margin
    const stuck = new CancelablePromise<void>(undefined, () => new Promise<void>(() => {}));
    const logs: any[][] = [];
    this.stub(this.webda, "log").callsFake((...args: any[]) => void logs.push(args));
    const parameters: any = this.webda.getParameters();
    const former = parameters.stopTimeout;
    vi.useFakeTimers();
    try {
      parameters.stopTimeout = 30;
      const stop = this.webda.stop();
      await vi.advanceTimersByTimeAsync(20);
      await cancelled;
      // The services wait for every consumer
      assert.deepStrictEqual(order, ["consumer"]);
      await vi.advanceTimersByTimeAsync(30 + STOP_MARGIN - 21);
      assert.deepStrictEqual(order, ["consumer"]);
      await vi.advanceTimersByTimeAsync(1);
      await stop;
      assert.deepStrictEqual([...new Set(order)], ["consumer", "service", "store"]);
      assert.deepStrictEqual(
        logs.filter(args => args[0] === "ERROR").map(args => args[1]),
        [
          `An interruptable process was not cancelled within ${30 + STOP_MARGIN}ms (the 30ms it gives its work and ${STOP_MARGIN}ms): the shutdown goes on without it`
        ]
      );
    } finally {
      vi.useRealTimers();
      parameters.stopTimeout = former;
      CancelablePromise.unregisterInteruptableProcess(stuck);
    }
  }

  @test
  async stopDoesNotWaitForAServiceThatNeverStops() {
    const services = this.webda.getServices();
    const stores = Object.keys(services).filter(name => services[name] instanceof Store);
    const others = Object.keys(services).filter(name => services[name] && !(services[name] instanceof Store));
    const order: string[] = [];
    for (const name of [...stores, ...others]) {
      Object.defineProperty(services[name], "stop", {
        value: () => {
          order.push(name);
          // The first service and the first store never answer
          return name === others[0] || name === stores[0] ? new Promise(() => {}) : Promise.resolve();
        },
        configurable: true
      });
    }
    const logs: any[][] = [];
    this.stub(this.webda, "log").callsFake((...args: any[]) => void logs.push(args));
    const parameters: any = this.webda.getParameters();
    const former = parameters.stopTimeout;
    const errors = () => logs.filter(args => args[0] === "ERROR").map(args => args[1]);
    vi.useFakeTimers();
    try {
      parameters.stopTimeout = 500;
      const stop = this.webda.stop();
      await vi.advanceTimersByTimeAsync(499);
      // The stores wait for the services
      assert.deepStrictEqual([...order].sort(), [...others].sort());
      await vi.advanceTimersByTimeAsync(1);
      assert.deepStrictEqual(errors(), [
        `Service ${others[0]} did not stop within 500ms (stopTimeout): the shutdown goes on without it`
      ]);
      assert.deepStrictEqual(order.slice(others.length).sort(), [...stores].sort());
      await vi.advanceTimersByTimeAsync(500);
      await stop;
      assert.strictEqual(errors().length, 2);
      assert.strictEqual(
        errors()[1],
        `Service ${stores[0]} did not stop within 500ms (stopTimeout): the shutdown goes on without it`
      );
      assert.strictEqual(State.getCurrentState(this.webda), "stopped");

      // 0 waits for every service
      parameters.stopTimeout = 0;
      let release: () => void = () => {};
      Object.defineProperty(services[others[0]], "stop", {
        value: () => new Promise<void>(resolve => (release = resolve)),
        configurable: true
      });
      Object.defineProperty(services[stores[0]], "stop", { value: async () => {}, configurable: true });
      let stopped = false;
      const second = this.webda.stop().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(600000);
      assert.strictEqual(stopped, false);
      release();
      await second;
      assert.strictEqual(errors().length, 2);
    } finally {
      vi.useRealTimers();
      parameters.stopTimeout = former;
    }
  }

  @test
  async stopWaitsForTheTimeAServiceDeclares() {
    const services = this.webda.getServices();
    const names = Object.keys(services).filter(name => services[name] && !(services[name] instanceof Store));
    // The first one lets its work end for longer than the application waits, the second one for less
    const [patient, quick] = names;
    const declared = { [patient]: 1000, [quick]: 100 };
    const releases: Record<string, () => void> = {};
    for (const name of [patient, quick]) {
      Object.defineProperty(services[name], "stop", {
        value: () => new Promise<void>(resolve => (releases[name] = resolve)),
        configurable: true
      });
      Object.defineProperty(services[name], "getStopTimeout", { value: () => declared[name], configurable: true });
    }
    const logs: any[][] = [];
    this.stub(this.webda, "log").callsFake((...args: any[]) => void logs.push(args));
    const parameters: any = this.webda.getParameters();
    const former = parameters.stopTimeout;
    const errors = () => logs.filter(args => args[0] === "ERROR").map(args => args[1]);
    vi.useFakeTimers();
    try {
      parameters.stopTimeout = 5500;
      let stopped = false;
      const stop = this.webda.stop().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(5500);
      assert.deepStrictEqual(errors(), [
        `Service ${quick} did not stop within 5500ms (stopTimeout): the shutdown goes on without it`
      ]);
      await vi.advanceTimersByTimeAsync(499);
      assert.strictEqual(errors().length, 1);
      await vi.advanceTimersByTimeAsync(1);
      assert.strictEqual(
        errors()[1],
        `Service ${patient} did not stop within 6000ms (the 1000ms it gives its work and ${STOP_MARGIN}ms): ` +
          "the shutdown goes on without it"
      );
      await stop;
      assert.strictEqual(stopped, true);

      // 0 still waits without limit
      parameters.stopTimeout = 0;
      stopped = false;
      const second = this.webda.stop().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(600000);
      assert.strictEqual(stopped, false);
      releases[patient]();
      releases[quick]();
      await second;
      assert.strictEqual(errors().length, 2);
      // A service that waits for its work without limit is waited for, whatever the application gives the others
      parameters.stopTimeout = 5500;
      declared[patient] = Infinity;
      stopped = false;
      const third = this.webda.stop().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(600000);
      assert.strictEqual(stopped, false);
      assert.deepStrictEqual(errors().slice(2), [
        `Service ${quick} did not stop within 5500ms (stopTimeout): the shutdown goes on without it`
      ]);
      releases[patient]();
      await third;
      declared[patient] = 1000;
      // A service without work to wait for
      assert.strictEqual(new Service("plain", new ServiceParameters()).getStopTimeout(), 0);
    } finally {
      vi.useRealTimers();
      parameters.stopTimeout = former;
    }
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
    const scored = (score: number): any =>
      Object.assign(Object.create(MemoryStore.prototype), { handleModel: () => score });
    const closest = scored(1);
    const exact = scored(0);
    const stores: any = { far: scored(3), unrelated: scored(-1), closest, farther: scored(2) };
    const services: any = this.webda.getServices();
    class Listed extends Model {}
    // Before the stores that list it, the registry serves the model
    assert.strictEqual(this.webda.getModelStore(Listed as any), this.webda.getService("Registry"));
    try {
      Object.assign(services, stores);
      // The lowest positive score wins, a store not handling the model is ignored
      assert.strictEqual(this.webda.getModelStore(Listed as any), closest);
      services.exact = exact;
      assert.strictEqual(this.webda.getModelStore(Listed as any), exact);
    } finally {
      [...Object.keys(stores), "exact"].forEach(name => delete services[name]);
    }
  }

  @test
  async registerBeansSkipsMissingAndConfiguredOnes() {
    const core: any = this.webda;
    const application: any = core.application;
    const beans = application.beans;
    const configuration = core.configuration;
    const { applicationConfiguration } = core;
    core.applicationConfiguration = {
      ...applicationConfiguration,
      parameters: { ...applicationConfiguration.parameters, ignoreBeans: false }
    };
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
      // Its configuration can be updated like any other service, while the application runs
      State.getStateStatus(core).state = "ready";
      await this.webda.updateConfiguration({ services: { Unfiltered: { custom: "value" } } });
      assert.strictEqual(core.configuration.Unfiltered.custom, "value");
      assert.strictEqual(core.configuration.Unfiltered.type, "WebdaTest/Unfiltered");
    } finally {
      application.beans = beans;
      core.applicationConfiguration = applicationConfiguration;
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
    // Without configuration service the start names every service that cannot be created
    core.configurationService = undefined;
    await assert.rejects(
      () => this.webda.init(),
      (err: any) => {
        assert.ok(err instanceof WebdaError.FatalInitError);
        assert.match(err.message, /- Bad \(Bad\): cannot be created, correct its configuration: Error\n/);
        assert.match(err.message, /- NoSuchType \(NoSuchType\): unknown type/);
        return true;
      }
    );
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
    assert.strictEqual(useModelRepository("Webda/User"), useRepository(User));

    // 4. core.ts getModelStore(instance), getModelStore(undefined), getModelStoreCached scores, getApiUrl, getLocales, slow initService, stop with interruptables, deserialize
    assert.ok(this.webda.getModelStore(new User()));
    assert.throws(() => this.webda.getModelStore(undefined as any), /Model not found/);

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

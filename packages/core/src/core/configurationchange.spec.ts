import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryLogger, useRedactor, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import { useCore, useService } from "./hooks.js";
import { useCoreEvents } from "../events/events.js";
import { SecretString } from "../services/cryptoservice.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { HttpServer, HttpServerParameters } from "../services/httpserver.service.js";
import { ClientCertificateFilter } from "../services/clientcertificatefilter.service.js";
import { LoggerService } from "../loggers/logger.js";
import { ConsoleLoggerService } from "../loggers/console.service.js";
import { FileLoggerService } from "../loggers/file.service.js";
import { MigrationStore } from "../stores/migrationstore.service.js";
import { MemoryLoggerService } from "../loggers/memory.service.js";
import { Router } from "../rest/router.service.js";
import { MemoryStore } from "../stores/memory.service.js";
import { CorsOriginFilter } from "../rest/originfilter.js";

/** Parameters of a service that refuses a value */
class GateParameters extends ServiceParameters {
  /** Accepted hosts */
  allowed?: string[];
  /** Whether it refuses the others */
  enforce?: boolean;
  /** Key of the signatures */
  key?: string | SecretString;
  /** Address it connects to */
  address?: string;

  /** @override */
  load(params: any = {}): this {
    super.load(params);
    this.enforce ??= true;
    return this;
  }
}

/** A service that derives an attribute from its parameters */
class Gate extends Service<GateParameters> {
  /** Computed from `allowed` */
  hosts: Set<string>;
  /** Number of computations */
  computed = 0;

  /** @override */
  computeParameters(): void {
    this.computed++;
    this.hosts = new Set(this.parameters.allowed);
    if (this.hosts.has("*")) throw new Error("allowed cannot contain *");
  }

  /** @override */
  getStartParameters(): string[] {
    return ["address"];
  }
}

@suite
class ConfigurationChangeTest extends WebdaApplicationTest {
  gate: Gate;

  /** @override */
  getTestConfiguration(): any {
    return { parameters: {}, services: {} };
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.gate = this.add("Gate", new Gate("Gate", new GateParameters().load({ allowed: ["a"], key: "k1" })), {
      allowed: ["a"],
      key: "k1"
    });
  }

  /**
   * Add a service and its configuration
   * @param name - the service name
   * @param service - the service
   * @param configuration - its configuration
   * @param resolve - whether the service is resolved
   * @returns the service
   */
  add<T extends Service>(name: string, service: T, configuration: any, resolve: boolean = true): T {
    const core: any = useCore();
    core.configuration = { ...core.configuration, [name]: { type: name, ...configuration } };
    this.registerService(service, name);
    if (resolve) service.resolve();
    return service;
  }

  /**
   * Change the configuration of a service
   * @param name - the service name
   * @param values - its parameters
   * @returns the messages logged
   */
  change(name: string, values: any): string[] {
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      useCore().updateConfiguration({ services: { [name]: values } });
      return logger.getLogs().map(({ log }) => `${log!.level} ${log!.args.join(" ")}`);
    } finally {
      logger.close();
    }
  }

  @test
  derivedValuesFollow() {
    assert.strictEqual(this.gate.computed, 1);
    assert.deepStrictEqual(this.change("Gate", { allowed: ["b"], enforce: false }), []);
    assert.deepStrictEqual([...this.gate.hosts], ["b"]);
    assert.strictEqual(this.gate.getParameters().enforce, false);
    assert.strictEqual(this.gate.computed, 2);
    // A parameter that is not in the configuration anymore has its default again
    this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(this.gate.getParameters().enforce, true);
    // Nothing is computed without a change
    this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(this.gate.computed, 3);
  }

  @test
  aRefusalKeepsTheFormerParameters() {
    this.change("Gate", { allowed: ["b"], key: "k1", enforce: false });
    let applied: any;
    const off = useCoreEvents("Webda.Configuration.Applied", evt => {
      applied = evt;
    });
    try {
      const messages = this.change("Gate", { allowed: ["*"], key: "k2" });
      assert.deepStrictEqual(messages, [
        "ERROR Gate refuses its new parameters and keeps the former ones: allowed cannot contain *"
      ]);
      const { allowed, key, enforce } = this.gate.getParameters();
      assert.deepStrictEqual({ allowed, key, enforce }, { allowed: ["b"], key: "k1", enforce: false });
      assert.deepStrictEqual([...this.gate.hosts], ["b"]);
      // The listeners are told about what changed only
      assert.ok(!("Gate" in applied.delta));
      assert.deepStrictEqual(applied.configuration.Gate.allowed, ["b"]);
      assert.deepStrictEqual((useCore() as any).configuration.Gate.allowed, ["b"]);
    } finally {
      off();
    }
    // The next value is accepted
    assert.deepStrictEqual(this.change("Gate", { allowed: ["c"], key: "k2" }), []);
    assert.strictEqual(this.gate.getParameters().key, "k2");
  }

  @test
  aServiceThatCannotGoBackIsReported() {
    this.gate.computeParameters = () => {
      throw new Error("broken");
    };
    const messages = this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(messages.length, 2);
    assert.match(messages[1], /^ERROR Gate cannot use its former parameters/);
    assert.deepStrictEqual(this.gate.getParameters().allowed, ["a"]);
  }

  @test
  startParametersWaitForTheNextStart() {
    const messages = this.change("Gate", { allowed: ["b"], key: "k1", address: "other" });
    assert.deepStrictEqual(messages, [
      "WARN The new value of address of Gate is only used once the application restarts"
    ]);
    assert.strictEqual(this.gate.getParameters().address, undefined);
    // Said once for a value
    assert.deepStrictEqual(this.change("Gate", { allowed: ["b"], address: "other" }), []);
    assert.strictEqual(this.change("Gate", { allowed: ["b"], address: "third" }).length, 1);
    assert.deepStrictEqual(this.gate.getParameters().allowed, ["b"]);
    // Removed or changed, the former value stays
    const store = this.add("Kept", new MemoryStore("Kept", { models: ["Webda/User"] } as any), {
      models: ["Webda/User"]
    });
    assert.match(this.change("Kept", { models: ["Webda/Ident"] }).join(), /new value of models of Kept/);
    assert.match(this.change("Kept", {}).join(), /new value of models of Kept/);
    assert.deepStrictEqual(store.getParameters().models, ["Webda/User"]);
  }

  @test
  servicesNotStartedAndForeignParameters() {
    // Only created: it computes its parameters when it is resolved
    const created = this.add("Created", new Gate("Created", new GateParameters().load({})), {}, false);
    assert.deepStrictEqual(this.change("Created", { allowed: ["*"], address: "a" }), []);
    assert.strictEqual(created.computed, 0);
    assert.strictEqual(created.getParameters().address, "a");
    // A class of parameters of its own
    const loaded: any[] = [];
    const foreign: any = new Gate("Foreign", <any>{
      load(params: any) {
        loaded.push(params);
        this.allowed = params.allowed;
      }
    });
    this.add("Foreign", foreign, {});
    this.change("Foreign", { allowed: ["b"] });
    assert.deepStrictEqual([...foreign.hosts], ["b"]);
    assert.match(this.change("Foreign", { allowed: ["*"] }).join(), /Foreign refuses/);
    assert.deepStrictEqual(foreign.parameters.allowed, ["b"]);
    assert.strictEqual(loaded.length, 3);
    // Without instance: it could not be created
    this.add("Absent", new Gate("Absent", new GateParameters()), {});
    (useCore().getServices() as any)["Absent"] = undefined;
    assert.deepStrictEqual(this.change("Absent", { allowed: ["b"] }), []);
  }

  @test
  aServiceThatIsNotAnObjectIsIgnored() {
    const core: any = useCore();
    const { applicationConfiguration } = core;
    core.applicationConfiguration = { ...applicationConfiguration, services: { Gate: { allowed: ["a"], key: "k1" } } };
    for (const value of [null, false]) {
      assert.deepStrictEqual(this.change("Gate", value), [
        `ERROR The new configuration of Gate is ${value} and not an object: ignored`
      ]);
      assert.deepStrictEqual(this.gate.getParameters().allowed, ["a"]);
    }
  }

  @test
  frameworkServicesFollow() {
    const router = useService("Router") as Router;
    const filters = () => router["_requestCORSFilters"].filter(filter => filter instanceof CorsOriginFilter);
    this.change("Router", { website: "https://a.io", csrfOrigins: "https://f.io" });
    assert.ok(filters().length === 1 && filters()[0].matches("https://a.io"));
    assert.ok(router["csrfOrigins"].matches("https://f.io"));
    this.change("Router", { website: "https://b.io" });
    assert.ok(filters().length === 1 && filters()[0].matches("https://b.io") && !filters()[0].matches("https://a.io"));
    assert.ok(!router["csrfOrigins"].matches("https://f.io"));
    this.change("Router", {});
    assert.strictEqual(filters().length, 0);

    const server = this.add("Web", new HttpServer("Web", new HttpServerParameters().load({})), {});
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), false);
    const node: any = { requestTimeout: 300000 };
    server["server"] = node;
    this.change("Web", { trustedProxies: ["10.0.0.0/8"], maxConnections: 12, requestTimeout: 0 });
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), true);
    assert.strictEqual(node.maxConnections, 12);
    assert.strictEqual(node.requestTimeout, 0);
    assert.match(this.change("Web", { port: 1234 }).join(), /new value of port of Web/);
    server["server"] = undefined as any;

    const certificates = this.add(
      "Certs",
      new ClientCertificateFilter("Certs", <any>new ServiceParameters().load({})),
      {
        paths: ["^/a"]
      }
    );
    this.change("Certs", { paths: ["^/b"] });
    assert.deepStrictEqual(certificates["patterns"], [/^\/b/]);
    assert.match(this.change("Certs", { paths: ["("] }).join(), /Certs refuses/);
    assert.deepStrictEqual(certificates["patterns"], [/^\/b/]);

    this.add("Logs", new LoggerService("Logs", <any>new ServiceParameters().load({})), {});
    this.change("Logs", { redaction: false });
    const off = useRedactor();
    this.change("Logs", {});
    assert.notStrictEqual(useRedactor(), off);
    assert.strictEqual((useRedactor() as any).enabled, true);
    const memory = new MemoryLoggerService("Memory", <any>new ServiceParameters().load({}));
    assert.deepStrictEqual(memory.getStartParameters(), ["logLevel", "limit"]);
    const start = (type: any) => new type("Test", new ServiceParameters()).getStartParameters();
    assert.deepStrictEqual(start(ConsoleLoggerService), ["logLevel", "format"]);
    assert.deepStrictEqual(start(FileLoggerService), ["logLevel", "file", "sizeLimit", "format"]);
    assert.deepStrictEqual(start(MigrationStore), ["models", "strict", "source", "target"]);
  }
}

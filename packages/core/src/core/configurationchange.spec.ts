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
import { OperationsTransport, OperationsTransportParameters } from "../services/operationstransport.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { AuditService, AuditServiceParameters } from "../services/audit.model.js";
import { PrometheusParameters, PrometheusService } from "../services/prometheus.service.js";
import { MemoryQueue, MemoryQueueParameters } from "../queues/memoryqueue.service.js";
import { registerOperation } from "./operations.js";
import { changeParameters } from "../test/parameterchanges.js";
import { FatalInitError } from "../errors/errors.js";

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
  /** A parameter that the service forgot to declare */
  region?: string;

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

  /** @override */
  getLiveParameters(): string[] {
    return ["allowed", "enforce", "key"];
  }
}

/** A service that must agree with Gate on the region */
class Partner extends Gate {
  /** Number of the computation to refuse */
  refused?: number;

  /** @override */
  computeParameters(): void {
    super.computeParameters();
    if (this.computed === this.refused) throw new Error("not again");
  }

  /** @override */
  checkDependencies(): void {
    const { region } = useService<any>("Gate").getParameters();
    if (region !== this.parameters.region) {
      throw Object.assign(new Error(`Partner needs the region ${this.parameters.region}`), { code: "REGION" });
    }
  }

  /** @override */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "region"];
  }
}

/** A transport that exposes its operations when it starts */
class StartTransport extends OperationsTransport {
  /** @override */
  exposeOperation(): void {}
}

@suite
class ConfigurationChangeTest extends WebdaApplicationTest {
  gate: Gate;
  /** Names of the services of the test */
  added: string[] = [];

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

  /** The next test does not change the services of this one */
  async afterEach() {
    const core: any = useCore();
    core.configuration = { ...core.configuration };
    for (const name of this.added.splice(0)) {
      delete core.configuration[name];
      delete core.services[name];
    }
    await super.afterEach();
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
    this.added.push(name);
    const { parameters } = core.applicationConfiguration;
    core.configuration = { ...core.configuration, [name]: { type: name, ...parameters, ...configuration } };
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
    return changeParameters({ [name]: values });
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
  async aChangeMustAgreeWithTheOtherServices() {
    const partner = this.add("Partner", new Partner("Partner", new GateParameters().load({})), {});
    const regions = () => [this.gate, partner].map(service => service.getParameters().region);
    const gate = { allowed: ["a"], key: "k1" };
    // The change of a service that another one cannot follow is refused, on the side that changes
    const refusal = (names: string, region?: string) =>
      `ERROR The new parameters of ${names} are refused, the former ones are kept: Partner needs the region ${region}`;
    assert.deepStrictEqual(changeParameters({ Gate: { ...gate, region: "eu", enforce: false } }), [refusal("Gate")]);
    assert.strictEqual(this.gate.getParameters().enforce, true);
    assert.deepStrictEqual(changeParameters({ Gate: gate, Partner: { region: "eu" } }), [refusal("Partner", "eu")]);
    assert.deepStrictEqual(regions(), [undefined, undefined]);
    assert.strictEqual((useCore() as any).configuration.Partner.region, undefined);
    // Both together are accepted
    const both = changeParameters({ Gate: { ...gate, region: "eu" }, Partner: { region: "eu" } });
    assert.ok(!both.some(message => message.startsWith("ERROR")), both.join());
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    // Two changes that do not agree: neither is applied
    const two = { Gate: { ...gate, region: "us" }, Partner: { region: "ca" } };
    assert.deepStrictEqual(changeParameters(two), [refusal("Gate, Partner", "ca")]);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    partner.refused = partner.computed + 3;
    assert.strictEqual(changeParameters(two).length, 2);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    // Only the one that does not agree is refused
    const messages = changeParameters({
      Gate: { ...gate, region: "eu", enforce: false },
      Partner: { region: "ca" }
    });
    assert.deepStrictEqual(messages, [refusal("Partner", "ca")]);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    assert.strictEqual(this.gate.getParameters().enforce, false);
    // What already fails does not refuse the other changes
    partner.getParameters().region = "none";
    assert.deepStrictEqual(changeParameters({ Gate: { ...gate, region: "eu" }, Partner: { region: "eu" } }), []);
    assert.strictEqual(this.gate.getParameters().enforce, true);
    // The start stops on the same check
    await assert.rejects(
      () => partner.init(),
      (err: any) => err instanceof FatalInitError && err.code === "REGION" && /region none/.test(err.message)
    );
    partner.checkDependencies = () => {
      throw new FatalInitError("fatal");
    };
    await assert.rejects(() => partner.init(), /^FatalInitError: fatal/);
  }

  @test
  aParameterThatIsNotDeclaredIsReported() {
    const warning =
      "WARN Gate may only use the new value of region once the application restarts: " +
      "its getLiveParameters() does not name what it follows";
    assert.deepStrictEqual(this.change("Gate", { allowed: ["b"], key: "k1", region: "eu" }), [warning]);
    assert.strictEqual(this.gate.getParameters().region, "eu");
    // Said for a change, not for a value that stays
    assert.deepStrictEqual(this.change("Gate", { allowed: ["c"], key: "k1", region: "eu" }), []);
    // Its removal is a change, a refused one is not
    assert.match(this.change("Gate", { allowed: ["*"], region: "us" }).join(), /^ERROR Gate refuses[^\n]*\*$/);
    assert.deepStrictEqual(this.change("Gate", { allowed: ["c"], key: "k1" }), [warning]);
    // Of an application service that declares nothing
    this.add("Plain", new (class extends Service {})("Plain", new ServiceParameters().load({})), {});
    assert.match(
      this.change("Plain", { size: 1, color: "red" }).join(),
      /Plain may only use the new value of size, color/
    );
  }

  @test
  operationsOfTheTransports() {
    const transport = this.add(
      "Transport",
      new StartTransport("Transport", new OperationsTransportParameters().load({})),
      {}
    );
    const messages = this.change("Transport", { operations: ["*", "!User.Delete"] });
    assert.deepStrictEqual(messages, [
      "WARN The new value of operations of Transport is only used once the application restarts: " +
        "an operation that it excludes is still served until then"
    ]);
    // The rules and the served operations still agree
    assert.deepStrictEqual(transport.getParameters().operations, ["*"]);
    const byId = this.add(
      "ById",
      new OperationIdTransport("ById", new OperationIdTransportParameters().load({ url: "/ops" })),
      { url: "/ops" }
    );
    registerOperation("Change.Test", { service: "ById", method: "list" });
    assert.ok(byId["isServed"]("Change.Test"));
    assert.deepStrictEqual(this.change("ById", { url: "/ops", operations: ["*", "!Change.Test"] }), []);
    assert.ok(!byId["isServed"]("Change.Test"));
  }

  @test
  async thePermissionToReadTheAuditFollows() {
    const audit = this.add(
      "Audit",
      new AuditService("Audit", new AuditServiceParameters().load({ readPermission: "roles CONTAINS 'support'" })),
      { readPermission: "roles CONTAINS 'support'" }
    );
    const can = (...roles: string[]) => {
      const session: any = { userId: "u", roles, isLogged: () => true };
      return audit.hasReadPermission(<any>{ getSession: () => session });
    };
    assert.deepStrictEqual([can("support"), can("admin")], [true, false]);
    assert.deepStrictEqual(this.change("Audit", { readPermission: "roles CONTAINS 'admin'" }), []);
    assert.deepStrictEqual([can("support"), can("admin")], [false, true]);
    assert.match(this.change("Audit", { readPermission: "roles CONTAINS" }).join(), /Audit refuses/);
    assert.deepStrictEqual([can("support"), can("admin")], [false, true]);
    this.change("Audit", {});
    assert.deepStrictEqual([can("support"), can("admin")], [false, false]);
    await audit.stop();
  }

  @test
  prometheusRefusesAnInvalidNetwork() {
    const parameters = () =>
      new PrometheusParameters().load({ includeNodeMetrics: false, includeRequestMetrics: false });
    const metrics = this.add("Metrics", new PrometheusService("Metrics", parameters()), {
      includeNodeMetrics: false,
      includeRequestMetrics: false
    });
    const base = { includeNodeMetrics: false, includeRequestMetrics: false };
    assert.deepStrictEqual(this.change("Metrics", { ...base, allowedSubnets: ["10.0.0.0/8"] }), []);
    assert.ok(metrics.isScraperAllowed("10.1.1.1") && !metrics.isScraperAllowed("192.168.1.1"));
    assert.match(this.change("Metrics", { ...base, allowedSubnets: ["10.0.0.0/99"] }).join(), /Metrics refuses/);
    assert.ok(metrics.isScraperAllowed("10.1.1.1") && !metrics.isScraperAllowed("192.168.1.1"));
    assert.match(this.change("Metrics", { ...base, portNumber: 9999, url: "/m" }).join(), /portNumber, url/);
  }

  @test
  queuesAndLoggersFollow() {
    const queue: any = this.add("Queue", new MemoryQueue("Queue", <any>new MemoryQueueParameters().load({})), {});
    assert.deepStrictEqual(this.change("Queue", { workerDelayer: { type: "linear", interval: 7 } }), []);
    assert.strictEqual(queue.delayer(1), 7);
    const output = useWorkerOutput();
    output.addLogProducerLine = false;
    this.add("Lines", new LoggerService("Lines", <any>new ServiceParameters().load({})), {});
    this.change("Lines", { addLogProducerLine: true });
    assert.strictEqual(output.addLogProducerLine, true);
    this.change("Lines", {});
    assert.strictEqual(output.addLogProducerLine, false);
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
    // Removed from the configuration, the limits of Node.js are back
    this.change("Web", {});
    assert.strictEqual(node.maxConnections, undefined);
    assert.strictEqual(node.requestTimeout, 300000);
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

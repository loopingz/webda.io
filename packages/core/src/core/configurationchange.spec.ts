import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useRedactor, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import { useCore, useService } from "./hooks.js";
import { useCoreEvents } from "../events/events.js";
import { SecretString } from "../services/cryptoservice.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { HttpServer, HttpServerParameters } from "../services/httpserver.service.js";
import { ClientCertificateFilter } from "../services/clientcertificatefilter.service.js";
import { LoggerService } from "../loggers/logger.js";
import { Router } from "../rest/router.service.js";
import { MemoryStore } from "../stores/memory.service.js";
import { CorsOriginFilter } from "../rest/originfilter.js";
import { OperationsTransport, OperationsTransportParameters } from "../services/operationstransport.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { AuditService, AuditServiceParameters } from "../services/audit.model.js";
import { PrometheusParameters, PrometheusService } from "../services/prometheus.service.js";
import { MemoryQueue, MemoryQueueParameters } from "../queues/memoryqueue.service.js";
import { registerOperation } from "./operations.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";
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
  /** Read at each use */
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
  /** Read once, when the service is resolved */
  endpoint?: string;

  /** @override */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.compute(params));
    this.endpoint = this.parameters.address;
    return this;
  }

  /**
   * Compute the hosts
   * @param params - the parameters
   */
  compute(params: GateParameters): void {
    this.computed++;
    this.hosts = new Set(params.allowed);
    if (this.hosts.has("*")) throw new Error("allowed cannot contain *");
  }
}

/** A service that must agree with Gate on the region */
class Partner extends Gate {
  /** Number of the computation to refuse */
  refused?: number;

  /** @override */
  compute(params: GateParameters): void {
    super.compute(params);
    if (this.computed === this.refused) throw new Error("not again");
  }

  /** @override */
  checkDependencies(): void {
    const { region } = useService<any>("Gate").getParameters();
    if (region !== this.parameters.region) {
      throw Object.assign(new Error(`Partner needs the region ${this.parameters.region}`), { code: "REGION" });
    }
  }
}

/** A service that connects to an address */
class Link extends Service<GateParameters> {
  /** What it opened and closed */
  events: string[] = [];
  /** Addresses that cannot be reached */
  unreachable: string[] = [];

  /** @override */
  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(async params => {
      const { address } = params;
      await new Promise(resolve => setTimeout(resolve, 5));
      if (this.unreachable.includes(address!)) throw new Error(`cannot reach ${address}`);
      this.events.push(`open ${address}`);
      return async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        this.events.push(`close ${address}`);
      };
    });
    return this;
  }
}

/** A service that still overrides the deprecated method */
class Legacy extends Service<GateParameters> {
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
}

/** A transport that exposes its operations when it starts */
class StartTransport extends OperationsTransport {
  /** @override */
  exposeOperation(): void {}
}

/**
 * @param service - the service name
 * @param names - its parameters
 * @returns the warning for the parameters that the service read at its start only
 */
function startWarning(service: string, names: string): string {
  return (
    `WARN ${service} may only use the new value of ${names} once the application restarts: ` +
    "it read it at its start, outside a parameters.with() callback"
  );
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
    this.gate = await this.add("Gate", new Gate("Gate", new GateParameters().load({ allowed: ["a"], key: "k1" })), {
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
   * Add a service and its configuration, and start it as the core does
   * @param name - the service name
   * @param service - the service
   * @param configuration - its configuration
   * @param state - how far the service goes: created only, resolved, or initialized too
   * @returns the service
   */
  async add<T extends Service>(
    name: string,
    service: T,
    configuration: any,
    state: "created" | "resolved" | "initialized" = "resolved"
  ): Promise<T> {
    const core: any = useCore();
    this.added.push(name);
    const { parameters } = core.applicationConfiguration;
    core.configuration = { ...core.configuration, [name]: { type: name, ...parameters, ...configuration } };
    this.registerService(service, name);
    if (state === "created") return service;
    service.resolve();
    if (state === "initialized") await service.init();
    ServiceParameters.started(service.getParameters());
    return service;
  }

  /**
   * Change the configuration of a service
   * @param name - the service name
   * @param values - its parameters
   * @returns the messages logged
   */
  change(name: string, values: any): Promise<string[]> {
    return changeParameters({ [name]: values });
  }

  @test
  async derivedValuesFollow() {
    assert.strictEqual(this.gate.computed, 1);
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["b"], enforce: false }), []);
    assert.deepStrictEqual([...this.gate.hosts], ["b"]);
    assert.strictEqual(this.gate.getParameters().enforce, false);
    assert.strictEqual(this.gate.computed, 2);
    // A parameter that is not in the configuration anymore has its default again
    await this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(this.gate.getParameters().enforce, true);
    // The callback did not read it: nothing is computed, as without a change
    assert.strictEqual(this.gate.computed, 2);
    await this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(this.gate.computed, 2);
  }

  @test
  async aRefusalKeepsTheFormerParameters() {
    await this.change("Gate", { allowed: ["b"], key: "k1", enforce: false });
    let applied: any;
    const off = useCoreEvents("Webda.Configuration.Applied", evt => {
      applied = evt;
    });
    try {
      const messages = await this.change("Gate", { allowed: ["*"], key: "k2" });
      assert.deepStrictEqual(messages, [
        "ERROR Gate refuses its new parameters and keeps the former ones: allowed cannot contain *"
      ]);
      const { allowed, key, enforce } = this.gate.getParameters();
      assert.deepStrictEqual({ allowed, key, enforce }, { allowed: ["b"], key: "k1", enforce: false });
      assert.deepStrictEqual([...this.gate.hosts], ["b"]);
      // The listeners are told about what changed only
      assert.ok(!("Gate" in applied.delta));
      assert.deepStrictEqual(applied.refused, ["Gate"]);
      assert.deepStrictEqual(applied.configuration.Gate.allowed, ["b"]);
      assert.deepStrictEqual((useCore() as any).configuration.Gate.allowed, ["b"]);
    } finally {
      off();
    }
    // The caller of the change is told who refused it
    assert.deepStrictEqual(await useCore().updateConfiguration({ services: { Gate: { allowed: ["*"] } } }), {
      refused: ["Gate"]
    });
    // The next value is accepted
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["c"], key: "k2" }), []);
    assert.strictEqual(this.gate.getParameters().key, "k2");
    assert.deepStrictEqual(await useCore().updateConfiguration({ services: { Gate: { allowed: ["d"] } } }), {
      refused: []
    });
    // Nothing to apply
    assert.deepStrictEqual(await useCore().updateConfiguration({ services: { Gate: { allowed: ["d"] } } }), {
      refused: []
    });
  }

  @test
  async aServiceThatCannotGoBackIsReported() {
    this.gate.compute = () => {
      throw new Error("broken");
    };
    const messages = await this.change("Gate", { allowed: ["b"] });
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0], "ERROR Gate refuses its new parameters and keeps the former ones: broken");
    assert.match(messages[1], /^ERROR Gate cannot use its former parameters/);
    assert.deepStrictEqual(this.gate.getParameters().allowed, ["a"]);
  }

  @test
  async aParameterReadAtStartIsAppliedWithAWarning() {
    const warning = startWarning("Gate", "address");
    assert.deepStrictEqual(getStartReads("Gate"), ["address"]);
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["b"], key: "k1", address: "other" }), [warning]);
    assert.strictEqual(this.gate.getParameters().address, "other");
    assert.strictEqual(this.gate.endpoint, undefined);
    assert.deepStrictEqual(this.gate.getParameters().allowed, ["b"]);
    // Said for a change, not for a value that stays
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["c"], address: "other" }), []);
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["c"], address: "third" }), [warning]);
    // Its removal is a change, a refused one is not
    assert.match(
      (await this.change("Gate", { allowed: ["*"], address: "fourth" })).join(),
      /^ERROR Gate refuses[^\n]*\*$/
    );
    assert.strictEqual(this.gate.getParameters().address, "third");
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["c"] }), [warning]);
    assert.strictEqual(this.gate.getParameters().address, undefined);

    const store = await this.add("Kept", new MemoryStore("Kept", { models: ["Webda/User"] } as any), {
      models: ["Webda/User"]
    });
    assert.deepStrictEqual(await this.change("Kept", { models: ["Webda/Ident"] }), [startWarning("Kept", "models")]);
    assert.deepStrictEqual(store.getParameters().models, ["Webda/Ident"]);
    assert.deepStrictEqual(await this.change("Kept", {}), [startWarning("Kept", "models")]);
    assert.ok(!store.getParameters().models?.includes("Webda/Ident"));
  }

  @test
  async aParameterReadAfterTheStartGivesNoWarning() {
    assert.strictEqual(this.gate.getParameters().region, undefined);
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["a"], key: "k1", region: "eu" }), []);
    assert.strictEqual(this.gate.getParameters().region, "eu");
    assert.deepStrictEqual(await this.change("Gate", { allowed: ["a"], key: "k1" }), []);
    assert.deepStrictEqual(getStartReads("Gate"), ["address"]);
    // A service that reads nothing when it starts
    await this.add("Plain", new (class extends Service {})("Plain", new ServiceParameters().load({})), {});
    assert.deepStrictEqual(await this.change("Plain", { size: 1, color: "red" }), []);
    assert.strictEqual((useService("Plain" as any) as any).getParameters().size, 1);
    assert.deepStrictEqual(getStartReads("Plain"), []);
  }

  @test
  async anAsynchronousCallbackIsAwaited() {
    const link = await this.add(
      "Link",
      new Link("Link", new GateParameters().load({ address: "a" })),
      { address: "a" },
      "initialized"
    );
    assert.deepStrictEqual(getStartReads("Link"), []);
    assert.deepStrictEqual(link.events, ["open a"]);
    assert.deepStrictEqual(await this.change("Link", { address: "b" }), []);
    assert.deepStrictEqual(link.events, ["open a", "close a", "open b"]);
    // A parameter that the callback did not read
    assert.deepStrictEqual(await this.change("Link", { address: "b", region: "eu" }), []);
    assert.deepStrictEqual(link.events, ["open a", "close a", "open b"]);

    link.unreachable = ["c"];
    link.events = [];
    assert.deepStrictEqual(await this.change("Link", { address: "c", region: "us" }), [
      "ERROR Link refuses its new parameters and keeps the former ones: cannot reach c"
    ]);
    const { address, region } = link.getParameters();
    assert.deepStrictEqual({ address, region }, { address: "b", region: "eu" });
    assert.deepStrictEqual(link.events, ["close b", "open b"]);
    assert.strictEqual((useCore() as any).configuration.Link.address, "b");

    link.unreachable = ["b", "c"];
    link.events = [];
    const messages = await this.change("Link", { address: "c" });
    assert.strictEqual(messages.length, 2);
    assert.match(messages[1], /^ERROR Link cannot use its former parameters/);
    assert.strictEqual(link.getParameters().address, "b");
    assert.deepStrictEqual(link.events, ["close b"]);
  }

  @test
  async aListReplacesTheFormerOne() {
    const core: any = useCore();
    const { applicationConfiguration } = core;
    core.applicationConfiguration = {
      ...applicationConfiguration,
      services: { Gate: { allowed: ["a", "b"], key: "k1" } }
    };
    try {
      assert.deepStrictEqual(await this.change("Gate", { allowed: ["c"] }), []);
      assert.deepStrictEqual(this.gate.getParameters().allowed, ["c"]);
      assert.deepStrictEqual([...this.gate.hosts], ["c"]);
      assert.deepStrictEqual(await this.change("Gate", { allowed: [] }), []);
      assert.strictEqual(this.gate.hosts.size, 0);
      await this.change("Gate", {});
      assert.deepStrictEqual([...this.gate.hosts], ["a", "b"]);
    } finally {
      core.applicationConfiguration = applicationConfiguration;
    }
  }

  @test
  async aChangeMustAgreeWithTheOtherServices() {
    const partner = await this.add("Partner", new Partner("Partner", new GateParameters().load({})), {});
    const regions = () => [this.gate, partner].map(service => service.getParameters().region);
    const gate = { allowed: ["a"], key: "k1" };
    // The change of a service that another one cannot follow is refused, on the side that changes
    const refusal = (names: string, region?: string) =>
      `ERROR The new parameters of ${names} are refused, the former ones are kept: Partner needs the region ${region}`;
    assert.deepStrictEqual(await changeParameters({ Gate: { ...gate, region: "eu", enforce: false } }), [
      refusal("Gate")
    ]);
    assert.strictEqual(this.gate.getParameters().enforce, true);
    assert.deepStrictEqual(await changeParameters({ Gate: gate, Partner: { region: "eu" } }), [
      refusal("Partner", "eu")
    ]);
    assert.deepStrictEqual(regions(), [undefined, undefined]);
    assert.strictEqual((useCore() as any).configuration.Partner.region, undefined);
    // Both together are accepted
    assert.deepStrictEqual(await changeParameters({ Gate: { ...gate, region: "eu" }, Partner: { region: "eu" } }), []);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    // Two changes that do not agree: neither is applied
    const two = { Gate: { ...gate, region: "us" }, Partner: { region: "ca" } };
    assert.deepStrictEqual(await changeParameters(two), [refusal("Gate, Partner", "ca")]);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    // Only the one that does not agree is refused
    const messages = await changeParameters({
      Gate: { ...gate, region: "eu", enforce: false },
      Partner: { region: "ca" }
    });
    assert.deepStrictEqual(messages, [refusal("Partner", "ca")]);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    assert.strictEqual(this.gate.getParameters().enforce, false);
    // A callback that refuses while the former parameters are given back
    partner.refused = partner.computed + 2;
    const again = await changeParameters({
      Gate: { ...gate, region: "us" },
      Partner: { region: "ca", allowed: ["p"] }
    });
    assert.strictEqual(again.length, 2, again.join("\n"));
    assert.match(again[0], /^ERROR Partner cannot use its former parameters/);
    assert.deepStrictEqual(regions(), ["eu", "eu"]);
    assert.strictEqual(partner.getParameters().allowed, undefined);
    // What already fails does not refuse the other changes
    partner.getParameters().region = "none";
    assert.deepStrictEqual(await changeParameters({ Gate: { ...gate, region: "eu" }, Partner: { region: "eu" } }), []);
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
  async operationsOfTheTransports() {
    const transport = await this.add(
      "Transport",
      new StartTransport("Transport", new OperationsTransportParameters().load({})),
      {},
      "initialized"
    );
    const byId = await this.add(
      "ById",
      new OperationIdTransport("ById", new OperationIdTransportParameters().load({ url: "/ops" })),
      { url: "/ops" }
    );
    registerOperation("Change.Test", { service: "ById", method: "list" });
    const excluded = { operations: ["*", "!Change.Test"] };
    assert.deepStrictEqual(await changeParameters({ Transport: excluded, ById: { url: "/ops" } }), [
      `${startWarning("Transport", "operations")}: an operation that it excludes is still served until then`
    ]);
    assert.deepStrictEqual(transport.getParameters().operations, ["*", "!Change.Test"]);
    assert.ok(byId["isServed"]("Change.Test"));
    assert.deepStrictEqual(await changeParameters({ Transport: excluded, ById: { url: "/ops", ...excluded } }), []);
    assert.ok(!byId["isServed"]("Change.Test"));
  }

  @test
  async thePermissionToReadTheAuditFollows() {
    const audit = await this.add(
      "Audit",
      new AuditService("Audit", new AuditServiceParameters().load({ readPermission: "roles CONTAINS 'support'" })),
      { readPermission: "roles CONTAINS 'support'" }
    );
    const can = (...roles: string[]) => {
      const session: any = { userId: "u", roles, isLogged: () => true };
      return audit.hasReadPermission(<any>{ getSession: () => session });
    };
    assert.deepStrictEqual([can("support"), can("admin")], [true, false]);
    assert.deepStrictEqual(await this.change("Audit", { readPermission: "roles CONTAINS 'admin'" }), []);
    assert.deepStrictEqual([can("support"), can("admin")], [false, true]);
    assert.match((await this.change("Audit", { readPermission: "roles CONTAINS" })).join(), /Audit refuses/);
    assert.deepStrictEqual([can("support"), can("admin")], [false, true]);
    await this.change("Audit", {});
    assert.deepStrictEqual([can("support"), can("admin")], [false, false]);
    await audit.stop();
  }

  @test
  async prometheusRefusesAnInvalidNetwork() {
    const parameters = () =>
      new PrometheusParameters().load({ includeNodeMetrics: false, includeRequestMetrics: false });
    const metrics = await this.add("Metrics", new PrometheusService("Metrics", parameters()), {
      includeNodeMetrics: false,
      includeRequestMetrics: false
    });
    const base = { includeNodeMetrics: false, includeRequestMetrics: false };
    assert.deepStrictEqual(await this.change("Metrics", { ...base, allowedSubnets: ["10.0.0.0/8"] }), []);
    assert.ok(metrics.isScraperAllowed("10.1.1.1") && !metrics.isScraperAllowed("192.168.1.1"));
    assert.match(
      (await this.change("Metrics", { ...base, allowedSubnets: ["10.0.0.0/99"] })).join(),
      /Metrics refuses/
    );
    assert.ok(metrics.isScraperAllowed("10.1.1.1") && !metrics.isScraperAllowed("192.168.1.1"));
    assert.deepStrictEqual(await this.change("Metrics", { ...base, portNumber: 9999, url: "/m" }), []);
    assert.strictEqual(metrics.getParameters().url, "/m");
    await metrics.stop();
  }

  @test
  async queuesAndLoggersFollow() {
    const queue: any = await this.add("Queue", new MemoryQueue("Queue", <any>new MemoryQueueParameters().load({})), {});
    assert.deepStrictEqual(await this.change("Queue", { workerDelayer: { type: "linear", interval: 7 } }), []);
    assert.strictEqual(queue.delayer(1), 7);
    const output = useWorkerOutput();
    output.addLogProducerLine = false;
    await this.add("Lines", new LoggerService("Lines", <any>new ServiceParameters().load({})), {});
    await this.change("Lines", { addLogProducerLine: true });
    assert.strictEqual(output.addLogProducerLine, true);
    await this.change("Lines", {});
    assert.strictEqual(output.addLogProducerLine, false);
  }

  @test
  async servicesNotStarted() {
    // Without instance: it could not be created
    await this.add("Absent", new Gate("Absent", new GateParameters()), {});
    (useCore().getServices() as any)["Absent"] = undefined;
    assert.deepStrictEqual(await this.change("Absent", { allowed: ["b"] }), []);
    // Only created: it computes what derives from its parameters when it is resolved
    const created = await this.add("Created", new Gate("Created", new GateParameters().load({})), {}, "created");
    assert.deepStrictEqual(await this.change("Created", { allowed: ["*"], address: "a" }), []);
    assert.strictEqual(created.computed, 0);
    assert.strictEqual(created.getParameters().address, "a");
    assert.throws(() => created.resolve(), /allowed cannot contain \*/);
  }

  @test
  async aComputeParametersOverrideStillFollows() {
    const legacy = await this.add("Legacy", new Legacy("Legacy", new GateParameters().load({ allowed: ["a"] })), {
      allowed: ["a"]
    });
    assert.deepStrictEqual(getStartReads("Legacy"), []);
    assert.deepStrictEqual(await this.change("Legacy", { allowed: ["b"] }), []);
    assert.deepStrictEqual([...legacy.hosts], ["b"]);
    assert.match((await this.change("Legacy", { allowed: ["*"] })).join(), /Legacy refuses/);
    assert.deepStrictEqual([...legacy.hosts], ["b"]);
    // It runs again for the parameters that it read only
    await this.change("Legacy", { allowed: ["b"], region: "eu" });
    assert.strictEqual(legacy.computed, 4);
    // A class of parameters of its own: it runs at each change
    const loaded: any[] = [];
    const foreign: any = new Legacy("Foreign", <any>{
      load(params: any) {
        loaded.push(params);
        this.allowed = params.allowed;
      }
    });
    await this.add("Foreign", foreign, {});
    await this.change("Foreign", { allowed: ["b"] });
    assert.deepStrictEqual([...foreign.hosts], ["b"]);
    assert.match((await this.change("Foreign", { allowed: ["*"] })).join(), /Foreign refuses/);
    assert.deepStrictEqual(foreign.parameters.allowed, ["b"]);
    assert.deepStrictEqual([...foreign.hosts], ["b"]);
    assert.strictEqual(loaded.length, 3);
  }

  @test
  async aServiceThatIsNotAnObjectIsIgnored() {
    const core: any = useCore();
    const { applicationConfiguration } = core;
    core.applicationConfiguration = { ...applicationConfiguration, services: { Gate: { allowed: ["a"], key: "k1" } } };
    for (const value of [null, false]) {
      assert.deepStrictEqual(await this.change("Gate", value), [
        `ERROR The new configuration of Gate is ${value} and not an object: ignored`
      ]);
      assert.deepStrictEqual(this.gate.getParameters().allowed, ["a"]);
    }
  }

  @test
  async frameworkServicesFollow() {
    const router = useService("Router") as Router;
    const filters = () => router["_requestCORSFilters"].filter(filter => filter instanceof CorsOriginFilter);
    await this.change("Router", { website: "https://a.io", csrfOrigins: "https://f.io" });
    assert.ok(filters().length === 1 && filters()[0].matches("https://a.io"));
    assert.ok(router["csrfOrigins"].matches("https://f.io"));
    await this.change("Router", { website: "https://b.io" });
    assert.ok(filters().length === 1 && filters()[0].matches("https://b.io") && !filters()[0].matches("https://a.io"));
    assert.ok(!router["csrfOrigins"].matches("https://f.io"));
    await this.change("Router", {});
    assert.strictEqual(filters().length, 0);

    const server = await this.add("Web", new HttpServer("Web", new HttpServerParameters().load({})), {});
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), false);
    const node: any = { requestTimeout: 300000 };
    server["server"] = node;
    await this.change("Web", { trustedProxies: ["10.0.0.0/8"], maxConnections: 12, requestTimeout: 0 });
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), true);
    assert.strictEqual(node.maxConnections, 12);
    assert.strictEqual(node.requestTimeout, 0);
    // Removed from the configuration, the defaults are back
    await this.change("Web", {});
    assert.strictEqual(node.maxConnections, 1000);
    assert.strictEqual(node.requestTimeout, 300000);
    await this.change("Web", { maxConnections: 0 });
    assert.strictEqual(node.maxConnections, undefined);
    server["server"] = undefined as any;
    assert.deepStrictEqual(await this.change("Web", { port: 1234 }), []);
    assert.strictEqual(server.getParameters().port, 1234);

    const certificates = await this.add(
      "Certs",
      new ClientCertificateFilter("Certs", <any>new ServiceParameters().load({ paths: ["^/a"] })),
      { paths: ["^/a"] }
    );
    assert.deepStrictEqual(
      certificates["patterns"]?.map(p => p.source),
      ["^/a"]
    );
    await this.change("Certs", { paths: ["^/b"] });
    assert.deepStrictEqual(
      certificates["patterns"]?.map(p => p.source),
      ["^/b"]
    );
    assert.match((await this.change("Certs", { paths: ["("] })).join(), /Certs refuses/);
    assert.deepStrictEqual(
      certificates["patterns"]?.map(p => p.source),
      ["^/b"]
    );

    await this.add("Logs", new LoggerService("Logs", <any>new ServiceParameters().load({})), {});
    await this.change("Logs", { redaction: false });
    const off = useRedactor();
    await this.change("Logs", {});
    assert.notStrictEqual(useRedactor(), off);
    assert.strictEqual((useRedactor() as any).enabled, true);
  }
}

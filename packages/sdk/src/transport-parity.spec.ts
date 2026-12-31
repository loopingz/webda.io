import {
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useCoreEvents,
  useModel,
  useParameters,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { useSchemaDefaults, type TestApplication } from "@webda/core/lib/test/objects.js";
import { GraphQLService } from "@webda/graphql";
import { GrpcService } from "@webda/grpc";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSdk } from "../test/compile.js";
import { SampleAppTest } from "../test/sample-app.js";
import type { SdkError } from "./client/errors.js";
import { GraphQLTransport } from "./client/graphql/index.js";
import { GrpcTransport } from "./client/grpc/index.js";
import { HttpTransport } from "./client/http.js";
import type { SdkGenerator } from "./sdkgenerator.service.js";

// The transports are added to the application without the module of their package
useSchemaDefaults(join(import.meta.dirname, "../../grpc"));
useSchemaDefaults(join(import.meta.dirname, "../../graphql"));

const protoDir = mkdtempSync(join(tmpdir(), "webda-sdk-parity-"));
const protoFile = join(protoDir, "app.proto");

/** The transports compared */
const TRANSPORTS = ["rest", "graphql", "grpc"] as const;
type TransportName = (typeof TRANSPORTS)[number];

/** What one step did: what the client got, and the operation events of the server */
type Outcome = { answer: unknown; events: string[] };

/**
 * A model operation of `sample-app` gives the same answer and emits the same operation events whichever transport
 * carries it: REST, GraphQL and gRPC all call the operation a DomainService registered
 */
@suite
class TransportParityTest extends SampleAppTest {
  static dir: string;
  static sdk: any;
  static port: number;
  static closers: (() => unknown)[] = [];
  /** Operations the authorizer of the test refuses */
  static refused = new Set<string>();
  static authorizer: OperationAuthorizer = async (_context, operationId) =>
    !TransportParityTest.refused.has(operationId);
  extraServices = {
    HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
    MainStore: { type: "Webda/MemoryStore", models: ["WebdaDemo/Company", "WebdaDemo/User"] },
    GraphQL: { type: "Webda/GraphQLService", exposeMe: false },
    Grpc: { type: "Webda/GrpcService", protoFile, operations: ["Company.*", "Companies.*"] }
  };

  /**
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GraphQLService", GraphQLService);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    const grpc = useService("Grpc" as any) as unknown as GrpcService;
    await grpc.build();
    grpc.loadDefinitions();
    const http: any = useService("HttpServer" as any);
    await http.start("127.0.0.1", 0);
    for (let i = 0; i < 500 && !http.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
    TransportParityTest.port = http.server.address().port;
    TransportParityTest.dir = writeSdk(await useService<SdkGenerator>("SdkGenerator" as any).files());
    TransportParityTest.sdk = await import(join(TransportParityTest.dir, "index.ts"));
    registerOperationAuthorizer(TransportParityTest.authorizer);
  }

  async afterAll(): Promise<void> {
    unregisterOperationAuthorizer(TransportParityTest.authorizer);
    for (const close of TransportParityTest.closers) await close();
    if (TransportParityTest.dir) rmSync(TransportParityTest.dir, { recursive: true, force: true });
    rmSync(protoDir, { recursive: true, force: true });
    await super.afterAll();
  }

  /**
   * @returns a fetch over HTTP/2: the server speaks h2c for gRPC
   */
  fetch(): typeof fetch {
    return (async (url: string, init: any = {}) => {
      const session = connect(`http://127.0.0.1:${TransportParityTest.port}`);
      try {
        const target = new URL(url);
        const request = session.request({
          ":method": init.method ?? "GET",
          ":path": `${target.pathname}${target.search}`,
          "content-type": "application/json"
        });
        request.end(init.body);
        const [headers] = await once(request, "response");
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        return new Response(body.length ? body : null, {
          status: headers[":status"],
          headers: { "content-type": String(headers["content-type"] ?? "application/json") }
        });
      } finally {
        session.close();
      }
    }) as any;
  }

  /**
   * @param name - the transport
   * @returns a client of the generated SDK over this transport only
   */
  client(name: TransportName): any {
    const baseUrl = `http://127.0.0.1:${TransportParityTest.port}`;
    const fetch = this.fetch();
    const transport = {
      rest: () => new HttpTransport({ baseUrl, fetch }),
      graphql: () => new GraphQLTransport({ url: `${baseUrl}/graphql`, fetch }),
      grpc: () => new GrpcTransport({ address: `127.0.0.1:${TransportParityTest.port}`, protoFile })
    }[name]();
    TransportParityTest.closers.push(() => (transport as { close?: () => unknown }).close?.());
    return TransportParityTest.sdk.createClient({ transports: [transport] });
  }

  /**
   * Run a step and record the operation events it emits on the server
   * @param step - the step
   * @param uuid - the key of the object of the scenario, replaced in what is compared
   * @returns what the client got and what the server emitted
   */
  async observe(step: () => Promise<unknown>, uuid?: string): Promise<Outcome> {
    const events: string[] = [];
    const record =
      (name: string) =>
      ({ operationId, error, dryRun }: { operationId: string; error?: any; dryRun?: boolean }) => {
        const status = error?.getResponseCode?.();
        events.push(`${name} ${operationId}${status ? ` ${status}` : ""}${dryRun ? " dry" : ""}`);
      };
    const stops = (
      ["BeforeOperation", "OperationSuccess", "OperationFailure", "OperationRefused", "OperationDryRun"] as const
    ).map(name => useCoreEvents(`Webda.${name}`, record(name) as any));
    let answer: unknown;
    try {
      answer = await step();
    } catch (err) {
      answer = { error: (err as SdkError).status };
    } finally {
      stops.forEach(stop => stop());
    }
    return { answer: JSON.parse(JSON.stringify(answer ?? null).replaceAll(uuid ?? "\0", "<uuid>")), events };
  }

  /**
   * What a client sees of a company, without what differs from an object to another
   * @param company - the company
   * @returns its name and permissions
   */
  static seen(company: any): unknown {
    return company && { name: company.name, permissions: company.permissions ?? [] };
  }

  /**
   * The scenario, on one transport
   * @param name - the transport
   * @returns the outcome of each step, by name
   */
  async scenario(name: TransportName): Promise<Record<string, Outcome>> {
    const api = this.client(name);
    const { seen, refused } = TransportParityTest;
    const Company: any = useModel("WebdaDemo/Company");
    const outcomes: Record<string, Outcome> = {};
    const label = `Parity ${name}`;
    let uuid = "";

    outcomes.create = await this.observe(async () => {
      const created = await api.Company.create({ name: label, permissions: ["PRODUCT_1"] });
      uuid = created.uuid;
      return seen(created);
    });
    const steps: Record<string, () => Promise<unknown>> = {
      get: async () => seen(await api.Company.get(uuid, { cache: "reload" })),
      query: async () => (await api.Company.query(`name = '${label}'`)).results.map(seen),
      update: async () => seen(await api.Company.update(uuid, { name: label, permissions: ["PRODUCT_2"] })),
      getMissing: () => api.Company.get(`missing-${name}`, { cache: "reload" }),
      updateMissing: () => api.Company.update(`missing-${name}`, { name: label }),
      deleteMissing: () => api.Company.delete(`missing-${name}`),
      invalidCreate: () => api.Company.create({ name: label, permissions: ["NOT_A_PRODUCT"] })
    };
    for (const [step, run] of Object.entries(steps)) {
      outcomes[step] = await this.observe(run, uuid);
    }

    // Refused by an authorizer: the same answer, and nothing runs
    const guarded: Record<string, () => Promise<unknown>> = {
      "Company.Get": steps.get,
      "Companies.Query": steps.query,
      "Company.Create": () => api.Company.create({ name: `${label} refused` }),
      "Company.Update": steps.update,
      "Company.Delete": () => api.Company.delete(uuid)
    };
    for (const [operation, run] of Object.entries(guarded)) {
      refused.add(operation);
      try {
        outcomes[`refused ${operation}`] = await this.observe(run, uuid);
      } finally {
        refused.delete(operation);
      }
    }
    assert.strictEqual((await Company.query(`name = '${label} refused'`)).results.length, 0);
    assert.deepStrictEqual(
      (await Company.ref(uuid).get()).permissions,
      ["PRODUCT_2"],
      "a refused update writes nothing"
    );

    // Refused by the model, on the object
    const { canAct } = Company.prototype;
    Company.prototype.canAct = async function refuse(this: any, _context: unknown, action: string) {
      return !(this.name === label && ["get", "update", "delete"].includes(action));
    };
    try {
      for (const step of ["get", "query", "update"]) {
        outcomes[`unreadable ${step}`] = await this.observe(steps[step], uuid);
      }
      outcomes["unreadable delete"] = await this.observe(() => api.Company.delete(uuid), uuid);
    } finally {
      Company.prototype.canAct = canAct;
    }

    // Dry: the writes are checked and not done, the reads run
    const parameters: any = useParameters();
    const { dryRun } = parameters;
    parameters.dryRun = { enabled: true };
    try {
      outcomes["dry get"] = await this.observe(steps.get, uuid);
      outcomes["dry query"] = await this.observe(steps.query, uuid);
      for (const [step, run] of Object.entries({
        "dry create": () => api.Company.create({ name: `${label} dry` }),
        "dry update": () => api.Company.update(uuid, { name: `${label} dry` }),
        "dry delete": () => api.Company.delete(uuid)
      })) {
        // What a client receives for a call that did not run is the business of each transport
        outcomes[step] = { ...(await this.observe(run, uuid)), answer: "dry" };
      }
    } finally {
      parameters.dryRun = dryRun;
    }
    assert.strictEqual((await Company.query(`name = '${label} dry'`)).results.length, 0, "a dry write writes nothing");

    outcomes.delete = await this.observe(async () => (await api.Company.delete(uuid)) ?? null, uuid);
    outcomes.getDeleted = await this.observe(steps.get, uuid);
    return Object.fromEntries(
      Object.entries(outcomes).map(([step, outcome]) => [
        step,
        JSON.parse(JSON.stringify(outcome).replaceAll(name, "<transport>"))
      ])
    );
  }

  @test
  async modelOperationsAreTheSameOnEveryTransport() {
    const outcomes: Record<string, Record<string, Outcome>> = {};
    for (const name of TRANSPORTS) {
      outcomes[name] = await this.scenario(name);
    }
    const { rest } = outcomes;
    // The scenario is the expected one on REST
    assert.deepStrictEqual(rest.get, {
      answer: { name: "Parity <transport>", permissions: ["PRODUCT_1"] },
      events: ["BeforeOperation Company.Get", "OperationSuccess Company.Get"]
    });
    assert.deepStrictEqual(rest.query.events, ["BeforeOperation Companies.Query", "OperationSuccess Companies.Query"]);
    assert.deepStrictEqual(rest.getMissing, {
      answer: { error: 404 },
      events: ["BeforeOperation Company.Get", "OperationFailure Company.Get 404"]
    });
    assert.deepStrictEqual(rest["refused Company.Update"], {
      answer: { error: 403 },
      events: ["OperationRefused Company.Update 403", "OperationFailure Company.Update 403"]
    });
    assert.deepStrictEqual(rest["unreadable query"].answer, []);
    assert.deepStrictEqual(rest["dry delete"].events, [
      "BeforeOperation Company.Delete dry",
      "OperationDryRun Company.Delete",
      "OperationSuccess Company.Delete dry"
    ]);
    for (const name of ["graphql", "grpc"] as const) {
      for (const step of Object.keys(rest)) {
        assert.deepStrictEqual(outcomes[name][step], rest[step], `${step} over ${name}`);
      }
    }
  }

  /**
   * A query that does not parse is the fault of the client everywhere, and a failure of the operation
   */
  @test
  async anInvalidQueryIsRefusedOnEveryTransport() {
    const outcomes: Record<string, Outcome> = {};
    for (const name of TRANSPORTS) {
      const api = this.client(name);
      outcomes[name] = await this.observe(() => api.Company.query(`name = `));
      assert.deepStrictEqual(outcomes[name].answer, { error: 400 }, name);
      assert.strictEqual(outcomes[name].events.at(-1), "OperationFailure Companies.Query 400", name);
    }
    // REST and GraphQL parse the query to prepare the input: it is refused before the operation starts. gRPC hands it
    // to the operation, which starts and fails
    assert.deepStrictEqual(outcomes.rest.events, ["OperationFailure Companies.Query 400"]);
    assert.deepStrictEqual(outcomes.graphql.events, outcomes.rest.events);
    assert.deepStrictEqual(outcomes.grpc.events, ["BeforeOperation Companies.Query", ...outcomes.rest.events]);
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useCore } from "./hooks.js";
import { WebdaApplicationTest } from "../test/application.js";
import type { TestApplication } from "../test/objects.js";
import { getStartReads } from "../test/parameterchanges.js";
import { BinaryService } from "../services/binary.service.js";

/** A binary service that stores nothing */
class NoBinary extends BinaryService {
  /** @override */
  async store(): Promise<void> {}

  /** @override */
  async getUsageCount(): Promise<number> {
    return 0;
  }

  /** @override */
  async delete(): Promise<void> {}

  /** @override */
  async _get(): Promise<any> {}

  /** @override */
  async cascadeDelete(): Promise<void> {}
}

/**
 * Parameters that each framework service of the application below reads only when it starts: a change of one of them
 * is applied with a warning
 *
 * A parameter that a service starts to read in its constructor, its `resolve()` or its `init()` has to be read in a
 * `parameters.with()` callback, or to be added here because the service cannot follow it. What a service reads depends
 * on its configuration: the specification of a service tells what it reads with another one.
 */
const START_READS: Record<string, string[]> = {
  // Its read operations are registered once
  Audit: ["exposeReadOperations"],
  // The attributes of the models are bound once
  Binary: ["models"],
  Certificates: [],
  // Its lease is taken with these values
  Cluster: ["instanceId", "leaseDuration", "leaseName", "renewInterval"],
  // It reads the configuration that gives the parameters of the others
  Configuration: ["default", "sources"],
  Console: [],
  CryptoService: ["url"],
  // The operations of the models are registered once
  Domain: ["models", "operations"],
  Features: [],
  File: [],
  Mapper: [],
  Memory: [],
  // The names of the metrics are given once
  Metrics: ["includeNodeMetrics", "labels", "prefix"],
  // What a store owns and reads from is given to the models and to the other services once
  Migrating: [
    "aggregationFallback",
    "autoStart",
    "explicitModels",
    "maxGroups",
    "models",
    "source",
    "strict",
    "target",
    "typeCheck"
  ],
  Notifications: [],
  // Its routes are registered once
  Operations: ["openapi", "url"],
  Queue: [],
  Registry: ["aggregationFallback", "maxGroups", "models", "persistence", "typeCheck"],
  Relations: [],
  Resources: ["openapi", "rootRedirect", "url"],
  Rest: ["exposeOpenAPI", "operations"],
  Router: [],
  SessionManager: [],
  Source: ["models", "persistence", "strict", "typeCheck"],
  Target: ["models", "persistence", "strict", "typeCheck"],
  TokenService: [],
  Web: []
};

@suite
class CoreParameterChangesTest extends WebdaApplicationTest {
  dir = mkdtempSync(join(tmpdir(), "webda-parameters-"));

  /** @override */
  getTestConfiguration(): any {
    writeFileSync(join(this.dir, "index.html"), "<html></html>");
    writeFileSync(join(this.dir, "configuration.json"), JSON.stringify({ services: {}, parameters: {} }));
    return {
      parameters: { ignoreBeans: true },
      services: {
        Audit: { type: "Webda/AuditService" },
        Binary: { type: "Test/NoBinary", models: { "*": ["*"] } },
        Certificates: { type: "Webda/ClientCertificateFilter" },
        Cluster: { type: "Webda/StoreClusterService" },
        Configuration: { type: "Webda/FileConfiguration", source: join(this.dir, "configuration.json") },
        Console: { type: "Webda/ConsoleLogger", logLevel: "ERROR" },
        Domain: { type: "Webda/DomainService" },
        Features: { type: "Webda/FeatureFlags" },
        File: { type: "Webda/FileLogger", file: join(this.dir, "application.log") },
        Memory: { type: "Webda/MemoryLogger" },
        Metrics: { type: "Webda/PrometheusService" },
        Migrating: { type: "Webda/MigrationStore", source: "Source", target: "Target", autoStart: false },
        Notifications: { type: "Webda/MultiNotificationService", senders: [] },
        Operations: { type: "Webda/OperationsTransport" },
        Queue: { type: "Webda/MemoryQueue" },
        Relations: { type: "Webda/RelationIntegrity" },
        Resources: { type: "Webda/ResourceService", folder: this.dir, url: "/static" },
        Rest: { type: "Webda/RESTOperationsTransport" },
        Source: { type: "Webda/MemoryStore", models: ["Webda/User"] },
        Target: { type: "Webda/MemoryStore", models: ["Webda/User"] },
        Web: { type: "Webda/HttpServer", port: 0 }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Test/NoBinary", NoBinary);
  }

  /** @override */
  async afterEach() {
    await super.afterEach();
    rmSync(this.dir, { recursive: true, force: true });
  }

  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(useCore().getFailedServices(), { critical: [], accessory: [] });
    const names = Object.keys(useCore().getServices()).sort();
    assert.deepStrictEqual(Object.fromEntries(names.map(name => [name, getStartReads(name)])), START_READS);
  }
}

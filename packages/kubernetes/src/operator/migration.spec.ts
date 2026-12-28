import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { CoreModel, ServiceParameters, useModel } from "@webda/core";
import * as k8s from "@kubernetes/client-node";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeApiServer } from "../../test/apiserver.js";
import { FORMER } from "../../test/former.js";
import { KubernetesCrdExporter } from "../services/crdexporter.service.js";
import { KubernetesStore, KubernetesStoreParameters } from "../stores/kubernetesstore.service.js";
import { KubernetesOperator, KubernetesOperatorParameters } from "./operator.service.js";

/** What the application created outside, by the identifier it keeps in the resource */
const outside = new Set<string>();
const calls: string[] = [];

/**
 * Model whose clean-up needs the identifier that `reconcile` stored
 */
class Site extends CoreModel {
  declare uuid: string;
  _externalId?: string;

  async reconcile() {
    calls.push(`reconcile ${this._externalId}`);
    if (this._externalId) return;
    outside.add("created-again");
    await (this as any).patch({ _externalId: "created-again" });
  }

  async finalize() {
    calls.push(`finalize ${this._externalId}`);
    outside.delete(this._externalId!);
  }
}

const GROUP = "test.webda.io";
const KEY = `${GROUP}/sites/default/acme`;

/**
 * Wait until the condition holds
 * @param condition - checked every 5ms
 */
async function until(condition: () => boolean): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 20000) throw new Error("Timeout waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

@suite
class MigrationTest extends WebdaApplicationTest {
  declare api: FakeApiServer;
  declare config: any;
  store?: KubernetesStore;
  running?: KubernetesOperator;
  logs: string[] = [];

  async beforeEach() {
    await super.beforeEach();
    outside.clear();
    outside.add("ext-1");
    calls.length = 0;
    this.logs = [];
    const string = { type: "string" };
    this.registerModel(Site as any, "Test/Site", {
      Identifier: "Test/Site",
      Plural: "Sites",
      PrimaryKey: ["uuid"],
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      Schemas: {
        Input: {
          type: "object",
          additionalProperties: false,
          required: ["uuid", "name"],
          properties: { uuid: string, name: string }
        },
        Stored: {
          type: "object",
          additionalProperties: false,
          required: ["uuid", "name"],
          properties: { uuid: string, name: string, _externalId: { ...string, readOnly: true } }
        }
      }
    } as any);
    this.api = new FakeApiServer();
    this.config = await this.api.start();
    // As an earlier version left the cluster
    this.api.define(FORMER.crd);
    this.api.resources.set(KEY, structuredClone(FORMER.resource) as any);
    const metadata = this.stored.metadata;
    metadata.managedFields = [
      { manager: "webda", operation: "Update", fieldsV1: { "f:spec": { "f:name": {}, "f:_externalId": {} } } },
      { manager: "webda", operation: "Update", subresource: "status", fieldsV1: { "f:status": {} } }
    ];
    this.api.resourceVersion = 100;
  }

  async afterEach() {
    await this.stopApplication();
    await this.api.stop();
  }

  /**
   * @returns the resource in the storage of the API server, with what its definition hides
   */
  get stored(): any {
    return this.api.resources.get(KEY);
  }

  /**
   * @returns the Ready condition
   */
  get ready(): any {
    return this.stored?.status?.conditions?.find((c: any) => c.type === "Ready");
  }

  /**
   * @returns the repository of the sites
   */
  get sites(): any {
    return this.store!.getRepository(useModel("Test/Site"));
  }

  /**
   * Configure the store, as the commands use it
   * @param params - its parameters
   * @returns the store, not initialized
   */
  async configure(params: any): Promise<KubernetesStore> {
    this.store = await this.registerService(
      new KubernetesStore(
        "sites",
        new KubernetesStoreParameters().load({ config: this.config, group: GROUP, models: ["Test/Site"], ...params })
      )
    ).resolve();
    return this.store;
  }

  /**
   * Start the application
   * @param params - the parameters of the store
   */
  async startApplication(params: any = {}): Promise<void> {
    await (await this.configure(params)).init();
    const operator = await this.registerService(
      new KubernetesOperator(
        "operator",
        new KubernetesOperatorParameters().load({
          config: this.config,
          models: ["Test/Site"],
          leaderElection: false,
          finalizer: "test.webda.io/finalizer",
          maxBackoff: 20
        })
      )
    )
      .resolve()
      .init();
    this.stub(operator, "log").callsFake(
      (level: any, ...args: any[]) => void this.logs.push([level, ...args].join(" "))
    );
    this.running = operator;
    await operator.start();
  }

  /**
   * Stop the application
   */
  async stopApplication(): Promise<void> {
    await this.running?.stop();
    this.running = undefined;
    for (const name of ["sites", "operator"]) delete this.webda.getServices()[name];
  }

  /**
   * @returns the commands
   */
  get commands(): KubernetesCrdExporter {
    const exporter = new KubernetesCrdExporter("exporter", new ServiceParameters().load({}));
    this.stub(exporter, "log").callsFake(
      (level: any, ...args: any[]) => void this.logs.push([level, ...args].join(" "))
    );
    return exporter;
  }

  /**
   * `webda kubernetes crd export`, then `kubectl apply`
   * @param params - the parameters of the store
   */
  async exportAndApply(params: any = {}): Promise<void> {
    await this.configure(params);
    const target = mkdtempSync(join(tmpdir(), "webda-crds-"));
    try {
      await this.commands.crdExport(target);
      this.api.define(k8s.loadYaml(readFileSync(join(target, `sites.${GROUP}.yaml`), "utf8")));
    } finally {
      rmSync(target, { recursive: true });
      delete this.webda.getServices()["sites"];
    }
  }

  /**
   * The steps of the guide, up to the deletion of the object
   */
  async followTheGuide(): Promise<void> {
    const migration = { serverFieldsFromSpec: true };
    // 1. The definition with the parameter: nothing is hidden from the earlier version, still running
    await this.exportAndApply(migration);
    const seen = (this.api as any).decode(`${GROUP}/sites/default`, this.stored);
    assert.strictEqual(seen.spec._externalId ?? seen.status._externalId, "ext-1");
    // 2. The new version, with the parameter
    await this.startApplication(migration);
    await until(() => this.stored.status.webdaModel === "Test/Site" && this.ready.status === "True");
    // 3. Every resource
    await this.commands.crdMigrate();
    assert.ok(this.logs.includes("INFO sites: 1 resources have their server fields in their status"));
    assert.deepStrictEqual(this.stored.spec, { name: "Acme" });
    assert.strictEqual(this.stored.status._externalId, "ext-1");
    await until(() => this.stored.status.observedGeneration === this.stored.metadata.generation);
    await this.stopApplication();
    // 4. Without the parameter, then the definition without the fields
    await this.startApplication();
    await this.commands.crdInstall();
    const { spec } = this.api.resources.get(`apiextensions.k8s.io/customresourcedefinitions//sites.${GROUP}`)!.spec
      .versions[0].schema.openAPIV3Schema.properties;
    assert.deepStrictEqual(Object.keys(spec.properties), ["name"]);
    await this.sites.patch("acme", { name: "Acme Corp" });
    await until(() => this.stored.status.observedGeneration === this.stored.metadata.generation);
    assert.strictEqual(this.ready.status, "True");
    assert.strictEqual((await this.sites.get("acme"))._externalId, "ext-1");
    await this.sites.delete("acme");
    await until(() => this.stored === undefined);
    assert.ok(
      calls.every(call => call.endsWith(" ext-1")),
      calls.join()
    );
    assert.strictEqual(calls.at(-1), "finalize ext-1");
    assert.deepStrictEqual([...outside], [], "nothing is left behind nor created again");
  }

  /**
   * The application neither handled the object nor lost its field
   */
  async refused(): Promise<void> {
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(this.stored.spec._externalId, "ext-1");
    await this.stopApplication();
  }

  @test({ timeout: 30000 })
  async inTheOrderOfTheGuide() {
    await this.followTheGuide();
  }

  @test({ timeout: 30000 })
  async applicationBeforeTheDefinition() {
    // Without the parameter: the resource says what to do
    await this.startApplication();
    await until(() => this.ready.status === "False");
    assert.strictEqual(this.ready.reason, "NotMigrated");
    assert.match(this.ready.message, /serverFieldsFromSpec: true.*crd migrate/);
    // A save keeps the value it does not read
    await this.sites.patch("acme", { name: "Changed" });
    assert.deepStrictEqual(this.stored.spec, { name: "Changed", _externalId: "ext-1" });
    await this.sites.patch("acme", { name: "Acme" });
    // Deleted meanwhile: not cleaned up as if it had created nothing
    await this.sites.delete("acme");
    const count = this.logs.length;
    await until(() => this.logs.length > count + 2);
    assert.ok(this.stored.metadata.deletionTimestamp);
    await this.refused();
    delete this.stored.metadata.deletionTimestamp;
    // With the parameter: it does not start, the definition has no place for the field
    await assert.rejects(this.startApplication({ serverFieldsFromSpec: true }), /hides or refuses fields/);
    await this.refused();
    await this.followTheGuide();
  }

  @test({ timeout: 30000 })
  async lastDefinitionFirst() {
    await this.exportAndApply();
    const { resourceVersion } = this.stored.metadata;
    await this.startApplication();
    await until(() => this.logs.some(line => line.includes("hides or refuses fields")));
    // Any write would remove the hidden value from the storage: there is none
    await assert.rejects(this.sites.patch("acme", { name: "Changed" }), /nothing is written/);
    assert.strictEqual(this.stored.metadata.resourceVersion, resourceVersion);
    await this.refused();
    await assert.rejects(this.startApplication({ serverFieldsFromSpec: true }), /hides or refuses fields/);
    await this.refused();
    await this.followTheGuide();
  }

  @test({ timeout: 30000 })
  async definitionChangedUnderTheMigration() {
    // Applied while the application starts, before it wrote anything
    await this.exportAndApply({ serverFieldsFromSpec: true });
    await (await this.configure({ serverFieldsFromSpec: true })).init();
    await this.exportAndApply();
    await (await this.configure({ serverFieldsFromSpec: true })).resolve();
    await assert.rejects(this.sites.patch("acme", { name: "Changed" }), /nothing is written/);
    await assert.rejects(this.commands.crdMigrate(), /nothing is written/);
    await this.refused();
    await this.followTheGuide();
  }

  @test({ timeout: 30000 })
  async installBeforeTheMigration() {
    await this.configure({});
    await assert.rejects(this.commands.crdInstall(), /is not replaced: it would hide fields that 1 resources.*"acme"/);
    await assert.rejects(this.startApplication({ installCrds: true }), /is not replaced/);
    await assert.rejects(this.commands.crdMigrate(), /No store has/);
    await assert.rejects(this.store!.migrateServerFields(), /to migrate its resources/);
    await this.refused();
    // With the parameter, the application installs the definition of the migration itself
    await this.startApplication({ installCrds: true, serverFieldsFromSpec: true });
    await until(() => this.stored.status._externalId === "ext-1" && this.stored.spec._externalId === undefined);
    await this.stopApplication();
    await this.followTheGuide();
  }

  @test({ timeout: 30000 })
  async valueAlreadyLost() {
    // The earlier version wrote the resource under the last definition
    delete this.stored.spec._externalId;
    delete this.stored.metadata.managedFields;
    await this.exportAndApply();
    await this.startApplication();
    await until(() => this.ready.reason === "NotMigrated");
    assert.deepStrictEqual(calls, []);
    await this.stopApplication();
    // The migration names it, to be checked
    await this.exportAndApply({ serverFieldsFromSpec: true });
    await this.configure({ serverFieldsFromSpec: true });
    await this.commands.crdMigrate();
    assert.match(this.logs.at(-1)!, /^WARN sites: 1 resources reconciled before have none of these fields.*"acme"/);
    delete this.stored.status.webdaModel;
    await this.startApplication({ serverFieldsFromSpec: true });
    await until(() => calls.length > 0);
    assert.ok(this.logs.some(line => line.includes("it has none of the fields only the application writes")));
  }

  @test({ timeout: 30000 })
  async cutAtAnyWrite() {
    await this.exportAndApply({ serverFieldsFromSpec: true });
    const former = structuredClone(this.stored);
    const handle = (this.api as any).handle;
    for (const change of [
      () => this.sites.patch("acme", { name: "Changed" }),
      () => this.commands.crdMigrate(),
      async () => this.sites.update(await this.sites.get("acme"))
    ]) {
      let done = false;
      for (let writes = 0; !done; writes++) {
        assert.ok(writes < 10);
        this.api.resources.set(KEY, structuredClone(former));
        await this.configure({ serverFieldsFromSpec: true });
        let count = 0;
        // Down from this write on
        (this.api as any).handle = function down(this: any, req: any, res: any, body: any) {
          if (req.method === "PUT" && !req.url.includes("dryRun") && count++ >= writes) {
            return this.send(res, 500, this.status(500, "InternalError", "down"));
          }
          return handle.call(this, req, res, body);
        };
        done = await change().then(
          () => true,
          () => false
        );
        (this.api as any).handle = handle;
        const { spec, status } = this.stored;
        assert.strictEqual(status._externalId ?? spec._externalId, "ext-1", `cut after ${writes} writes`);
        assert.strictEqual((await this.sites.get("acme"))._externalId, "ext-1");
        await this.stopApplication();
      }
      assert.deepStrictEqual(Object.keys(this.stored.spec), ["name"]);
    }
  }

  @test
  async checkOfTheDefinition() {
    await this.exportAndApply({ serverFieldsFromSpec: true });
    const repository = async () =>
      (await this.configure({ serverFieldsFromSpec: true })).createRepository(useModel("Test/Site")) as any;
    // The type of the check is refused: the field is declared
    let sites = await repository();
    this.api.failures = [422, 422];
    await sites.checkDefinition(this.stored);
    assert.strictEqual(sites.definitionChecked, true);
    // Unknown
    sites = await repository();
    this.api.failures = [500];
    await assert.rejects(sites.checkDefinition(this.stored));
    // A definition without status
    this.api.failures = [422, 404];
    await assert.rejects(sites.checkDefinition(this.stored), /hides or refuses fields/);
    // Changed during the check at start: done again before the first write
    this.api.failures = [{ method: "PUT", code: 409 }];
    await (await this.configure({ serverFieldsFromSpec: true })).init();
    this.api.failures = [{ method: "PUT", code: 500 }];
    await assert.rejects((await this.configure({ serverFieldsFromSpec: true })).init());
    // A concurrent change of the resource
    sites = await repository();
    await sites.checkDefinition(this.stored);
    this.api.failures = [{ method: "PUT", code: 409 }];
    assert.strictEqual((await sites.migrate("acme")).status._externalId, "ext-1");
    // A resource deleted by somebody else's finalizer is not of this operator
    this.stored.metadata.finalizers = ["other/finalizer"];
    this.stored.metadata.deletionTimestamp = new Date().toISOString();
    await this.startApplication();
    await (this.running as any).controllers[0].process("acme");
    assert.deepStrictEqual(calls, []);
    await this.stopApplication();
    // Nothing to check without a resource
    this.api.resources.delete(KEY);
    await (await this.configure({ serverFieldsFromSpec: true })).init();
    // Nor to migrate without a field that only the application writes
    this.stub(this.store!, "getServerFields").returns([]);
    assert.deepStrictEqual(await this.store!.migrateServerFields(), { resources: 0, empty: [] });
  }
}

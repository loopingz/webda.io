import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { CoreModel, CronService, ServiceParameters, useModel, WebdaError } from "@webda/core";
import * as k8s from "@kubernetes/client-node";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KubernetesClusterService, KubernetesClusterServiceParameters } from "../services/cluster.service.js";
import { KubernetesCrdExporter } from "../services/crdexporter.service.js";
import { FakeApiServer } from "../../test/apiserver.js";
import { KubernetesStore, KubernetesStoreParameters } from "../stores/kubernetesstore.service.js";
import { CustomResources } from "../stores/resources.js";
import { getKubernetesApiClient } from "../utils/client.js";
import { setCondition } from "./controller.js";
import { KubernetesOperator, KubernetesOperatorParameters } from "./operator.service.js";

/**
 * Reconciled model, its behavior set by the test
 */
class Tenant extends CoreModel {
  declare uuid: string;
  name?: string;
  ready?: boolean;
  /** reconcile calls: `<uuid>:<name>` */
  static calls: string[] = [];
  static finalized: string[] = [];
  static behavior: (tenant: Tenant) => Promise<any> = async () => {};

  async reconcile() {
    Tenant.calls.push(`${this.uuid}:${this.name}`);
    return Tenant.behavior(this);
  }

  async finalize() {
    Tenant.finalized.push(this.uuid);
  }
}

/**
 * Reconciled model not stored in a KubernetesStore
 */
class Orphan extends CoreModel {
  async reconcile() {}
}

/**
 * Stored model without reconcile
 */
class Plain extends CoreModel {
  declare uuid: string;
}

const GROUP = "test.webda.io";

/**
 * Wait until the condition holds
 * @param condition - checked every 5ms
 */
async function until(condition: () => boolean): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 5000) throw new Error("Timeout waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/**
 * Wait a few event loop turns, for events that should not happen
 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 50));
}

@suite
class KubernetesOperatorTest extends WebdaApplicationTest {
  declare api: FakeApiServer;
  declare config: any;
  declare store: KubernetesStore;
  operators: KubernetesOperator[] = [];
  /** Lets a clean-up end */
  checked: boolean = false;

  async beforeEach() {
    await super.beforeEach();
    this.operators = [];
    Tenant.calls = [];
    Tenant.finalized = [];
    Tenant.behavior = async () => {};
    for (const [model, name] of [
      [Tenant, "Test/Tenant"],
      [Plain, "Test/Plain"],
      [Orphan, "Test/Orphan"]
    ] as const) {
      this.registerModel(model as any, name, {
        Identifier: name,
        Plural: `${name}s`,
        PrimaryKey: ["uuid"],
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        Schemas: {
          Stored: {
            type: "object",
            properties: { uuid: { type: "string" }, name: { type: "string" }, ready: { type: "boolean" } }
          }
        }
      } as any);
    }
    this.api = new FakeApiServer();
    this.config = await this.api.start();
    this.store = await this.registerService(
      new KubernetesStore(
        "tenants",
        new KubernetesStoreParameters().load({
          config: this.config,
          group: GROUP,
          models: ["Test/Tenant", "Test/Plain"],
          statusFields: { "Test/Tenant": ["ready"] }
        })
      )
    )
      .resolve()
      .init();
  }

  async afterEach() {
    for (const operator of this.operators) await operator.stop();
    for (const name of ["tenants", ...this.operators.map(o => o.getName())]) {
      delete this.webda.getServices()[name];
    }
    await this.api.stop();
  }

  /**
   * An operator of the tenants
   * @param params - other parameters
   * @param name - the service name
   * @returns the operator, initialized
   */
  async operator(params: any = {}, name: string = "operator"): Promise<KubernetesOperator> {
    const operator = await this.registerService(
      new KubernetesOperator(
        name,
        new KubernetesOperatorParameters().load({
          config: this.config,
          models: ["Test/Tenant"],
          leaderElection: false,
          finalizer: `${GROUP}/finalizer`,
          ...params
        })
      )
    )
      .resolve()
      .init();
    this.operators.push(operator);
    return operator;
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  async whatIsOnlyReadAtTheStart() {
    const operator = await this.operator({ autoStart: true, leaderElection: true });
    assert.deepStrictEqual(ServiceParameters.getStartReads(operator.getParameters() as any).sort(), [
      "autoStart",
      "concurrency",
      "config",
      "context",
      "finalizer",
      "leaderElection",
      "leaseDuration",
      "leaseName",
      "leaseNamespace",
      "leaseRetryPeriod",
      "maxBackoff",
      "maxRetries",
      "models",
      "resyncPeriod",
      "timeout"
    ]);
  }

  @test
  async startsAgainAfterAFailedStart() {
    let failures = 1;
    class Failing extends KubernetesOperator {
      /** @override */
      protected createControllers() {
        const controllers = super.createControllers();
        const [controller] = controllers;
        const start = controller.start.bind(controller);
        controller.start = async () => {
          if (failures-- > 0) throw new Error("not ready");
          await start();
        };
        return controllers;
      }
    }
    const operator = this.registerService(
      new Failing(
        "failing",
        new KubernetesOperatorParameters().load({
          config: this.config,
          models: ["Test/Tenant"],
          leaderElection: false,
          autoStart: true
        })
      )
    ).resolve();
    this.operators.push(operator);
    await assert.rejects(() => operator.init(), /not ready/);
    await operator.retryInit();
    await this.tenants.create({ uuid: "again", name: "one" });
    await until(() => Tenant.calls.length > 0);
    await settle();
    assert.deepStrictEqual(Tenant.calls, ["again:one"]);
  }

  /**
   * @returns the tenants repository
   */
  get tenants(): any {
    return this.store.getRepository(useModel("Test/Tenant"));
  }

  /**
   * Stored resource of a tenant
   * @param uuid - the tenant key
   * @returns the resource
   */
  resource(uuid: string): any {
    return this.api.resources.get(`${GROUP}/tenants/default/${uuid}`);
  }

  /**
   * @param uuid - the tenant key
   * @returns the Ready condition of a tenant
   */
  ready(uuid: string): any {
    return this.resource(uuid)?.status?.conditions?.find((c: any) => c.type === "Ready");
  }

  @test
  params() {
    assert.throws(() => new KubernetesOperatorParameters().load({}), /needs the models to reconcile/);
    const params = new KubernetesOperatorParameters().load({ models: ["A/B"] });
    assert.strictEqual(params.concurrency, 1);
    assert.strictEqual(params.resyncPeriod, 300000);
    assert.strictEqual(params.leaderElection, true);
    assert.strictEqual(params.autoStart, false);
  }

  @test
  async invalidModels() {
    await assert.rejects(async () => (await this.operator({ models: ["Test/Plain"] })).start(), /has no reconcile/);
    this.operators = [];
    await assert.rejects(
      async () => (await this.operator({ models: ["Test/Orphan"] }, "other")).start(),
      /is not stored in a KubernetesStore/
    );
    this.operators = [];
  }

  @test
  crdHasTheOperatorStatus() {
    const crd = this.store.getCrd(useModel("Test/Tenant"));
    const status = crd.spec.versions[0].schema.openAPIV3Schema.properties!.status;
    assert.deepStrictEqual(Object.keys(status.properties!), [
      "ready",
      "webdaModel",
      "observedGeneration",
      "conditions"
    ]);
    // A model without reconcile has no status
    assert.strictEqual(
      this.store.getCrd(useModel("Test/Plain")).spec.versions[0].schema.openAPIV3Schema.properties!.status,
      undefined
    );
  }

  @test
  async reconcilesOncePerGeneration() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await this.operator({ autoStart: true });
    await until(() => this.ready("acme")?.status === "True");
    let resource = this.resource("acme");
    assert.strictEqual(resource.status.observedGeneration, 1);
    assert.deepStrictEqual(resource.metadata.finalizers, [`${GROUP}/finalizer`]);
    assert.strictEqual(this.ready("acme").reason, "Reconciled");
    // Its own status writes and the finalizer do not trigger a reconcile
    await settle();
    assert.deepStrictEqual(Tenant.calls, ["acme:Acme"]);

    // A spec change is reconciled
    await this.tenants.patch("acme", { name: "Acme Corp" });
    await until(() => this.resource("acme").status.observedGeneration === 2);
    assert.deepStrictEqual(Tenant.calls, ["acme:Acme", "acme:Acme Corp"]);
    // A status change is not
    await this.tenants.patch("acme", { ready: true });
    await settle();
    assert.strictEqual(Tenant.calls.length, 2);
    resource = this.resource("acme");
    assert.strictEqual(resource.status.ready, true);
    assert.strictEqual(resource.status.observedGeneration, 2, "the store keeps the operator status");

    // A reconcile writing the status of its object does not loop
    Tenant.behavior = async tenant => tenant.patch({ ready: false });
    await this.tenants.patch("acme", { name: "Acme Inc" });
    await until(() => this.resource("acme").status.ready === false);
    await settle();
    assert.strictEqual(Tenant.calls.length, 3);
    // Resync reconciles every object again
    (this.operators[0] as any).controllers[0].resync();
    await until(() => Tenant.calls.length === 4);
  }

  @test
  async failuresAreRetried() {
    let failures = 2;
    Tenant.behavior = async () => {
      if (failures-- > 0) throw new Error(`Provisioning failed ${failures}`);
    };
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const operator = await this.operator({ maxBackoff: 20 });
    // The metrics are global: count from now
    const count = async (result: string) =>
      (await (operator as any).metrics.reconcile_total.get()).values.find(
        (v: any) => v.labels.model === "Test/Tenant" && v.labels.result === result
      )?.value ?? 0;
    const before = { error: await count("error"), success: await count("success") };
    await operator.start();
    await until(() => this.ready("acme")?.status === "False");
    assert.match(this.ready("acme").message, /^Internal error, see the log of the operator/);
    assert.strictEqual(this.ready("acme").reason, "ReconcileError");
    await until(() => this.ready("acme")?.status === "True");
    assert.strictEqual(Tenant.calls.length, 3);
    assert.strictEqual((await count("error")) - before.error, 2);
    assert.strictEqual((await count("success")) - before.success, 1);
  }

  @test
  async errorsInTheStatus() {
    const operator = await this.operator({ maxBackoff: 10 });
    const logs: any[][] = [];
    this.stub(operator, "log").callsFake((...args: any[]) => void logs.push(args));
    const failure = new Error("connect postgres://admin:password@db.internal:5432/x refused");
    Tenant.behavior = async () => {
      throw failure;
    };
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await operator.start();
    await until(() => logs.length >= 2);
    const { message, reason } = this.ready("acme");
    assert.strictEqual(reason, "ReconcileError");
    const id = message.match(/^Internal error, see the log of the operator with the identifier ([0-9a-f-]{36})$/)?.[1];
    assert.ok(id, message);
    // The details are in the log, with the identifier, kept while the error is the same
    for (const [level, text, err] of logs) {
      assert.strictEqual(level, "WARN");
      assert.ok(text.includes(id), text);
      assert.strictEqual(err, failure);
    }
    // The API server not answering has no status to write
    (operator as any).controllers[0].options.onError("acme", failure, 10);
    assert.strictEqual(logs.at(-1)![1], "Reconcile of Test/Tenant acme failed, retry in 10ms");
    // An error made for the user, of a bounded size
    for (const [error, expected] of [
      [new WebdaError.BadRequest("The plan does not exist"), /^The plan does not exist$/],
      [new WebdaError.ServiceUnavailable("db.internal is down"), /^Internal error/],
      [new WebdaError.BadRequest("a".repeat(5000)), /^a{1024}$/]
    ] as const) {
      const previous = this.ready("acme").message;
      Tenant.behavior = async () => {
        throw error;
      };
      await until(() => this.ready("acme").message !== previous);
      assert.match(this.ready("acme").message, expected);
    }
  }

  @test
  async failedCleanUp() {
    const operator = await this.operator({ maxBackoff: 10, autoStart: true });
    let failures = 0;
    const finalize = this.stub(Tenant.prototype, "finalize").callsFake(async () => {
      if (failures++ === 0) throw new Error("db.internal is down");
      await until(() => this.checked);
    });
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await until(() => this.ready("acme")?.status === "True");
    await this.tenants.delete("acme");
    await until(() => failures === 2);
    assert.strictEqual(this.ready("acme").reason, "FinalizeError");
    assert.match(this.ready("acme").message, /^Internal error/);
    this.checked = true;
    finalize.restore();
    await until(() => this.resource("acme") === undefined);
    await until(() => (operator as any).controllers[0].failures.size === 0);
  }

  @test
  async resourceOfAUserIsChecked() {
    const tenant: any = useModel("Test/Tenant");
    const string = { type: "string" };
    this.registerModel(tenant, "Test/Tenant", {
      ...tenant.Metadata,
      Schemas: {
        Input: {
          type: "object",
          properties: { uuid: { ...string, format: "uuid" }, name: string, ready: { type: "boolean" } },
          required: ["uuid", "name", "ready"],
          additionalProperties: false
        },
        Stored: {
          type: "object",
          properties: { uuid: string, name: string, ready: { type: "boolean" }, _owner: { ...string, readOnly: true } }
        }
      }
    });
    const operator = await this.operator({ autoStart: true });
    const logs: string[] = [];
    this.stub(operator, "log").callsFake((level: any, ...args: any[]) => void logs.push([level, ...args].join(" ")));
    const seen: any[] = [];
    Tenant.behavior = async (object: any) => void seen.push(object._owner);
    // As written by a user with kubectl
    const external = (operator as any).controllers[0].resources;
    const resource = (name: string, spec: any) => ({
      apiVersion: `${GROUP}/v1`,
      kind: "Tenant",
      metadata: { name },
      spec
    });
    const condition = (name: string, type: string) =>
      this.resource(name)?.status?.conditions?.find((c: any) => c.type === type);
    await external.create(resource("acme", { name: "Acme", _owner: "admin", ready: true }));
    await until(() => this.ready("acme")?.status === "True");
    assert.deepStrictEqual(seen, [undefined]);
    assert.strictEqual(condition("acme", "FieldsAccepted").status, "False");
    assert.strictEqual(
      condition("acme", "FieldsAccepted").message,
      'Only the application sets these fields, they are ignored: "_owner", "ready"'
    );

    await external.create(resource("bad", { name: 12, other: "x" }));
    await until(() => this.ready("bad") !== undefined);
    assert.strictEqual(this.ready("bad").reason, "InvalidResource");
    assert.match(this.ready("bad").message, /\/name must be string/);
    assert.match(this.ready("bad").message, /\/ must NOT have additional properties: "other"/);
    assert.ok(!/uuid|ready/.test(this.ready("bad").message), "the key and the status fields are not in the spec");
    await until(() => logs.some(line => line.startsWith("WARN Test/Tenant bad: ")));
    await (operator as any).controllers[0].process("bad");
    assert.strictEqual(logs.filter(line => line.includes("must be string")).length, 1);
    assert.strictEqual(Tenant.calls.length, 1);
    // Corrected
    for (const name of ["acme", "bad"]) {
      await external.replace({ ...this.resource(name), spec: { name: "Good" } });
      await until(() => this.resource(name).status.observedGeneration === 2 && this.ready(name).status === "True");
    }
    assert.strictEqual(condition("acme", "FieldsAccepted").status, "True");
    // Nothing required
    tenant.Metadata.Schemas.Input = { type: "object", properties: { name: string }, additionalProperties: false };
    assert.strictEqual((operator as any).controllers[0].validate(this.resource("bad"), "Test/Tenant"), undefined);
    // An object that became invalid is still cleaned up
    await external.replace({ ...this.resource("bad"), spec: { name: 12 } });
    await until(() => this.ready("bad").reason === "InvalidResource");
    await external.delete("bad");
    await until(() => this.resource("bad") === undefined);
    assert.deepStrictEqual(Tenant.finalized, ["bad"]);
  }

  @test
  async requeueAfter() {
    Tenant.behavior = async () => (Tenant.calls.length < 3 ? { requeueAfter: 10 } : undefined);
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await this.operator({ autoStart: true });
    await until(() => Tenant.calls.length === 3);
    await settle();
    assert.strictEqual(Tenant.calls.length, 3);
  }

  @test
  async finalizer() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await this.operator({ autoStart: true });
    await until(() => this.ready("acme")?.status === "True");
    // The API server only marks it for deletion while the finalizer is there
    await this.tenants.delete("acme");
    await until(() => this.resource("acme") === undefined);
    assert.deepStrictEqual(Tenant.finalized, ["acme"]);
    assert.strictEqual(Tenant.calls.length, 1);
  }

  /**
   * Change the model annotation of a tenant, as a user who can only write the resource
   * @param uuid - the tenant key
   * @param model - the annotation, removed when undefined
   * @param metadata - other metadata to set
   */
  annotate(uuid: string, model: string | undefined, metadata: any = {}): void {
    const resource = this.resource(uuid);
    const { "webda.io/model": _previous, ...annotations } = resource.metadata.annotations ?? {};
    resource.metadata = {
      ...resource.metadata,
      ...metadata,
      annotations: { ...annotations, ...(model ? { "webda.io/model": model } : {}) },
      resourceVersion: `${++this.api.resourceVersion}`
    };
    (this.api as any).notify(`${GROUP}/tenants/default`, "MODIFIED", resource);
  }

  /**
   * @param uuid - the tenant key
   * @returns the condition on the model of a tenant
   */
  accepted(uuid: string): any {
    return this.resource(uuid)?.status?.conditions?.find((c: any) => c.type === "ModelAccepted");
  }

  @test
  async finalizedWhateverTheAnnotationSays() {
    for (const uuid of ["other", "unknown", "former"]) await this.tenants.create({ uuid, name: uuid });
    await this.operator({ autoStart: true });
    for (const uuid of ["other", "unknown", "former"]) await until(() => this.ready(uuid)?.status === "True");
    await settle();
    // Handled by a version that did not record the model
    delete this.resource("former").status.webdaModel;
    const deletionTimestamp = new Date().toISOString();
    this.annotate("other", "Test/Plain", { deletionTimestamp });
    this.annotate("unknown", "Nope/Nope", { deletionTimestamp });
    this.annotate("former", "Nope/Nope", { deletionTimestamp });
    await until(() => !["other", "unknown", "former"].some(uuid => this.resource(uuid)));
    assert.deepStrictEqual(Tenant.finalized.sort(), ["former", "other", "unknown"]);
  }

  @test
  async modelIsFixedAtCreation() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const operator = await this.operator({ autoStart: true });
    await until(() => this.ready("acme")?.status === "True");
    await settle();
    assert.strictEqual(this.resource("acme").status.webdaModel, "Test/Tenant");
    assert.strictEqual(this.accepted("acme"), undefined);
    const logs: string[] = [];
    this.stub(operator, "log").callsFake((level: any, ...args: any[]) => void logs.push([level, ...args].join(" ")));
    this.annotate("acme", "Test/Plain");
    await until(() => this.accepted("acme")?.status === "False");
    assert.strictEqual(this.accepted("acme").reason, "ModelChanged");
    assert.match(this.accepted("acme").message, /the resource stays a Test\/Tenant/);
    await settle();
    assert.deepStrictEqual(
      logs.map(line => line.slice(0, 27)),
      ["WARN Test/Tenant acme: The "]
    );
    // Its next specs are still reconciled, as a tenant, by the store too
    this.resource("acme").spec = { name: "Acme 2" };
    this.annotate("acme", "Test/Plain", { generation: 2 });
    await until(() => Tenant.calls.includes("acme:Acme 2"));
    assert.ok((await this.tenants.get("acme")) instanceof Tenant);
    // Put back
    this.annotate("acme", "Test/Tenant");
    await until(() => this.accepted("acme")?.status === "True");
  }

  @test
  async definitionWithoutTheModel() {
    const operator = await this.operator({ autoStart: true });
    const ctrl = (operator as any).controllers[0];
    const logs: string[] = [];
    this.stub(operator, "log").callsFake((level: any, ...args: any[]) => void logs.push([level, ...args].join(" ")));
    const replaceStatus = ctrl.resources.replaceStatus.bind(ctrl.resources);
    ctrl.resources.replaceStatus = async (body: any) => {
      const { webdaModel: _pruned, ...status } = body.status;
      return replaceStatus({ ...body, status });
    };
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    await until(() => this.ready("acme")?.status === "True");
    assert.match(logs[0], /The CustomResourceDefinition tenants.test.webda.io does not keep the model/);
  }

  @test
  async resourcesSharedByModels() {
    class Premium extends Tenant {
      /** @override */
      async finalize() {
        Tenant.finalized.push(`premium:${this.uuid}`);
      }
    }
    class Basic extends Tenant {}
    const metadata = (name: string, model: any) => ({
      Identifier: name,
      Plural: `${name}s`,
      PrimaryKey: ["uuid"],
      Ancestors: [model],
      Subclasses: [],
      Relations: {},
      Schemas: {}
    });
    this.registerModel(Premium as any, "Test/Premium", metadata("Test/Premium", Tenant) as any);
    this.registerModel(Basic as any, "Test/Basic", metadata("Test/Basic", Tenant) as any);
    const root = useModel("Test/Tenant") as any;
    this.registerModel(root, "Test/Tenant", { ...root.Metadata, Subclasses: [Premium, Basic] });
    const store = await this.registerService(
      new KubernetesStore(
        "tenants",
        new KubernetesStoreParameters().load({ config: this.config, group: GROUP, models: ["Test/Tenant"] })
      )
    )
      .resolve()
      .init();
    const operator = await this.operator({ models: ["Test/Premium", "Test/Basic"] });
    await operator.start();
    const [premium, basic] = (operator as any).controllers;
    const resource = (model: string | undefined, extra: any = {}, status?: any) => ({
      metadata: { name: "a", annotations: model ? { "webda.io/model": model } : undefined, ...extra },
      status
    });
    const finalizers = { finalizers: [`${GROUP}/finalizer`] };
    const models = (r: any) => [premium.modelOf(r), basic.modelOf(r)];
    assert.deepStrictEqual(models(resource("Test/Premium")), ["Test/Premium", undefined]);
    assert.deepStrictEqual(models(resource("Test/Basic")), [undefined, "Test/Basic"]);
    // The recorded model wins
    assert.deepStrictEqual(models(resource("Test/Basic", {}, { webdaModel: "Test/Premium" })), [
      "Test/Premium",
      undefined
    ]);
    // One that does not exist any more does not
    assert.deepStrictEqual(models(resource("Test/Basic", {}, { webdaModel: "Test/Gone" })), [undefined, "Test/Basic"]);
    // The model of another operator, unless this one already handled the resource
    assert.deepStrictEqual(models(resource("Test/Tenant")), [undefined, undefined]);
    assert.deepStrictEqual(models(resource(undefined, finalizers)), ["Test/Premium", undefined]);
    assert.deepStrictEqual(models(resource("Test/Tenant", finalizers, { webdaModel: "Test/Tenant" })), [
      undefined,
      undefined
    ]);
    // Told once
    assert.deepStrictEqual(models(resource("Test/Gone")), [null, undefined]);

    await store.getRepository(Premium as any).create({ uuid: "p", name: "P" } as any);
    await until(() => this.ready("p")?.status === "True");
    // The ones of another operator are left alone
    await store.getRepository(root).create({ uuid: "t", name: "T" });
    await until(() => premium.informer.get("t", "default") !== undefined);
    premium.resync();
    await premium.process("t");
    assert.strictEqual(this.resource("t").status, undefined);
    this.annotate("p", "Test/Basic", { deletionTimestamp: new Date().toISOString() });
    await until(() => this.resource("p") === undefined);
    assert.deepStrictEqual(Tenant.finalized, ["premium:p"]);
  }

  @test
  async restartSkipsReconciledObjects() {
    await this.tenants.create({ uuid: "done", name: "Done" });
    await this.tenants.create({ uuid: "failed", name: "Failed" });
    const conditions = (status: "True" | "False") => setCondition(undefined, { type: "Ready", status });
    for (const [uuid, status] of [
      ["done", "True"],
      ["failed", "False"]
    ] as const) {
      const resource = this.resource(uuid);
      resource.status = { observedGeneration: resource.metadata.generation, conditions: conditions(status) };
    }
    await this.operator({ autoStart: true });
    await until(() => Tenant.calls.length === 1);
    await settle();
    assert.deepStrictEqual(Tenant.calls, ["failed:Failed"]);
  }

  @test
  async leaderElection() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const params = { leaderElection: true, leaseDuration: 1000, leaseRetryPeriod: 20, leaseName: "tenants" };
    const first = await this.operator(params, "first");
    const second = await this.operator(params, "second");
    await first.start();
    await second.start();
    await until(() => Tenant.calls.length === 1);
    assert.strictEqual(
      this.api.resources.get("coordination.k8s.io/leases/default/tenants")?.spec.holderIdentity !== undefined,
      true
    );
    // Only the leader reconciles
    await this.tenants.patch("acme", { name: "Acme 2" });
    await until(() => Tenant.calls.length === 2);
    await settle();
    assert.strictEqual(Tenant.calls.length, 2);
    // The other one takes over when the leader stops
    (first as any).elector.callbacks.onError?.(new Error("leader warn"));
    await first.stop();
    await until(() => (second as any).elector.leading);
    await this.tenants.patch("acme", { name: "Acme 3" });
    await until(() => Tenant.calls.length === 3);

    // Controller process/update 404 and non-404/409 error paths
    const ctrl = (second as any).controllers[0];
    const origGet = ctrl.resources.get.bind(ctrl.resources);
    const origReplace = ctrl.resources.replace.bind(ctrl.resources);
    try {
      ctrl.resources.get = async () => {
        throw new k8s.ApiException(404, "not found", undefined, {});
      };
      await ctrl.process("missing");
      await ctrl.update("missing", () => true);

      ctrl.resources.get = async () => {
        throw new Error("get 500");
      };
      await assert.rejects(() => ctrl.process("err"), /get 500/);
      await assert.rejects(() => ctrl.update("err", () => true), /get 500/);

      ctrl.resources.get = async () => ({ metadata: { name: "x" } });
      ctrl.resources.replace = async () => {
        throw new k8s.ApiException(404, "not found", undefined, {});
      };
      await ctrl.update("x", () => true);

      ctrl.resources.replace = async () => {
        throw new Error("replace 500");
      };
      await assert.rejects(() => ctrl.update("x", () => true), /replace 500/);
    } finally {
      ctrl.resources.get = origGet;
      ctrl.resources.replace = origReplace;
    }
  }

  @test
  async ignoresResourcesOfOtherModels() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const operator = await this.operator({ autoStart: true });
    await until(() => this.ready("acme")?.status === "True");
    const ctrl = (operator as any).controllers[0];
    // A resource of the same kind holding an object of a model the controller does not reconcile
    const external = new CustomResources(getKubernetesApiClient({ config: this.config }, k8s.CustomObjectsApi), {
      group: GROUP,
      version: "v1",
      plural: "tenants",
      kind: "Tenant",
      namespace: "default"
    });
    await external.create({
      apiVersion: `${GROUP}/v1`,
      kind: "Tenant",
      metadata: { name: "foreign", annotations: { "webda.io/model": "Test/Unknown" } },
      spec: { name: "Foreign" }
    } as any);
    await until(() => ctrl.informer.get("foreign", "default") !== undefined);
    await settle();
    ctrl.resync();
    await until(() => Tenant.calls.length === 2);
    await ctrl.process("foreign");
    await settle();
    assert.deepStrictEqual(Tenant.calls, ["acme:Acme", "acme:Acme"]);
    // Said in its status, and reconciled as soon as it names a model of these resources
    const { reason, message } = this.ready("foreign");
    assert.strictEqual(reason, "UnknownModel");
    assert.match(message, /names a model these resources do not hold: "Test\/Unknown"$/);
    assert.strictEqual(this.resource("foreign").metadata.finalizers, undefined);
    this.annotate("foreign", "Test/Tenant");
    await until(() => this.ready("foreign")?.status === "True");
    assert.strictEqual(this.resource("foreign").status.webdaModel, "Test/Tenant");
  }

  @test
  async stoppedController() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const depths: number[] = [];
    const operator = await this.operator();
    // Starting twice keeps the controllers
    await operator.start();
    const ctrl = (operator as any).controllers[0];
    await operator.start();
    assert.strictEqual((operator as any).controllers[0], ctrl);
    await until(() => this.ready("acme")?.status === "True");
    await operator.stop();
    ctrl.options.onQueueDepth = (depth: number) => depths.push(depth);
    // Nothing is queued once stopped
    ctrl.resync();
    const resource = this.resource("acme");
    ctrl.onChange({ ...resource, metadata: { ...resource.metadata, generation: resource.metadata.generation + 1 } });
    assert.deepStrictEqual(depths, [0]);
    await settle();
    assert.strictEqual(Tenant.calls.length, 1);
    // An object can still be reconciled directly
    await ctrl.process("acme");
    assert.deepStrictEqual(depths, [0, 0]);
    assert.strictEqual(Tenant.calls.length, 2);
  }

  @test
  async finalizerRaces() {
    const finalizer = `${GROUP}/finalizer`;
    const operator = await this.operator({ autoStart: true });
    const ctrl = (operator as any).controllers[0];
    // The finalizer is added by someone else between the read and the update: it is not written twice
    const get = ctrl.resources.get.bind(ctrl.resources);
    let reads = 0;
    ctrl.resources.get = async (name: string) => {
      const resource = await get(name);
      if (reads++ === 0) this.resource(name).metadata.finalizers = [finalizer];
      return resource;
    };
    try {
      await this.tenants.create({ uuid: "acme", name: "Acme" });
      await until(() => this.ready("acme")?.status === "True");
    } finally {
      ctrl.resources.get = get;
    }
    assert.deepStrictEqual(this.resource("acme").metadata.finalizers, [finalizer]);
    await settle();

    // A resource without the finalizer is not finalized
    await ctrl.finalize({ metadata: { name: "acme" } }, "Test/Tenant");
    assert.deepStrictEqual(Tenant.finalized, []);
    // The finalizer was removed since the resource was read: finalized, nothing to write
    const stale = JSON.parse(JSON.stringify(this.resource("acme")));
    this.resource("acme").metadata.finalizers = [];
    this.api.requests = [];
    await ctrl.finalize(stale, "Test/Tenant");
    assert.deepStrictEqual(Tenant.finalized, ["acme"]);
    assert.deepStrictEqual(
      this.api.requests.map(r => r.method),
      ["GET"]
    );
  }

  @test
  async conflictsAndNonErrorFailures() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const operator = await this.operator({ autoStart: true, maxRetries: 2, maxBackoff: 20, leaderElection: true });
    assert.strictEqual(operator.getLeaseName(), "webda-operator-operator");
    await until(() => this.ready("acme")?.status === "True");
    await settle();
    const ctrl = (operator as any).controllers[0];
    const label = (value: string) => (current: any) => {
      current.metadata.labels = { touched: value };
      return true;
    };
    // A conflict is retried with the resource read again
    this.api.failures = [{ method: "PUT", code: 409 }];
    await ctrl.update("acme", label("once"));
    assert.strictEqual(this.resource("acme").metadata.labels.touched, "once");
    // Up to maxRetries
    this.api.failures = [
      { method: "PUT", code: 409 },
      { method: "PUT", code: 409 }
    ];
    await assert.rejects(
      () => ctrl.update("acme", label("twice")),
      (err: any) => err.code === 409
    );
    assert.strictEqual(this.resource("acme").metadata.labels.touched, "once");

    // A reconcile can throw something else than an Error
    let failures = 1;
    Tenant.behavior = async () => {
      if (failures-- > 0) throw "Quota exceeded";
    };
    await this.tenants.patch("acme", { name: "Acme 2" });
    await until(() => this.ready("acme")?.status === "False");
    assert.match(this.ready("acme").message, /^Internal error/);
    await until(() => this.ready("acme")?.status === "True");
  }

  @test
  async rbacExport() {
    await this.operator({ leaderElection: true, leaseNamespace: "ops" });
    const target = mkdtempSync(join(tmpdir(), "webda-rbac-"));
    try {
      const exporter = new KubernetesCrdExporter("exporter", new ServiceParameters().load({}));
      await exporter.rbacExport(join(target, "rbac.yaml"), "api", "apps", "tenants");
      const manifests = JSON.parse(
        JSON.stringify(k8s.loadAllYaml(readFileSync(join(target, "rbac.yaml"), "utf8")))
      ) as any[];
      assert.deepStrictEqual(
        manifests.map(m => `${m.kind}/${m.metadata.namespace}`),
        ["ServiceAccount/apps", "Role/default", "RoleBinding/default", "Role/ops", "RoleBinding/ops"]
      );
      manifests.shift();
      assert.deepStrictEqual(
        manifests[0].rules.map((r: any) => `${r.apiGroups}:${r.resources}:${r.verbs}`),
        [
          `${GROUP}:tenants,plains:get,list,watch,create,update,delete`,
          `${GROUP}:tenants/status,plains/status:get,update`
        ]
      );
      assert.deepStrictEqual(manifests[2].rules, [
        {
          apiGroups: ["coordination.k8s.io"],
          resources: ["leases"],
          verbs: ["get", "update"],
          resourceNames: ["webda-operator-operator"]
        },
        { apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["create"] }
      ]);
      assert.deepStrictEqual(manifests[1].subjects[0], { kind: "ServiceAccount", name: "api", namespace: "apps" });
      // The election of the application
      const cluster = this.registerService(
        new KubernetesClusterService(
          "cluster",
          new KubernetesClusterServiceParameters().load({ namespace: "elections", leaseName: "app" })
        )
      );
      await exporter.rbacExport(join(target, "rbac.yaml"));
      const election = (k8s.loadAllYaml(readFileSync(join(target, "rbac.yaml"), "utf8")) as any[]).find(
        m => m.kind === "Role" && m.metadata.namespace === "elections"
      );
      // With the named Leases that the services declare: the crons take theirs only when they run
      const declared = Object.values(this.webda.getServices()).flatMap((s: any) => s.getLeaderLeases?.() ?? []);
      assert.deepStrictEqual(election.rules[0].resourceNames, [
        "app",
        ...[...new Set(declared)].sort().map(l => `app-${l}`)
      ]);
      const cron = this.registerService(new CronService("leaseCron", new ServiceParameters().load({})));
      await exporter.rbacExport(join(target, "rbac.yaml"));
      assert.ok(
        (k8s.loadAllYaml(readFileSync(join(target, "rbac.yaml"), "utf8")) as any[])
          .find(m => m.kind === "Role" && m.metadata.namespace === "elections")
          .rules[0].resourceNames.includes("app-cron")
      );
      delete this.webda.getServices()[cron.getName()];
      delete this.webda.getServices()[cluster.getName()];
      // The rights on the definitions, cluster wide, are for another account
      const logs: string[] = [];
      this.stub(exporter, "log").callsFake((level: any, ...args: any[]) => void logs.push([level, ...args].join(" ")));
      const exported = async (...args: any[]) => {
        logs.length = 0;
        await exporter.rbacExport(join(target, "rbac.yaml"), ...args);
        const all = k8s.loadAllYaml(readFileSync(join(target, "rbac.yaml"), "utf8")) as any[];
        return {
          bindings: Object.fromEntries(
            all.filter(m => m.subjects).map(m => [`${m.kind}/${m.metadata.name}`, m.subjects[0].name])
          ),
          rules: all.find(m => m.kind === "ClusterRole")?.rules
        };
      };
      assert.strictEqual((await exported()).rules, undefined);
      const { rules, bindings } = await exported(undefined, undefined, undefined, "installer");
      assert.deepStrictEqual(rules[0].resourceNames, ["tenants.test.webda.io", "plains.test.webda.io"]);
      assert.deepStrictEqual(rules[0].verbs, ["get", "update"]);
      assert.deepStrictEqual(bindings, {
        "ClusterRoleBinding/webda-install": "installer",
        "RoleBinding/webda": "webda"
      });
      assert.ok(!logs.some(line => line.startsWith("WARN")));
      // With installCrds, the application needs them unless a job installs the definitions
      (this.store.getParameters() as any).installCrds = true;
      assert.strictEqual((await exported()).bindings["ClusterRoleBinding/webda-install"], "webda-install");
      assert.match(logs[0], /^WARN The store tenants creates its definitions at init/);
      assert.strictEqual(
        (await exported("api", undefined, undefined, "api")).bindings["ClusterRoleBinding/webda-install"],
        "api"
      );
      assert.ok(!logs.some(line => line.startsWith("WARN")));
      await exported("default");
      assert.match(logs[0], /^WARN Every pod of the namespace without a service account runs as 'default'/);
      // The command of this job
      this.api.requests = [];
      await exporter.crdInstall();
      assert.deepStrictEqual(
        this.api.requests.filter(r => r.method === "POST").map(r => r.path),
        Array(2).fill("/apis/apiextensions.k8s.io/v1/customresourcedefinitions")
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }

  @test
  async command() {
    await this.tenants.create({ uuid: "acme", name: "Acme" });
    const operator = await this.operator();
    const running = operator.operator();
    await until(() => Tenant.calls.length === 1);
    // A cancelled command rejects with "Cancelled"
    const cancelled = assert.rejects(running, /Cancelled/);
    await running.cancel();
    await cancelled;
    await this.tenants.patch("acme", { name: "Stopped" });
    await settle();
    assert.strictEqual(Tenant.calls.length, 1);
  }
}

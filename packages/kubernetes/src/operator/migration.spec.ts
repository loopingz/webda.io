import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { CoreModel, useModel } from "@webda/core";
import * as k8s from "@kubernetes/client-node";
import { FakeApiServer } from "../../test/apiserver.js";
import { FORMER } from "../../test/former.js";
import { KubernetesStore, KubernetesStoreParameters } from "../stores/kubernetesstore.service.js";
import { CustomResources } from "../stores/resources.js";
import { getKubernetesApiClient } from "../utils/client.js";
import { KubernetesOperator, KubernetesOperatorParameters } from "./operator.service.js";

const calls: string[] = [];

/**
 * Model whose clean-up needs the identifier that `reconcile` stored
 */
class Site extends CoreModel {
  declare uuid: string;
  _externalId?: string;

  async reconcile() {
    calls.push(`reconcile ${this._externalId}`);
    if (!this._externalId) await (this as any).patch({ _externalId: "created" });
  }

  async finalize() {
    calls.push(`finalize ${this._externalId}`);
  }
}

const GROUP = "test.webda.io";
const NAMESPACES = ["staging", "production"];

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
  /** the running application, by namespace */
  running: Record<string, { store: KubernetesStore; operator: KubernetesOperator }> = {};
  logs: string[] = [];

  async beforeEach() {
    await super.beforeEach();
    calls.length = 0;
    this.logs = [];
    this.running = {};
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
    // As an earlier version left the cluster, with a resource that the API server refuses to write
    this.api.define(FORMER.crd);
    this.api.resourceVersion = 100;
    for (const namespace of NAMESPACES) {
      for (const name of ["acme", "invalid"]) {
        const resource: any = structuredClone(FORMER.resource);
        Object.assign(resource.metadata, { name, namespace });
        if (name === "invalid") delete resource.spec.name;
        this.api.resources.set(`${GROUP}/sites/${namespace}/${name}`, resource);
      }
    }
  }

  async afterEach() {
    for (const namespace of NAMESPACES) await this.stopApplication(namespace);
    await this.api.stop();
  }

  /**
   * A resource in the storage of the API server, with what its definition hides
   * @param namespace - the namespace
   * @param name - the name
   * @returns the resource
   */
  stored(namespace: string, name: string = "acme"): any {
    return this.api.resources.get(`${GROUP}/sites/${namespace}/${name}`);
  }

  /**
   * @param namespace - the namespace
   * @param name - the name
   * @returns the Ready condition
   */
  ready(namespace: string, name?: string): any {
    return this.stored(namespace, name)?.status?.conditions?.find((c: any) => c.type === "Ready");
  }

  /**
   * Start the application in a namespace, instead of the running one
   * @param namespace - the namespace
   * @param params - the parameters of the store
   */
  async startApplication(namespace: string, params: any = {}): Promise<void> {
    await this.stopApplication(namespace);
    const store = await this.registerService(
      new KubernetesStore(
        namespace,
        new KubernetesStoreParameters().load({
          config: this.config,
          group: GROUP,
          models: ["Test/Site"],
          namespace,
          ...params
        })
      )
    )
      .resolve()
      .init();
    const operator = await this.registerService(
      new KubernetesOperator(
        `${namespace}-operator`,
        new KubernetesOperatorParameters().load({
          config: this.config,
          models: ["Test/Site"],
          leaderElection: false,
          finalizer: "test.webda.io/finalizer",
          resyncPeriod: 50,
          maxBackoff: 20
        })
      )
    )
      .resolve()
      .init();
    this.stub(operator, "log").callsFake(
      (level: any, ...args: any[]) => void this.logs.push([level, ...args].join(" "))
    );
    this.stub(operator as any, "getStore").returns(store);
    this.running[namespace] = { store, operator };
    await operator.start();
  }

  /**
   * Stop the application of a namespace
   * @param namespace - the namespace
   */
  async stopApplication(namespace: string): Promise<void> {
    await this.running[namespace]?.operator.stop();
    delete this.running[namespace];
    for (const name of [namespace, `${namespace}-operator`]) delete this.webda.getServices()[name];
  }

  /**
   * The earlier version, still running, saves its object: the definition drops what it does not declare
   * @param namespace - the namespace
   */
  async earlierVersionSaves(namespace: string): Promise<void> {
    const resources = new CustomResources(getKubernetesApiClient({ config: this.config }, k8s.CustomObjectsApi), {
      group: GROUP,
      version: "v1",
      plural: "sites",
      kind: "Site",
      namespace
    });
    const resource = await resources.get("acme");
    await resources.replace({ ...resource, spec: { ...resource.spec, name: "Saved" } });
  }

  /**
   * Every value is there, and nothing was done without it
   */
  checkNothingLost(): void {
    for (const namespace of NAMESPACES) {
      for (const name of ["acme", "invalid"]) {
        const { spec, status } = this.stored(namespace, name);
        assert.strictEqual(spec._externalId, "ext-1", `${name} in ${namespace}`);
        assert.ok([undefined, "ext-1"].includes(status._externalId));
      }
    }
    assert.ok(
      calls.every(call => call.endsWith(" ext-1")),
      calls.join()
    );
  }

  /**
   * Do the steps in each namespace, one after the other, then delete the object
   * @param steps - `definition` applies the one of this version, `parameter` starts the application with
   * `serverFieldsFromSpec`, `application` without it
   */
  async run(...steps: ("definition" | "parameter" | "application")[]): Promise<void> {
    let defined = false;
    for (const [index, namespace] of NAMESPACES.entries()) {
      let copied = false;
      for (const step of steps) {
        if (index === 0) await this.earlierVersionSaves(NAMESPACES[1]);
        if (step === "definition") {
          const store = new KubernetesStore(
            "definition",
            new KubernetesStoreParameters().load({ group: GROUP, models: ["Test/Site"] })
          );
          this.api.define(store.resolve().getCrds()[0]);
          defined = true;
        } else {
          await this.startApplication(namespace, { serverFieldsFromSpec: step === "parameter" });
        }
        const parameter = this.running[namespace]?.store.getParameters().serverFieldsFromSpec;
        copied ||= defined && !!parameter;
        if (copied) {
          await until(
            () => this.stored(namespace).status._externalId === "ext-1" && this.ready(namespace).status === "True"
          );
        } else if (parameter) {
          await until(() => this.logs.some(line => line.includes("does not keep the status fields")));
        } else if (this.running[namespace]) {
          await until(() => this.ready(namespace).reason === "NotMigrated");
          assert.match(
            this.ready(namespace).message,
            /: "_externalId"\. If the application did not write them, remove them.*set `serverFieldsFromSpec: true`/
          );
        }
        this.checkNothingLost();
      }
      // The definition keeps the value of the resource that cannot be written, until it is corrected
      this.stored(namespace, "invalid").spec.name = "Corrected";
      await until(() => this.ready(namespace, "invalid").reason === "NotMigrated");
      await this.startApplication(namespace, { serverFieldsFromSpec: true });
      await until(() => this.stored(namespace, "invalid").status._externalId === "ext-1");
      this.logs = [];
      await until(() =>
        this.logs.some(line => line.startsWith("INFO Test/Site: no resource of an earlier version left"))
      );
      this.checkNothingLost();
      await this.startApplication(namespace);
    }
    for (const namespace of NAMESPACES) {
      const sites: any = this.running[namespace].store.getRepository(useModel("Test/Site"));
      await sites.patch("acme", { name: "Changed" });
      await until(
        () => this.stored(namespace).status.observedGeneration === this.stored(namespace).metadata.generation
      );
      this.checkNothingLost();
    }
    for (const namespace of NAMESPACES) {
      const sites: any = this.running[namespace].store.getRepository(useModel("Test/Site"));
      await sites.delete("acme");
      await until(() => this.stored(namespace) === undefined);
    }
    assert.strictEqual(calls.filter(call => call === "finalize ext-1").length, 2);
    assert.ok(calls.every(call => call.endsWith(" ext-1")));
  }

  @test({ timeout: 60000 })
  async guide() {
    await this.run("definition", "parameter", "application");
  }

  @test({ timeout: 60000 })
  async parameterFirst() {
    await this.run("parameter", "definition", "application");
  }

  @test({ timeout: 60000 })
  async applicationFirst() {
    await this.run("application", "definition", "parameter", "application");
  }

  @test({ timeout: 60000 })
  async applicationThenParameter() {
    await this.run("application", "parameter", "definition", "application");
  }

  @test({ timeout: 60000 })
  async definitionThenApplication() {
    await this.run("definition", "application", "parameter", "application");
  }

  @test({ timeout: 60000 })
  async parameterForgotten() {
    await this.startApplication("staging");
    await until(() => this.ready("staging").reason === "NotMigrated");
    const sites: any = this.running.staging.store.getRepository(useModel("Test/Site"));
    // A save keeps the value it does not read, and a deletion waits
    await sites.patch("acme", { name: "Changed" });
    await sites.delete("acme");
    const { controllers } = this.running.staging.operator as any;
    await controllers[0].process("acme");
    assert.ok(this.stored("staging").metadata.deletionTimestamp);
    this.checkNothingLost();
    assert.deepStrictEqual(calls, []);
    // Until the value is copied
    this.api.define(this.running.staging.store.getCrds()[0]);
    await this.startApplication("staging", { serverFieldsFromSpec: true });
    await until(() => this.stored("staging") === undefined);
    assert.deepStrictEqual(calls, ["finalize ext-1"]);
  }

  @test({ timeout: 60000 })
  async valueNotOfTheApplication() {
    // Written by a user with the finalizer, and deleted: removing the field is enough
    await this.startApplication("staging");
    await until(() => this.ready("staging").reason === "NotMigrated");
    const { store } = this.running.staging;
    await (store.getRepository(useModel("Test/Site")) as any).delete("acme");
    const resources = store.getResources(useModel("Test/Site"));
    // The operator writes it too
    for (let done = false; !done;) {
      const resource = await resources.get("acme");
      done = await resources.replace({ ...resource, spec: { name: "Acme" } }).then(
        () => true,
        () => false
      );
    }
    await until(() => this.stored("staging") === undefined);
    assert.deepStrictEqual(calls, ["finalize undefined"]);
  }

  @test({ timeout: 60000 })
  async valueChangedAfterTheCopy() {
    await this.startApplication("staging", { serverFieldsFromSpec: true });
    const { store } = this.running.staging;
    this.api.define(store.getCrds()[0]);
    await until(() => this.stored("staging").status.webdaModel !== undefined);
    const condition = (type: string) => this.stored("staging").status.conditions.find((c: any) => c.type === type);
    assert.strictEqual(condition("FieldsCopied").message, 'Copied from the spec to the status: "_externalId"');
    await (store.getRepository(useModel("Test/Site")) as any).patch("acme", { name: "Changed", _externalId: "ext-2" });
    await until(() => calls.at(-1) === "reconcile ext-2");
    await until(() => this.stored("staging").status.observedGeneration === this.stored("staging").metadata.generation);
    assert.strictEqual(condition("FieldsAccepted"), undefined, "its author has nothing to correct");
  }

  @test({ timeout: 60000 })
  async newResource() {
    // Whoever writes a resource without the finalizer does not choose these fields, with the parameter either
    for (const serverFieldsFromSpec of [false, true]) {
      calls.length = 0;
      await this.startApplication("staging", { serverFieldsFromSpec });
      const { store } = this.running.staging;
      this.api.define(store.getCrds()[0]);
      const name = `new-${serverFieldsFromSpec}`;
      const resources = store.getResources(useModel("Test/Site"));
      await resources.create({
        apiVersion: `${GROUP}/v1`,
        kind: "Site",
        metadata: { name },
        spec: { name: "New", _externalId: "chosen" }
      });
      await until(() => this.stored("staging", name).status?._externalId === "created");
      await until(() => this.ready("staging", name)?.status === "True");
      assert.ok(calls.includes("reconcile undefined") && !calls.some(call => call.endsWith("chosen")));
      const ignored = this.stored("staging", name).status.conditions.find((c: any) => c.type === "FieldsAccepted");
      assert.strictEqual(ignored.status, "False");
      assert.match(ignored.message, /ignored: "_externalId"$/);
    }
  }
}

import { ServiceParameters } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { FakeApiServer } from "../../test/apiserver.js";
import { KubernetesClusterService, KubernetesClusterServiceParameters } from "./cluster.service.js";
import { useSchemaDefaults } from "@webda/core/lib/test/objects.js";

useSchemaDefaults();

@suite
class KubernetesClusterServiceTest {
  declare api: FakeApiServer;
  declare config: any;
  services: KubernetesClusterService[] = [];

  async beforeEach() {
    this.api = new FakeApiServer();
    this.config = await this.api.start();
    this.services = [];
  }

  async afterEach() {
    for (const service of this.services) await service.stop();
    await this.api.stop();
  }

  /**
   * @param instanceId - identity of the instance
   * @returns an instance of the cluster, not initialized
   */
  instance(instanceId: string): KubernetesClusterService {
    const service = new KubernetesClusterService(
      instanceId,
      new KubernetesClusterServiceParameters().load({
        config: this.config,
        namespace: "default",
        leaseName: "webda-leader",
        instanceId
      })
    );
    this.services.push(service);
    return service;
  }

  /**
   * @returns the stored lease
   */
  lease(): any {
    return this.api.resources.get("coordination.k8s.io/leases/default/webda-leader");
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  async whatIsOnlyReadAtTheStart() {
    const service = this.instance("a").resolve();
    await service.init();
    assert.deepStrictEqual(ServiceParameters.getStartReads(service.getParameters() as any).sort(), [
      "config",
      "context",
      "instanceId",
      "leaseDuration",
      "leaseName",
      "namespace",
      "renewInterval",
      "timeout"
    ]);
  }

  @test
  async acquiresFreeLease() {
    const a = this.instance("a");
    const calls: string[] = [];
    a.whenLeader(() => void calls.push("fn"));
    await a.init();
    assert.strictEqual(a.isLeader(), true);
    assert.strictEqual(this.lease().spec.holderIdentity, "a");
    assert.strictEqual(this.lease().spec.leaseDurationSeconds, 15);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(calls, ["fn"]);
  }

  @test
  async otherHolderNotExpired() {
    const a = this.instance("a");
    const b = this.instance("b");
    await a.init();
    await b.init();
    assert.strictEqual(a.isLeader(), true);
    assert.strictEqual(b.isLeader(), false);
  }

  @test
  async stopClearsHolder() {
    const a = this.instance("a");
    const b = this.instance("b");
    await a.init();
    await b.init();
    await a.stop();
    assert.strictEqual(a.isLeader(), false);
    assert.strictEqual(this.lease().spec.holderIdentity, undefined);
    // The other instance takes over without waiting for the expiry
    assert.strictEqual(await (b as any).acquireOrRenew("webda-leader"), true);
  }

  @test
  async namedLeaseIsItsOwnLeaseObject() {
    const api = this.instance("api");
    const worker = this.instance("worker");
    await api.init();
    await worker.init();
    const calls: string[] = [];
    const remove = worker.whenLeader(
      () => void calls.push("fn"),
      () => void calls.push("deregistered"),
      { lease: "cron" }
    );
    const cron = () => this.api.resources.get("coordination.k8s.io/leases/default/webda-leader-cron");
    await vi.waitFor(() => assert.strictEqual(worker.isLeader("cron"), true));
    // The instance holding the Lease of the application does not take the one of a work it does not run
    assert.strictEqual(this.lease().spec.holderIdentity, "api");
    assert.strictEqual(cron().spec.holderIdentity, "worker");
    assert.strictEqual(api.isLeader("cron"), false);
    await vi.waitFor(() => assert.deepStrictEqual(calls, ["fn"]));
    assert.deepStrictEqual(worker.getRbacGrants()[0], {
      namespace: "default",
      rule: {
        apiGroups: ["coordination.k8s.io"],
        resources: ["leases"],
        verbs: ["get", "update"],
        resourceNames: ["webda-leader", "webda-leader-cron"]
      }
    });
    assert.deepStrictEqual(api.getRbacGrants()[0].rule.resourceNames, ["webda-leader"]);
    // The work stops: its Lease is free, the pod keeps running
    remove();
    await vi.waitFor(() => assert.strictEqual(cron().spec.holderIdentity, undefined));
    assert.deepStrictEqual(calls, ["fn", "deregistered"]);
    assert.strictEqual(this.lease().spec.holderIdentity, "api");
  }

  @test
  namespaceFromEnv() {
    const previous = process.env.POD_NAMESPACE;
    process.env.POD_NAMESPACE = "webda-system";
    try {
      assert.strictEqual(new KubernetesClusterServiceParameters().load({}).namespace, "webda-system");
      assert.strictEqual(new KubernetesClusterServiceParameters().load({ namespace: "mine" }).namespace, "mine");
    } finally {
      if (previous === undefined) delete process.env.POD_NAMESPACE;
      else process.env.POD_NAMESPACE = previous;
    }
  }
}

import { suite, test } from "@webda/test";
import { installConfigurationFactories } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { vi } from "vitest";
import { AsyncAction } from "@webda/async";
import { FAKE_KUBECONFIG } from "../../test/fixture.js";
import { KubernetesStore, KubernetesStoreParameters } from "../stores/kubernetesstore.service.js";
import { CONTAINER_SECURITY_CONTEXT } from "../utils/podsecurity.js";
import { KubeRunner, KubeRunnerParameters } from "./kuberunner.service.js";

@suite
class KubeRunnerTest extends WebdaApplicationTest {
  /**
   * Create a resolved KubeRunner on a fake cluster
   * @param params - the runner parameters
   * @returns the runner
   */
  newRunner(params: any): KubeRunner {
    return new KubeRunner("runner", new KubeRunnerParameters().load({ config: FAKE_KUBECONFIG, ...params })).resolve();
  }

  @test
  cov() {
    assert.throws(() => new KubeRunnerParameters().load({}), /Either jobImage or jobResources need/);
  }

  @test
  loadResource() {
    const runner = this.newRunner({ jobResources: "./test/resource-fake.yml" });
    assert.deepStrictEqual(runner.getParameters().jobResources, { fake: true });
  }

  getJobInfo() {
    return {
      JOB_HOOK: "hook",
      JOB_ID: "uuid",
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: "mykey",
      LD_PRELOAD: "ignored"
    } as any;
  }

  @test
  async launchAction() {
    const runner = this.newRunner({ jobImage: "webda.io/runner" });
    assert.strictEqual(runner.runsInWorker(), false);
    const kube = vi.spyOn(runner.client, "create").mockResolvedValue(<any>{
      spec: true,
      metadata: { name: "runner-uuid", namespace: "jobs", uid: "job-uid" },
      apiVersion: "batch/v1",
      kind: "Job"
    });
    const action = new AsyncAction({ uuid: "uuid" });
    let result = await runner.launchAction(action, this.getJobInfo());
    assert.deepStrictEqual(result, {
      metadata: { name: "runner-uuid", namespace: "jobs", uid: "job-uid" },
      apiVersion: "batch/v1",
      kind: "Job"
    });
    // The key is only in a Secret, deleted with the job
    const secret: any = kube.mock.calls[1][0];
    assert.ok(!JSON.stringify(kube.mock.calls[0][0]).includes("mykey"));
    assert.match(secret.metadata.name, /^webda-job-[0-9a-f-]{36}$/);
    assert.deepStrictEqual(secret, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: secret.metadata.name,
        namespace: "jobs",
        ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name: "runner-uuid", uid: "job-uid" }]
      },
      immutable: true,
      stringData: { JOB_SECRET_KEY: "mykey" }
    });
    const envs = (name: string) => [
      { name: "JOB_HOOK", value: "hook" },
      { name: "JOB_ID", value: "uuid" },
      { name: "JOB_ORCHESTRATOR", value: "test" },
      { name: "JOB_SECRET_KEY", valueFrom: { secretKeyRef: { name, key: "JOB_SECRET_KEY" } } }
    ];
    let job: any = kube.mock.calls[0][0];
    assert.strictEqual(job.metadata.name, "runner-uuid");
    assert.strictEqual(job.spec.template.spec.containers[0].image, "webda.io/runner");
    assert.deepStrictEqual(job.spec.template.spec.containers[0].env, envs(secret.metadata.name));
    // Least privileges, with the token for an application using the API only
    const { securityContext, containers, automountServiceAccountToken } = job.spec.template.spec;
    assert.deepStrictEqual(
      { ...securityContext, ...containers[0].securityContext },
      { ...CONTAINER_SECURITY_CONTEXT, fsGroup: 1000 }
    );
    assert.strictEqual(automountServiceAccountToken, false);
    this.registerService(
      new KubernetesStore("k8s", new KubernetesStoreParameters().load({ group: "a.b", models: [] }))
    );
    try {
      await runner.launchAction(action, this.getJobInfo());
    } finally {
      delete this.webda.getServices()["k8s"];
    }
    job = kube.mock.calls[2][0];
    assert.strictEqual(job.spec.template.spec.automountServiceAccountToken, true);
    kube.mockClear();
    runner.getParameters().jobResources = {
      spec: {
        template: {
          spec: {
            containers: [
              {},
              {
                env: [
                  {
                    name: "TEST",
                    value: "test"
                  }
                ]
              }
            ]
          }
        }
      }
    };
    result = await runner.launchAction(action, this.getJobInfo());
    job = kube.mock.calls[0][0];
    assert.deepStrictEqual(job.spec.template.spec.containers[0].env, envs(kube.mock.calls[1][0].metadata.name));
    assert.deepStrictEqual(job.spec.template.spec.containers[1].env, [
      {
        name: "TEST",
        value: "test"
      },
      ...envs(kube.mock.calls[1][0].metadata.name)
    ]);
    // COV parts
    for (const jobResources of [{}, { spec: {} }, { spec: { template: {} } }, { spec: { template: { spec: {} } } }]) {
      runner.getParameters().jobResources = jobResources;
      await runner.launchAction(action, this.getJobInfo());
    }
    // Without container there is nothing to give the key to
    assert.strictEqual(kube.mock.calls.length, 6);
  }

  @test
  async withoutItsSecretTheJobIsDeleted() {
    const runner = this.newRunner({ jobImage: "webda.io/runner" });
    const job = { metadata: { name: "runner-uuid", uid: "job-uid" }, apiVersion: "batch/v1", kind: "Job" };
    vi.spyOn(runner.client, "create").mockImplementation(async (spec: any) => {
      if (spec.kind === "Secret") throw new Error("secrets is forbidden");
      return <any>job;
    });
    const deleted = vi.spyOn(runner.client, "delete").mockResolvedValue(<any>{});
    const launch = () => runner.launchAction(new AsyncAction({ uuid: "uuid" }), this.getJobInfo());
    await assert.rejects(launch, /secrets is forbidden/);
    assert.strictEqual(deleted.mock.calls[0][0], job);
    assert.strictEqual(deleted.mock.calls[0][5], "Background");
    // The first error is the one reported
    deleted.mockRejectedValue(new Error("gone"));
    await assert.rejects(launch, /secrets is forbidden/);
  }
}

@suite
class KubeRunnerConfigurationChangeTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: { Runner: { type: "Webda/KubeRunner", config: FAKE_KUBECONFIG, jobImage: "webda.io/runner" } }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    installConfigurationFactories(KubeRunner, KubeRunnerParameters);
    app.addModda("Webda/KubeRunner", KubeRunner as any);
  }

  @test
  async theClientFollowsTheCluster() {
    const runner = this.webda.getService<KubeRunner>("Runner");
    const server = () => (runner.client as any).configuration.baseServer.url;
    assert.deepStrictEqual(getStartReads("Runner"), []);
    assert.strictEqual(server(), "https://localhost:6443");
    const first = runner.client;
    const moved = { ...FAKE_KUBECONFIG, clusters: [{ ...FAKE_KUBECONFIG.clusters[0], server: "https://other:6443" }] };
    try {
      assert.deepStrictEqual(await changeParameters({ Runner: { config: moved } }), []);
      assert.strictEqual(server(), "https://other:6443");
      // The image is read when a job is launched: the client is kept
      const second = runner.client;
      assert.deepStrictEqual(await changeParameters({ Runner: { config: moved, jobImage: "webda.io/other" } }), []);
      assert.strictEqual(runner.client, second);
      assert.strictEqual(runner.getParameters().jobImage, "webda.io/other");
    } finally {
      await changeParameters({});
    }
    assert.notStrictEqual(runner.client, first);
    assert.strictEqual(server(), "https://localhost:6443");
  }
}

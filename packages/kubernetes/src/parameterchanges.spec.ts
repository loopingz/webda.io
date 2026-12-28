import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import KubeRunner from "./services/kuberunner.service.js";
import { KubernetesClusterService } from "./services/cluster.service.js";
import { KubernetesOperator } from "./operator/operator.service.js";
import { KubernetesStore } from "./stores/kubernetesstore.service.js";

@suite
class KubernetesParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/KubeRunner", KubeRunner, [], []],
      [
        "Webda/KubernetesClusterService",
        KubernetesClusterService,
        [],
        ["config", "context", "instanceId", "leaseDuration", "leaseName", "namespace", "renewInterval", "timeout"]
      ],
      [
        "Webda/KubernetesOperator",
        KubernetesOperator,
        [],
        [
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
        ]
      ],
      [
        "Webda/KubernetesStore",
        KubernetesStore,
        ["models", "strict"],
        [
          "aggregationFallback",
          "config",
          "context",
          "group",
          "installCrds",
          "labelFields",
          "maxGroups",
          "maxRetries",
          "namespace",
          "noCache",
          "scope",
          "serverFieldsFromSpec",
          "statusFields",
          "timeout",
          "version",
          "watch"
        ]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}

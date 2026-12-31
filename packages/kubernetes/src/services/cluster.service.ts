import * as k8s from "@kubernetes/client-node";
import { ClusterService, ClusterServiceParameters } from "@webda/core";
import { existsSync, readFileSync } from "node:fs";
import { namedRules, type RbacGrant } from "../crd/rbac.js";
import { LeaderElector } from "../operator/leader.js";
import { getKubernetesApiClient, K8sConfiguration, KubernetesParameters } from "../utils/client.js";

/** Namespace file of the pod's service account */
const SERVICE_ACCOUNT_NAMESPACE = "/var/run/secrets/kubernetes.io/serviceaccount/namespace";

/** KubernetesClusterService parameters */
export class KubernetesClusterServiceParameters extends ClusterServiceParameters implements KubernetesParameters {
  /**
   * Kubernetes configuration, the pod's service account or the local kubeconfig when unset
   *
   * Can be encrypted with `webda config encrypt`
   * @secret users.token,users.password,users.keyData,users.authProvider
   */
  config?: string | K8sConfiguration;
  /**
   * Kubernetes context to use
   */
  context?: string;
  /**
   * Milliseconds before a request to the Kubernetes API is aborted, no timeout when unset
   */
  timeout?: number;
  /**
   * Namespace of the Leases, defaults to `POD_NAMESPACE`, else the namespace of the pod's service account, else
   * `default`
   */
  namespace?: string;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.namespace ??=
      process.env.POD_NAMESPACE ||
      (existsSync(SERVICE_ACCOUNT_NAMESPACE) ? readFileSync(SERVICE_ACCOUNT_NAMESPACE, "utf-8").trim() : undefined) ||
      "default";
    return this;
  }
}

/**
 * Leader election on `coordination.k8s.io` Leases: `leaseName`, and `<leaseName>-<name>` per named lease
 *
 * The service account needs `get`, `create` and `update` on `leases` in the namespace, see `kubernetes rbac export`.
 *
 * A Lease carries the time of its last renewal by the clock of its holder, that the other instances compare with their
 * own: the clocks of the pods must agree within `(leaseDuration - renewInterval) / 2`.
 *
 * @WebdaModda
 */
export class KubernetesClusterService<
  T extends KubernetesClusterServiceParameters = KubernetesClusterServiceParameters
> extends ClusterService<T> {
  /** Lease logic by Lease name, the election loops are the ones of ClusterService */
  protected electors = new Map<string, LeaderElector>();

  /**
   * Get the elector of a lease
   * @param lease - the name of the Lease
   * @returns the elector of the lease
   */
  protected getElector(lease: string): LeaderElector {
    let elector = this.electors.get(lease);
    if (!elector) {
      elector = new LeaderElector(
        getKubernetesApiClient(this.parameters, k8s.CoordinationV1Api),
        {
          name: lease,
          // Always set by the parameters
          namespace: this.parameters.namespace!,
          identity: this.getInstanceId(),
          leaseDuration: this.parameters.leaseDuration,
          retryPeriod: this.parameters.renewInterval
        },
        // Unused: ClusterService runs the election loops and the callbacks
        { onStartedLeading: () => {}, onStoppedLeading: () => {} }
      );
      this.electors.set(lease, elector);
    }
    return elector;
  }

  /** @override */
  protected acquireOrRenew(lease: string): Promise<boolean> {
    return this.getElector(lease).tryAcquireOrRenew();
  }

  /** @override */
  protected release(lease: string): Promise<void> {
    return this.getElector(lease).release();
  }

  /**
   * Rights the elections need on the Kubernetes API
   * @returns the rights on the Lease of the application and on the named Leases its services declare
   */
  getRbacGrants(): RbacGrant[] {
    const { namespace } = this.getParameters();
    return namedRules("coordination.k8s.io", "leases", this.getLeaseNames()).map(rule => ({ namespace, rule }));
  }
}

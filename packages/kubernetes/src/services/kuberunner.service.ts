import * as k8s from "@kubernetes/client-node";
import { AsyncAction, JobInfo, Runner, RunnerParameters } from "@webda/async";
import { templateVariables } from "@webda/core";
import { FileUtils, YAMLUtils } from "@webda/utils";
import { KubernetesOperator } from "../operator/operator.service.js";
import { KubernetesStore } from "../stores/kubernetesstore.service.js";
import { getKubernetesApiClient, K8sConfiguration, KubernetesParameters } from "../utils/client.js";
import { usesPodToken } from "../utils/podsecurity.js";
import { KubernetesClusterService } from "./cluster.service.js";

const DEFAULT_JOB_DEFINITION = `apiVersion: batch/v1
kind: Job
metadata:
  name: \${serviceName}-\${JOB_ID}
spec:
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - image: \${image}
          name: \${serviceName}
          resources: {}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
`;

/**
 * Parameters for the KubeRunner
 */
export class KubeRunnerParameters extends RunnerParameters implements KubernetesParameters {
  /**
   * Kubernetes configuration
   *
   * Can be encrypted with `webda config encrypt`
   * @secret users.token,users.password,users.keyData,users.authProvider
   */
  config?: string | K8sConfiguration;
  /**
   * Default context to use
   */
  context?: string;
  /**
   * Kubernetes resources to use
   */
  jobResources?: any;
  /**
   * If default template, use this image
   *
   * It runs as the user 1000 without privileges; the token of the service account is only mounted when the application
   * has a KubernetesStore, KubernetesOperator or KubernetesClusterService. Use `jobResources` for anything else.
   */
  jobImage?: string;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    if (this.jobImage === undefined && this.jobResources === undefined) {
      throw new Error("Either jobImage or jobResources need to be defined");
    }
    this.jobResources ??= YAMLUtils.parse(DEFAULT_JOB_DEFINITION);
    if (typeof this.jobResources === "string") {
      // Convert to a plain object (yaml files are loaded as comment-preserving documents)
      this.jobResources = JSON.parse(JSON.stringify(FileUtils.load(this.jobResources)));
    }
    return this;
  }
}

/**
 * Kubernetes object reference returned by the KubeRunner
 */
export interface KubeJobReference {
  /**
   * Metadata
   */
  metadata: k8s.V1ObjectMeta;
  /**
   * API version
   */
  apiVersion: string;
  /**
   * Kind
   */
  kind: string;
}

/**
 * Run a Job on a Kubernetes cluster
 *
 * @WebdaModda
 */
export default class KubeRunner<T extends KubeRunnerParameters = KubeRunnerParameters> extends Runner<T> {
  /**
   * Client
   */
  client: k8s.KubernetesObjectApi;

  /**
   * Return the created job reference
   * @inheritdoc
   * @param _action - the action to launch
   * @param info - the job information
   * @returns the created job reference
   */
  async launchAction(_action: AsyncAction, info: JobInfo): Promise<KubeJobReference> {
    const resources = templateVariables(this.parameters.jobResources, {
      serviceName: this.getName(),
      image: this.parameters.jobImage,
      ...info,
      env: process.env
    });
    if (
      JSON.stringify(this.parameters.jobResources) === JSON.stringify(YAMLUtils.parse(DEFAULT_JOB_DEFINITION)) &&
      usesPodToken([KubernetesStore, KubernetesOperator, KubernetesClusterService])
    ) {
      resources.spec.template.spec.automountServiceAccountToken = true;
    }
    // Inject environment variable
    if (resources.spec?.template?.spec?.containers) {
      for (const cont of resources.spec.template.spec.containers) {
        cont.env ??= [];
        for (const [envKey, value] of Object.entries(info)) {
          if (!envKey.startsWith("JOB_")) {
            continue;
          }
          cont.env.push({
            name: envKey,
            value
          });
        }
      }
    }
    // Launch the resource now
    const result = await this.client.create(resources);
    return { metadata: result.metadata, apiVersion: result.apiVersion, kind: result.kind };
  }

  /**
   * Resolve operation
   * @inheritdoc
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.client = <k8s.KubernetesObjectApi>getKubernetesApiClient(this.parameters);
    return this;
  }
}

export { KubeRunner };

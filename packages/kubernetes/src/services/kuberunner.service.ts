import * as k8s from "@kubernetes/client-node";
import { AsyncAction, JobInfo, Runner, RunnerParameters } from "@webda/async";
import { templateVariables } from "@webda/core";
import { FileUtils, YAMLUtils } from "@webda/utils";
import { randomUUID } from "node:crypto";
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
 * The variable signing the status reports of a job: given through a Secret, never in the resource
 */
const SECRET_ENV = "JOB_SECRET_KEY";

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
   * @override
   */
  runsInWorker(): boolean {
    return false;
  }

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
    const containers = resources.spec?.template?.spec?.containers;
    const secretName = `webda-job-${randomUUID()}`;
    // Inject environment variable
    if (containers) {
      for (const cont of containers) {
        cont.env ??= [];
        for (const [envKey, value] of Object.entries(info)) {
          if (!envKey.startsWith("JOB_")) {
            continue;
          }
          cont.env.push(
            envKey === SECRET_ENV
              ? { name: envKey, valueFrom: { secretKeyRef: { name: secretName, key: envKey } } }
              : { name: envKey, value }
          );
        }
      }
    }
    // Launch the resource now
    const result = await this.client.create(resources);
    if (containers) {
      await this.createSecret(secretName, info, result);
    }
    return { metadata: result.metadata, apiVersion: result.apiVersion, kind: result.kind };
  }

  /**
   * Create the Secret holding the key of the job, owned by the launched resource: Kubernetes deletes it with it.
   *
   * It comes second as it needs the uid of its owner: the pod waits for it. Without it the resource is deleted.
   * @param name - the name of the Secret
   * @param info - the job information
   * @param owner - the launched resource
   */
  protected async createSecret(name: string, info: JobInfo, owner: k8s.KubernetesObject): Promise<void> {
    const { apiVersion, kind } = owner;
    const metadata = owner.metadata!;
    try {
      await this.client.create(<k8s.V1Secret>{
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          name,
          namespace: metadata.namespace,
          ownerReferences: [{ apiVersion, kind, name: metadata.name, uid: metadata.uid }]
        },
        immutable: true,
        stringData: { [SECRET_ENV]: info[SECRET_ENV] }
      });
    } catch (err) {
      await this.client
        .delete(owner, undefined, undefined, undefined, undefined, "Background")
        .catch(error => this.log("ERROR", `Cannot delete ${kind} ${metadata.name}`, error));
      throw err;
    }
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "config", "context", "jobImage", "jobResources"];
  }

  /**
   * Create the client
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    this.client = <k8s.KubernetesObjectApi>getKubernetesApiClient(this.parameters);
  }
}

export { KubeRunner };

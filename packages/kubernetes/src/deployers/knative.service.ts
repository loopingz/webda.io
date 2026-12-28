import * as k8s from "@kubernetes/client-node";
import {
  Command,
  type Deployer,
  getDeploymentVariables,
  resolveDeploymentVariables,
  Service,
  ServiceParameters,
  useApplication,
  useService,
  WebdaError
} from "@webda/core";
import { FileUtils, YAMLUtils } from "@webda/utils";
import { useLog, useOutput } from "@webda/workout";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { KubernetesOperator } from "../operator/operator.service.js";
import { KubernetesClusterService } from "../services/cluster.service.js";
import { KubeRunner } from "../services/kuberunner.service.js";
import { KubernetesStore } from "../stores/kubernetesstore.service.js";
import { getKubernetesApiClient, type K8sConfiguration, type KubernetesParameters } from "../utils/client.js";
import { KNATIVE_SECURITY_CONTEXT, looksLikeSecret, usesPodToken } from "../utils/podsecurity.js";

/**
 * A traffic target of a Knative Service
 */
export interface KnativeTrafficTarget {
  /**
   * Name of the revision receiving the traffic, exclusive with `latestRevision`
   */
  revisionName?: string;
  /**
   * Route to the latest ready revision
   */
  latestRevision?: boolean;
  /**
   * Percentage of the traffic, the sum of the targets must be 100
   */
  percent: number;
  /**
   * Tag giving the target its own URL (`<tag>-<name>.<namespace>.<domain>`)
   */
  tag?: string;
}

/**
 * Value of an environment variable: a text, or the key of a Secret or a ConfigMap
 */
export type KnativeEnvValue =
  string | { secretKeyRef: { name: string; key: string } } | { configMapKeyRef: { name: string; key: string } };

/**
 * Environment variables loaded from a Secret or a ConfigMap
 */
export interface KnativeEnvFromSource {
  /**
   * Prefix added to the keys
   */
  prefix?: string;
  /**
   * Secret to load
   */
  secretRef?: { name: string; optional?: boolean };
  /**
   * ConfigMap to load
   */
  configMapRef?: { name: string; optional?: boolean };
}

/**
 * Compute resources of the container
 */
export interface KnativeResources {
  /**
   * Maximum resources, like `{ "cpu": "1", "memory": "512Mi" }`
   */
  limits?: Record<string, string>;
  /**
   * Requested resources, like `{ "cpu": "100m", "memory": "128Mi" }`
   */
  requests?: Record<string, string>;
}

/**
 * A Knative Eventing Trigger delivering the events of a Broker to the application
 */
export interface KnativeTrigger {
  /**
   * Name of the Trigger, `<service>-<index>` by default, sanitized to a DNS-1123 label
   */
  name?: string;
  /**
   * Broker the Trigger subscribes to
   *
   * @default "default"
   */
  broker?: string;
  /**
   * Attributes the events must have, exact match: `{ "type": "com.acme.order.created" }`
   *
   * Every event of the Broker is delivered when unset.
   */
  filter?: Record<string, string>;
  /**
   * The `spec.filters` of the Trigger (`exact`, `prefix`, `suffix`, `all`, `any`, `not`, `cesql`), passed through
   *
   * Needs the `new-trigger-filters` feature of Knative Eventing.
   */
  filters?: Record<string, unknown>[];
  /**
   * Path of the `Webda/CloudEventsReceiver` route the events are delivered to
   *
   * @default "/cloudevents"
   */
  path?: string;
}

/**
 * An `eventing.knative.dev/v1` Trigger
 */
export interface KnativeTriggerManifest {
  /**
   * API version
   */
  apiVersion: "eventing.knative.dev/v1";
  /**
   * Kind
   */
  kind: "Trigger";
  /**
   * Metadata
   */
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    [key: string]: any;
  };
  /**
   * Spec
   */
  spec: {
    broker: string;
    filter?: { attributes: Record<string, string> };
    filters?: Record<string, unknown>[];
    subscriber: { ref: { apiVersion: string; kind: string; name: string }; uri?: string };
    [key: string]: any;
  };
  [key: string]: any;
}

/**
 * A `serving.knative.dev/v1` Service
 */
export interface KnativeServiceManifest {
  /**
   * API version
   */
  apiVersion: "serving.knative.dev/v1";
  /**
   * Kind
   */
  kind: "Service";
  /**
   * Metadata
   */
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    [key: string]: any;
  };
  /**
   * Spec
   */
  spec: {
    template: {
      metadata?: {
        name?: string;
        labels?: Record<string, string>;
        annotations?: Record<string, string>;
        [key: string]: any;
      };
      spec: {
        containerConcurrency?: number;
        timeoutSeconds?: number;
        serviceAccountName?: string;
        automountServiceAccountToken?: boolean;
        containers: Record<string, any>[];
        [key: string]: any;
      };
    };
    traffic?: KnativeTrafficTarget[];
    [key: string]: any;
  };
  /**
   * Status
   */
  status?: {
    url?: string;
    latestReadyRevisionName?: string;
    latestCreatedRevisionName?: string;
    observedGeneration?: number;
    conditions?: { type: string; status: string; reason?: string; message?: string }[];
    traffic?: (KnativeTrafficTarget & { url?: string })[];
    [key: string]: any;
  };
}

/**
 * Parameters of the {@link KnativeDeployer}
 *
 * Every string can use the deployment templates: `${package.version}`, `${git.short}`,
 * `${deployment}`, `${deployer.name}`, `${env.MY_VAR}`, ...
 */
export class KnativeDeployerParameters extends ServiceParameters implements KubernetesParameters {
  /**
   * Kubernetes configuration, the default kubeconfig when unset
   *
   * Can be encrypted with `webda config encrypt`
   * @secret users.token,users.password,users.keyData,users.authProvider
   */
  config?: string | K8sConfiguration;
  /**
   * Context of the kubeconfig to use
   */
  context?: string;
  /**
   * Milliseconds before a request to the Kubernetes API is aborted, no timeout when unset
   */
  timeout?: number;
  /**
   * Platform the manifest targets: `cloudrun` adjusts the fields Cloud Run rejects or ignores
   *
   * Cloud Run: no `securityContext` nor token (it has its own sandbox), no `namespace` (unless set to the project), `minScale`/`maxScale` annotations are camel-cased,
   * `target` and `envFrom` are dropped, `containerConcurrency` is capped to 1000 (0 becomes the Cloud Run
   * default), `timeoutSeconds` to 3600, the readiness probe becomes a startup probe and `visibility`
   * becomes the `run.googleapis.com/ingress` annotation.
   *
   * @default "knative"
   */
  platform: "knative" | "cloudrun";
  /**
   * Namespace of the Service
   *
   * On Cloud Run, the project id or number.
   *
   * @default "default"
   */
  namespace: string;
  /**
   * Name of the Service, sanitized to a DNS-1123 label
   *
   * @default "${package.name}"
   */
  name: string;
  /**
   * Image of the container, like `ghcr.io/my-org/my-app:${git.version}`
   *
   * Required unless `containerDeployer` provides it.
   */
  image?: string;
  /**
   * Name of a `Webda/ContainerDeployer` unit of the same deployment
   *
   * When set, `deploy` pushes the image with it first and deploys the pushed digest: the revision
   * is pinned to the exact image.
   */
  containerDeployer?: string;
  /**
   * Environment variables of the container
   *
   * `WEBDA_HEALTH_PATH` is added with `healthPath`, so the application answers the readiness probe.
   *
   * A text is in clear in the manifest: for a secret, use `{ "secretKeyRef": { "name": "db", "key": "password" } }`
   * or `envFrom`.
   *
   * @default {}
   */
  env: Record<string, KnativeEnvValue>;
  /**
   * Secrets and ConfigMaps loaded as environment variables
   *
   * @default []
   */
  envFrom: KnativeEnvFromSource[];
  /**
   * Minimum number of replicas, 0 scales to zero when idle
   *
   * Use 1 for latency-sensitive services: a cold start is the pod scheduling plus the application startup.
   *
   * @default 0
   */
  minScale: number;
  /**
   * Maximum number of replicas, unlimited when unset
   */
  maxScale?: number;
  /**
   * Concurrent requests per replica the autoscaler aims for, the Knative default (100) when unset
   */
  target?: number;
  /**
   * Hard limit of concurrent requests per replica, 0 for unlimited
   *
   * Node handles concurrency: do not set it to 1.
   *
   * @default 0
   */
  containerConcurrency: number;
  /**
   * Seconds a request can take before the revision times it out
   *
   * @default 300
   */
  timeoutSeconds: number;
  /**
   * Compute resources of the container
   */
  resources?: KnativeResources;
  /**
   * Port the application listens on: Knative injects it as `PORT`, which the HttpServer honors
   *
   * @default 8080
   */
  port: number;
  /**
   * Path of the readiness probe, answered by the HttpServer `healthPath`
   *
   * Empty for no HTTP probe: Knative then probes the TCP port. Cloud Run starts on the TCP port and only probes the path
   * with `cloudRunReadinessProbe`.
   *
   * @default "/healthz"
   */
  healthPath: string;
  /**
   * Also emit a `readinessProbe` on `healthPath` for Cloud Run, next to the startup probe
   *
   * Cloud Run readiness probes are in Preview: the Service is then annotated with
   * `run.googleapis.com/launch-stage: BETA`, and the project needs access to the feature. A failing
   * instance stops receiving new requests until it answers again. Ignored on Knative, which always
   * gets the readiness probe, and without `healthPath` (Cloud Run has no TCP readiness probe).
   *
   * @default false
   */
  cloudRunReadinessProbe: boolean;
  /**
   * Traffic split between the revisions
   *
   * @default [{ "latestRevision": true, "percent": 100 }]
   */
  traffic?: KnativeTrafficTarget[];
  /**
   * Suffix of the revision name (`<name>-<suffix>`), empty to let Knative generate it
   *
   * A named revision is deterministic: deploying the same template twice creates no new revision, and
   * the suffix must change with the template (Knative refuses a different template under the same name).
   *
   * @default "${git.short}"
   */
  revisionSuffix: string;
  /**
   * Service account of the pods
   */
  serviceAccountName?: string;
  /**
   * Mount the token of the service account in the pods, to use the Kubernetes API
   *
   * By default, only when the application has a KubernetesStore, KubernetesOperator, KubernetesClusterService or
   * KubeRunner service without `config`. Ignored on Cloud Run.
   */
  automountServiceAccountToken?: boolean;
  /**
   * Security context of the container, merged over the default one: user 1000, no root, no privilege
   * escalation, no capability and the `RuntimeDefault` seccomp profile
   *
   * Add `{ "readOnlyRootFilesystem": true }` when the application writes no file. Ignored on Cloud Run.
   */
  securityContext?: Record<string, any>;
  /**
   * `public` exposes the Service outside the cluster, `cluster-local` keeps it off the external ingress
   *
   * @default "public"
   */
  visibility: "public" | "cluster-local";
  /**
   * Annotations of the revision template, added to the autoscaling ones
   *
   * @default {}
   */
  annotations: Record<string, string>;
  /**
   * Labels of the revision template
   *
   * @default {}
   */
  labels: Record<string, string>;
  /**
   * Overrides deep-merged on the generated Service: an object, or the path of a YAML/JSON file
   * relative to the application
   *
   * Arrays replace the generated ones.
   */
  template?: string | Record<string, any>;
  /**
   * Knative Eventing Triggers delivering the events of a Broker to the application
   *
   * Each one becomes an `eventing.knative.dev/v1` Trigger whose subscriber is the Service on `path`, the route
   * of a `Webda/CloudEventsReceiver`. `knative manifest` prints them after the Service, `deploy` applies them once
   * the Service is Ready and `knative delete` removes them. Dropped on Cloud Run (use Eventarc).
   *
   * @default []
   */
  triggers: KnativeTrigger[];
  /**
   * File the manifest is written to, relative to the application
   *
   * `knative manifest` writes it instead of printing it, `deploy` writes it before applying it.
   */
  output?: string;
  /**
   * Seconds `deploy` waits for the Service to be Ready
   *
   * @default 300
   */
  readyTimeout: number;

  /**
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    this.platform ??= "knative";
    this.namespace ??= "default";
    this.name ??= "${package.name}";
    this.env ??= {};
    this.envFrom ??= [];
    this.minScale ??= 0;
    this.containerConcurrency ??= 0;
    this.cloudRunReadinessProbe ??= false;
    this.timeoutSeconds ??= 300;
    this.port ??= 8080;
    this.healthPath ??= "/healthz";
    this.revisionSuffix ??= "${git.short}";
    this.visibility ??= "public";
    this.annotations ??= {};
    this.labels ??= {};
    this.triggers ??= [];
    this.readyTimeout ??= 300;
    return this;
  }
}

/**
 * Sanitize a name to a DNS-1123 label: lowercase alphanumerics and dashes, 63 characters at most
 *
 * `@webda/sample-app` gives `webda-sample-app`.
 *
 * @param name - the name
 * @returns the label
 */
export function toDns1123Label(name: string): string {
  const label = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  // No leading or trailing dash, without a `-+$` regex (polynomial on long dash runs)
  let start = 0;
  while (label[start] === "-") {
    start++;
  }
  let end = Math.min(label.length, start + 63);
  while (end > start && label[end - 1] === "-") {
    end--;
  }
  return label.slice(start, end);
}

/**
 * Deep-merge `source` into a copy of `target`: objects merge, arrays and scalars replace
 *
 * @param target - the base object
 * @param source - the overrides
 * @returns the merged copy
 */
export function deepMerge<T extends Record<string, any>>(target: T, source: Record<string, any> = {}): T {
  const result: Record<string, any> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const current = result[key];
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      result[key] = deepMerge(current, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

/**
 * Build the `serving.knative.dev/v1` Service of resolved parameters
 *
 * Pure: the same parameters give the same manifest. Unset optional fields are omitted, the
 * autoscaling values are annotations (strings), the others keep their type.
 *
 * @param params - the parameters, with their templates resolved
 * @param warn - receives the fields dropped or adjusted for the platform
 * @returns the manifest
 */
export function buildKnativeService(
  params: KnativeDeployerParameters,
  warn: (message: string) => void = () => {}
): KnativeServiceManifest {
  if (!params.image) {
    throw new WebdaError.BadRequest("The Knative deployer needs an 'image', or a 'containerDeployer' to push it");
  }
  const cloudRun = params.platform === "cloudrun";
  const name = toDns1123Label(params.name);
  const scale = cloudRun
    ? { min: "autoscaling.knative.dev/minScale", max: "autoscaling.knative.dev/maxScale" }
    : { min: "autoscaling.knative.dev/min-scale", max: "autoscaling.knative.dev/max-scale" };
  const annotations: Record<string, string> = { [scale.min]: `${params.minScale}` };
  if (params.maxScale !== undefined) {
    annotations[scale.max] = `${params.maxScale}`;
  }
  if (params.target !== undefined) {
    if (cloudRun) {
      warn("Cloud Run ignores 'target': it scales on containerConcurrency");
    } else {
      annotations["autoscaling.knative.dev/target"] = `${params.target}`;
    }
  }
  Object.assign(annotations, params.annotations);

  const env = params.healthPath ? { WEBDA_HEALTH_PATH: params.healthPath, ...params.env } : params.env;
  const container: Record<string, any> = {
    image: params.image,
    ports: [{ containerPort: params.port }]
  };
  if (Object.keys(env).length) {
    container.env = Object.entries(env).map(([key, value]) => {
      if (value !== null && typeof value === "object") return { name: key, valueFrom: value };
      if (looksLikeSecret(key, value)) {
        warn(
          `The variable ${key} looks like a secret, and is in clear in the manifest: use ` +
            `"${key}": { "secretKeyRef": { "name": "<secret>", "key": "<key>" } }${cloudRun ? "" : " or 'envFrom'"}`
        );
      }
      return { name: key, value };
    });
  }
  if (params.envFrom.length) {
    if (cloudRun) {
      warn("Cloud Run does not support 'envFrom': use a 'secretKeyRef' in 'env' instead");
    } else {
      container.envFrom = params.envFrom;
    }
  }
  if (params.resources) {
    container.resources = params.resources;
  }
  if (!cloudRun) {
    // On the container: Knative refuses the security context of the pod by default
    container.securityContext = deepMerge(KNATIVE_SECURITY_CONTEXT, params.securityContext);
  } else if (params.securityContext) {
    warn("Cloud Run does not support 'securityContext': it runs the container in its own sandbox");
  }
  if (cloudRun) {
    // `healthPath` depends on the stores: as a startup probe it would fail the deployment, and restart the new
    // instances in a loop, while a database is down
    container.startupProbe = { tcpSocket: { port: params.port } };
  } else if (params.healthPath) {
    container.readinessProbe = { httpGet: { path: params.healthPath } };
  }
  const previewReadiness = cloudRun && params.cloudRunReadinessProbe && !!params.healthPath;
  if (previewReadiness) {
    container.readinessProbe = { httpGet: { path: params.healthPath } };
  }

  const labels: Record<string, string> = { "app.kubernetes.io/managed-by": "webda" };
  const metadata: KnativeServiceManifest["metadata"] = { name, labels };
  if (!cloudRun || params.namespace !== "default") {
    metadata.namespace = params.namespace;
  }
  if (params.visibility === "cluster-local") {
    if (cloudRun) {
      metadata.annotations = { "run.googleapis.com/ingress": "internal" };
    } else {
      labels["networking.knative.dev/visibility"] = "cluster-local";
    }
  }
  if (previewReadiness) {
    metadata.annotations = { ...metadata.annotations, "run.googleapis.com/launch-stage": "BETA" };
  }

  let containerConcurrency = params.containerConcurrency;
  let timeoutSeconds = params.timeoutSeconds;
  if (cloudRun && containerConcurrency > 1000) {
    warn("Cloud Run caps 'containerConcurrency' to 1000");
    containerConcurrency = 1000;
  }
  if (cloudRun && timeoutSeconds > 3600) {
    warn("Cloud Run caps 'timeoutSeconds' to 3600");
    timeoutSeconds = 3600;
  }
  const spec: KnativeServiceManifest["spec"]["template"]["spec"] = {
    // Cloud Run reads 0 as its default (80), be explicit
    ...(cloudRun && containerConcurrency === 0 ? {} : { containerConcurrency }),
    timeoutSeconds,
    containers: [container]
  };
  if (params.serviceAccountName) {
    spec.serviceAccountName = params.serviceAccountName;
  } else if (cloudRun) {
    warn(
      "Without 'serviceAccountName', Cloud Run uses the default service account of the project, which can have wide " +
        "rights: use a dedicated one"
    );
  }
  if (!cloudRun && !params.automountServiceAccountToken) {
    // The token is mounted without the field
    spec.automountServiceAccountToken = false;
  }
  const templateMetadata: Record<string, any> = { annotations };
  if (params.revisionSuffix) {
    templateMetadata.name = toDns1123Label(`${name}-${params.revisionSuffix}`);
  }
  if (Object.keys(params.labels).length) {
    templateMetadata.labels = params.labels;
  }

  return {
    apiVersion: "serving.knative.dev/v1",
    kind: "Service",
    metadata,
    spec: {
      template: { metadata: templateMetadata, spec },
      traffic: params.traffic ?? [{ latestRevision: true, percent: 100 }]
    }
  };
}

/**
 * Build the `eventing.knative.dev/v1` Triggers of resolved parameters
 *
 * Pure like {@link buildKnativeService}. The subscriber of every Trigger is the Service, on the `path` of the
 * receiver.
 *
 * @param params - the parameters, with their templates resolved
 * @param service - the Service the Triggers deliver to
 * @param warn - receives the Triggers dropped for the platform
 * @returns the manifests, none on Cloud Run
 */
export function buildKnativeTriggers(
  params: KnativeDeployerParameters,
  service: KnativeServiceManifest,
  warn: (message: string) => void = () => {}
): KnativeTriggerManifest[] {
  if (!params.triggers.length) {
    return [];
  }
  if (params.platform === "cloudrun") {
    warn("Cloud Run has no Knative Eventing: 'triggers' are dropped, use Eventarc");
    return [];
  }
  const { name, namespace } = service.metadata;
  return params.triggers.map((trigger, index) => {
    const spec: KnativeTriggerManifest["spec"] = {
      broker: trigger.broker ?? "default",
      subscriber: {
        ref: { apiVersion: service.apiVersion, kind: service.kind, name },
        uri: trigger.path ?? "/cloudevents"
      }
    };
    if (trigger.filter && Object.keys(trigger.filter).length) {
      spec.filter = { attributes: trigger.filter };
    }
    if (trigger.filters?.length) {
      spec.filters = trigger.filters;
    }
    return {
      apiVersion: "eventing.knative.dev/v1",
      kind: "Trigger",
      metadata: {
        name: toDns1123Label(trigger.name ?? `${name}-${index}`),
        ...(namespace ? { namespace } : {}),
        labels: { "app.kubernetes.io/managed-by": "webda" }
      },
      spec
    };
  });
}

/**
 * A manifest the deployer manages: the Service, or a Trigger
 */
export type KnativeManifest = KnativeServiceManifest | KnativeTriggerManifest;

/**
 * What identifies a Service or a Trigger on the cluster
 */
export type KnativeServiceReference = Pick<KnativeManifest, "apiVersion" | "kind"> & {
  metadata: { name: string; namespace?: string };
};

/**
 * The `Ready` condition of a Service
 * @param service - the Service read from the cluster
 * @returns the condition, undefined before the controller reports it
 */
export function getReadyCondition(service: KnativeServiceManifest) {
  return service.status?.conditions?.find(condition => condition.type === "Ready");
}

/**
 * A deployer unit pushing the image, the `Webda/ContainerDeployer`
 */
interface ImagePusher {
  /**
   * Push operation
   */
  push(): Promise<string>;
  /**
   * Get the resolved parameters
   */
  getResolvedParameters(): { image?: string };
}

/**
 * Deploy the application as a Knative Service, also valid for Cloud Run
 *
 * Declare it as a unit of a deployment, after the `Webda/ContainerDeployer` building the image:
 * ```json
 * {
 *   "units": [
 *     { "name": "image", "type": "Webda/ContainerDeployer", "image": "ghcr.io/my-org/my-app" },
 *     { "name": "knative", "type": "Webda/KnativeDeployer", "containerDeployer": "image", "namespace": "apps" }
 *   ]
 * }
 * ```
 * then run `webda -d <deployment> knative manifest` to review the Service, `deploy` to push the image,
 * apply the Service and wait for it to be Ready, `knative status` and `knative delete --yes`.
 *
 * The application listens on the injected `PORT` and answers the readiness probe on `healthPath`
 * (the `WEBDA_HEALTH_PATH` environment variable enables it), so it needs no Knative-specific configuration.
 *
 * @WebdaModda
 */
export class KnativeDeployer<T extends KnativeDeployerParameters = KnativeDeployerParameters>
  extends Service<T>
  implements Deployer
{
  /**
   * Kubernetes client, created on the first command touching the cluster
   */
  client?: k8s.KubernetesObjectApi;
  /**
   * Milliseconds between two reads while waiting for the Service to be Ready
   */
  pollInterval = 2000;

  /**
   * Parameters with the deployment templates replaced, and `template` loaded when it is a file
   *
   * @returns the resolved parameters
   */
  getResolvedParameters(): T {
    const variables = getDeploymentVariables(this);
    const resolved: T = resolveDeploymentVariables({ ...this.parameters }, variables);
    if (typeof resolved.template === "string") {
      resolved.template = resolveDeploymentVariables(FileUtils.load(this.resolvePath(resolved.template)), variables);
    }
    return resolved;
  }

  /**
   * Resolve a path against the application folder
   *
   * @param path - the relative or absolute path
   * @returns the absolute path
   */
  protected resolvePath(path: string): string {
    return isAbsolute(path) ? path : join(useApplication().applicationPath ?? process.cwd(), path);
  }

  /**
   * Build the Service manifest, with the `template` overrides merged
   *
   * @param image - the image to deploy, the `image` parameter by default
   * @returns the manifest
   */
  getManifest(image?: string): KnativeServiceManifest {
    const params = this.getResolvedParameters();
    if (image) {
      params.image = image;
    }
    params.automountServiceAccountToken ??= usesPodToken([
      KubernetesStore,
      KubernetesOperator,
      KubernetesClusterService,
      KubeRunner
    ]);
    const manifest = buildKnativeService(params, message => this.log("WARN", message));
    return deepMerge(manifest, typeof params.template === "object" ? params.template : {});
  }

  /**
   * Build the Trigger manifests of the `triggers` parameter
   *
   * @param service - the Service they deliver to, built from the parameters by default
   * @returns the manifests
   */
  getTriggers(service: KnativeServiceManifest = this.getManifest()): KnativeTriggerManifest[] {
    return buildKnativeTriggers(this.getResolvedParameters(), service, message => this.log("WARN", message));
  }

  /**
   * Tell who can reach the Service
   *
   * @param service - its manifest
   */
  protected logExposure(service: KnativeServiceManifest): void {
    const { name, labels, annotations } = service.metadata;
    if (this.parameters.platform === "cloudrun") {
      if (!annotations?.["run.googleapis.com/ingress"]?.startsWith("internal")) {
        this.log(
          "INFO",
          `${name} is public: it accepts requests from the Internet, and IAM (roles/run.invoker) decides who can call it. ` +
            "Set 'visibility' to 'cluster-local' to keep it internal"
        );
      }
    } else if (labels?.["networking.knative.dev/visibility"] !== "cluster-local") {
      this.log(
        "INFO",
        `${name} is public: whoever reaches the ingress of the cluster can call it. ` +
          "Set 'visibility' to 'cluster-local' to keep it inside the cluster"
      );
    }
  }

  /**
   * The Service and its Triggers
   *
   * @param image - the image to deploy, the `image` parameter by default
   * @returns the Service first, then the Triggers
   */
  getManifests(image?: string): KnativeManifest[] {
    const service = this.getManifest(image);
    return [service, ...this.getTriggers(service)];
  }

  /**
   * Serialize manifests as a multi-document YAML
   *
   * @param manifests - the manifests
   * @returns the YAML, one document per manifest
   */
  static toYaml(manifests: KnativeManifest[]): string {
    return manifests.map(manifest => YAMLUtils.stringify(manifest).replace(/\n*$/, "\n")).join("---\n");
  }

  /**
   * Write the manifests to a file
   *
   * @param manifests - the manifests
   * @param output - the file, relative to the application
   * @returns the absolute path
   */
  protected writeManifest(manifests: KnativeManifest[], output: string): string {
    const path = this.resolvePath(output);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, KnativeDeployer.toYaml(manifests));
    this.log("INFO", `Wrote the Knative manifest to ${path}`);
    return path;
  }

  /**
   * Print the Service manifest and its Triggers, or write them to `output`, without touching the cluster
   *
   * Review it, or apply it yourself: `kubectl apply -f` on Knative, `gcloud run services replace` on Cloud Run.
   *
   * @param output - File to write the manifest to, the `output` parameter by default
   * @returns the YAML manifest, one document per resource
   */
  @Command("knative manifest", { description: "Print the Knative Service and Trigger manifests of the application" })
  async manifest(output?: string): Promise<string> {
    const manifests = this.getManifests();
    this.logExposure(manifests[0] as KnativeServiceManifest);
    const yaml = KnativeDeployer.toYaml(manifests);
    const target = output ?? this.parameters.output;
    if (target) {
      this.writeManifest(manifests, target);
    } else {
      useOutput(yaml);
    }
    return yaml;
  }

  /**
   * Kubernetes client of the configured cluster
   *
   * @returns the client
   */
  getClient(): k8s.KubernetesObjectApi {
    this.client ??= getKubernetesApiClient(this.parameters);
    return this.client;
  }

  /**
   * Header identifying a Service or a Trigger on the cluster
   *
   * @param manifest - the manifest, the Service built from the parameters by default
   * @returns the apiVersion, kind, name and namespace
   */
  protected getReference(manifest: KnativeServiceReference = this.getManifest()): KnativeServiceReference {
    return {
      apiVersion: manifest.apiVersion,
      kind: manifest.kind,
      metadata: { name: manifest.metadata.name, namespace: manifest.metadata.namespace }
    };
  }

  /**
   * Read a Service or a Trigger from the cluster
   *
   * @param manifest - the manifest identifying it
   * @returns the resource, undefined when it does not exist
   */
  async read<T extends KnativeManifest = KnativeServiceManifest>(
    manifest?: KnativeServiceReference
  ): Promise<T | undefined> {
    try {
      return await this.getClient().read<T>(this.getReference(manifest));
    } catch (err) {
      if (err instanceof k8s.ApiException && err.code === 404) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Create a Service or a Trigger, or server-side apply it when it exists: the `webda` field manager owns the fields
   *
   * @param manifest - the manifest
   * @returns the resource as stored by the cluster
   */
  async apply<T extends KnativeManifest>(manifest: T): Promise<T> {
    const client = this.getClient();
    const { name, namespace } = manifest.metadata;
    if (await this.read(manifest)) {
      this.log("INFO", `Applying the Knative ${manifest.kind} ${namespace}/${name}`);
      return client.patch(manifest, undefined, undefined, "webda", true, k8s.PatchStrategy.ServerSideApply);
    }
    this.log("INFO", `Creating the Knative ${manifest.kind} ${namespace}/${name}`);
    return client.create(manifest, undefined, undefined, "webda");
  }

  /**
   * Wait for the Service to be Ready
   *
   * @param manifest - the manifest identifying it
   * @param generation - the generation the status must report, so a previous Ready revision does not count
   * @returns the ready Service
   * @throws WebdaError.CodeError `KNATIVE_NOT_READY` with the condition reason and message, or
   * `KNATIVE_TIMEOUT` after `readyTimeout` seconds
   */
  async waitReady(manifest: KnativeServiceReference, generation?: number): Promise<KnativeServiceManifest> {
    const { name, namespace } = manifest.metadata;
    const deadline = Date.now() + this.parameters.readyTimeout * 1000;
    for (;;) {
      const service = await this.read(manifest);
      const ready = service ? getReadyCondition(service) : undefined;
      const observed = service?.status?.observedGeneration ?? 0;
      if (service && ready && (generation === undefined || observed >= generation)) {
        if (ready.status === "True") {
          return service;
        }
        if (ready.status === "False") {
          throw new WebdaError.CodeError(
            "KNATIVE_NOT_READY",
            `Knative Service ${namespace}/${name} is not ready: ${ready.reason ?? "Unknown"}: ${ready.message ?? ""}`
          );
        }
      }
      if (Date.now() >= deadline) {
        throw new WebdaError.CodeError(
          "KNATIVE_TIMEOUT",
          `Knative Service ${namespace}/${name} is not ready after ${this.parameters.readyTimeout}s` +
            (ready ? `: ${ready.reason ?? ready.status}: ${ready.message ?? ""}` : "")
        );
      }
      await new Promise(resolve => setTimeout(resolve, this.pollInterval));
    }
  }

  /**
   * Push the image with the `containerDeployer` unit, create or apply the Service, wait for it to be Ready,
   * then apply its Triggers
   *
   * @returns the ready Service
   */
  @Command("deploy", { description: "Deploy the application as a Knative Service" })
  async deploy(): Promise<KnativeServiceManifest> {
    let image: string | undefined;
    if (this.parameters.containerDeployer) {
      const pusher = useService(this.parameters.containerDeployer as any) as unknown as ImagePusher | undefined;
      if (!pusher?.push) {
        throw new WebdaError.BadRequest(
          `The '${this.getName()}' unit needs a Webda/ContainerDeployer unit named '${this.parameters.containerDeployer}'`
        );
      }
      const digest = await pusher.push();
      image = `${pusher.getResolvedParameters().image}@${digest}`;
    }
    const manifest = this.getManifest(image);
    this.logExposure(manifest);
    const triggers = this.getTriggers(manifest);
    if (this.parameters.output) {
      this.writeManifest([manifest, ...triggers], this.parameters.output);
    }
    const applied = await this.apply(manifest);
    const service = await this.waitReady(manifest, applied.metadata.generation);
    useLog(
      "INFO",
      `Knative Service ${manifest.metadata.name} is ready: ${service.status?.url ?? "no url"} ` +
        `(revision ${service.status?.latestReadyRevisionName ?? "unknown"})`
    );
    for (const trigger of triggers) {
      await this.apply(trigger);
      useLog(
        "INFO",
        `Knative Trigger ${trigger.metadata.name} delivers ${trigger.spec.broker} to ${trigger.spec.subscriber.uri}`
      );
    }
    return service;
  }

  /**
   * Print the URL, the revisions and the traffic of the Service
   *
   * @returns the Service, undefined when it does not exist
   */
  @Command("knative status", { description: "Print the status of the Knative Service" })
  async status(): Promise<KnativeServiceManifest | undefined> {
    const reference = this.getReference();
    const { name, namespace } = reference.metadata;
    const service = await this.read(reference);
    if (!service) {
      useOutput(`Knative Service ${namespace}/${name} does not exist`);
      return undefined;
    }
    const ready = getReadyCondition(service);
    const lines = [
      `Service: ${namespace}/${name}`,
      `URL: ${service.status?.url ?? "-"}`,
      `Ready: ${ready?.status ?? "Unknown"}${ready?.reason ? ` (${ready.reason}: ${ready.message ?? ""})` : ""}`,
      `Latest created revision: ${service.status?.latestCreatedRevisionName ?? "-"}`,
      `Latest ready revision: ${service.status?.latestReadyRevisionName ?? "-"}`,
      "Traffic:"
    ];
    for (const target of service.status?.traffic ?? []) {
      lines.push(
        `  ${`${target.percent ?? 0}%`.padStart(4)}  ${target.revisionName ?? "latest"}` +
          `${target.tag ? ` (${target.tag})` : ""}${target.url ? `  ${target.url}` : ""}`
      );
    }
    useOutput(lines.join("\n"));
    return service;
  }

  /**
   * Delete the Triggers, then the Service and its revisions
   *
   * @param yes - Confirm the deletion
   */
  @Command("knative delete", { description: "Delete the Knative Service and its Triggers, requires --yes" })
  async delete(yes: boolean = false): Promise<void> {
    const manifest = this.getManifest();
    const reference = this.getReference(manifest);
    const { name, namespace } = reference.metadata;
    if (!yes) {
      throw new WebdaError.BadRequest(`Deleting the Knative Service ${namespace}/${name} requires --yes`);
    }
    for (const trigger of this.getTriggers(manifest)) {
      if (!(await this.read(trigger))) {
        continue;
      }
      await this.getClient().delete(this.getReference(trigger));
      this.log("INFO", `Deleted the Knative Trigger ${namespace}/${trigger.metadata.name}`);
    }
    await this.getClient().delete(reference);
    this.log("INFO", `Deleted the Knative Service ${namespace}/${name}`);
  }
}

export default KnativeDeployer;

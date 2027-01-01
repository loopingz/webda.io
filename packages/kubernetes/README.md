# @webda/kubernetes module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/kubernetes)](https://www.npmjs.com/package/@webda/kubernetes)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-kubernetes -->

[![Webda Kubernetes](https://i.ytimg.com/vi/04uWTd03Fjc/hqdefault.jpg)](https://www.youtube.com/watch?v=04uWTd03Fjc)
<!-- /webda-video -->

> Kubernetes integration for Webda — `KubeRunner` dispatches async jobs as Kubernetes batch Jobs, `KubernetesStore` stores models as custom resources, `KubernetesCronExporter` exports the application crons as CronJobs, and `KnativeDeployer` deploys the application as a Knative (or Cloud Run) Service.

## When to use it

- You are using `@webda/async` and want async job workers to run as Kubernetes Jobs (one pod per job, auto-retried, auto-cleaned).
- You need to run the scheduled operations of the application as Kubernetes CronJobs (`webda kubernetes cronExport`).
- You read Kubernetes resources from a service: typed API clients and a self-restarting informer for custom resources.
- You store configuration-like models as Kubernetes custom resources (`KubernetesStore`), editable with kubectl/GitOps.
- You reconcile those models like a Kubernetes controller (`KubernetesOperator`).
- You deploy the application as a scale-to-zero HTTP service on Knative Serving or Google Cloud Run (`KnativeDeployer`).

## Install

```bash
pnpm add @webda/kubernetes
```

## Configuration

### KubeRunner (async job runner)

```json
{
  "services": {
    "kubeRunner": {
      "type": "KubeRunner",
      "jobImage": "my-registry/my-webda-app:latest",
      "context": "my-k8s-context",
      "actions": ["AsyncOperationAction", "AsyncWebdaAction"]
    },
    "asyncJobService": {
      "type": "Webda/AsyncJobService",
      "queue": "AsyncActionsQueue",
      "runners": ["kubeRunner"]
    }
  }
}
```

| Parameter      | Type             | Default | Required | Description                                                                                |
| -------------- | ---------------- | ------- | -------- | ------------------------------------------------------------------------------------------ |
| `jobImage`     | string           | —       | Yes*     | Docker image to use for the Kubernetes Job pod (`*` or `jobResources`)                     |
| `jobResources` | object \| string | —       | Yes*     | Full Kubernetes Job manifest (object or path to YAML file) overriding the default template |
| `actions` | string[] | `[]` | No | Job types this runner launches: `AsyncOperationAction` for operations, `AsyncWebdaAction` for service methods, see [Runners](../async/README.md#runners). A type listed by no runner is only launched with `fallbackOnFirst` on the `AsyncJobService` |
| `config`       | string \| object | —       | No       | Kubernetes config path or inline `K8sConfiguration` (defaults to in-cluster config)        |
| `context`      | string           | —       | No       | Kubernetes context name (from kubeconfig) to use                                           |

The job receives its `JOB_*` variables in every container. `JOB_SECRET_KEY`, which signs its status reports, comes from a
Secret `webda-job-<uuid>` created with the Job, owned by it and deleted with it: who can only read the Jobs and the pods
does not see the key. The service account of the application needs the right to `create` and `delete` the Jobs and to
`create` the Secrets in the namespace of the Jobs. When the Secret cannot be created, the Job is deleted and the launch fails.

In `jobResources`, use the variable of the container: a `${JOB_SECRET_KEY}` template writes the key in the resource.

The default Job runs as the user 1000 (`node` in the Node.js images), not root, without privilege escalation nor
capabilities; its volumes belong to the group 1000. It gets the token of the service account only when the application has a `KubernetesStore`,
`KubernetesOperator` or `KubernetesClusterService` without a `config` of its own. For anything else (another user, a
volume, a service account), give the whole Job in `jobResources`: it is used as is.

### KnativeDeployer (Knative Serving / Cloud Run)

A deployment unit generating and applying a `serving.knative.dev/v1` Service for the application image,
usually chained to the `Webda/ContainerDeployer` of `@webda/oci`:

```jsonc title="deployments/production.jsonc"
{
  "units": [
    { "name": "image", "type": "Webda/ContainerDeployer", "image": "ghcr.io/acme/api" },
    {
      "name": "knative",
      "type": "Webda/KnativeDeployer",
      "containerDeployer": "image",
      // Used by `knative manifest`; `deploy` replaces it with the pushed digest
      "image": "ghcr.io/acme/api:${git.version}",
      "namespace": "apps",
      "minScale": 1,
      "env": { "NODE_ENV": "production" }
    }
  ]
}
```

```bash
webda -d production knative manifest   # print the Service without touching the cluster (needs `image`)
webda -d production deploy             # push the image, create or server-side apply the Service, wait for Ready
webda -d production knative status     # URL, revisions, traffic
webda -d production knative delete --yes
```

| Parameter                          | Type             | Default             | Description                                                                                        |
| ---------------------------------- | ---------------- | ------------------- | -------------------------------------------------------------------------------------------------- |
| `image` / `containerDeployer`      | string           | —                   | Image to deploy, or the `ContainerDeployer` unit pushing it (the revision is pinned to its digest) |
| `namespace` / `name`               | string           | `default` / package | Target namespace, Service name sanitized to DNS-1123                                               |
| `minScale` / `maxScale` / `target` | number           | `0` / — / —         | Autoscaling annotations                                                                            |
| `containerConcurrency`             | number           | `0`                 | Concurrent requests per replica, `0` for unlimited                                                 |
| `env` / `envFrom` / `resources`    | object           | `{}` / `[]` / —     | Container settings                                                                                 |
| `securityContext`                  | object           | unprivileged        | Merged over the default: user 1000, not root, no privilege escalation, no capability               |
| `automountServiceAccountToken`     | boolean          | when needed         | Token of the service account in the pods, by default when a service uses the Kubernetes API        |
| `visibility`                       | string           | `public`            | `cluster-local` keeps the Service off the external ingress                                         |
| `port` / `healthPath`              | number / string  | `8080` / `/healthz` | Listening port (injected as `PORT`) and readiness probe path (enabled through `WEBDA_HEALTH_PATH`) |
| `traffic`                          | array            | latest 100%         | Traffic split between revisions                                                                    |
| `revisionSuffix`                   | string           | `${git.short}`      | Deterministic revision names                                                                       |
| `platform`                         | string           | `knative`           | `cloudrun` adjusts the manifest for `gcloud run services replace`                                  |
| `triggers`                         | array            | `[]`                | Knative Eventing `Trigger`s delivering a Broker to the `Webda/CloudEventsReceiver` route (`path`)  |
| `template` / `output`              | object \| string | —                   | Deep-merged overrides, file the manifest is written to                                             |
| `config` / `context` / `timeout`   |                  | kubeconfig          | Cluster access, as the other services                                                              |

The other parameters of `Webda/KnativeDeployer`:

<!-- webda-parameters: kubernetes Webda/KnativeDeployer only=annotations,cloudRunReadinessProbe,labels,readyTimeout,serviceAccountName,timeoutSeconds -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `annotations` | object | `{}` | Annotations of the revision template, added to the autoscaling ones |
| `cloudRunReadinessProbe` | boolean | `false` | Also emit a `readinessProbe` on `healthPath` for Cloud Run, next to the startup probe |
| `labels` | object | `{}` | Labels of the revision template |
| `readyTimeout` | number | `300` | Seconds `deploy` waits for the Service to be Ready |
| `serviceAccountName` | string | — | Service account of the pods |
| `timeoutSeconds` | number | `300` | Seconds a request can take before the revision times it out |

<!-- /webda-parameters -->

Only `deploy` asks the `containerDeployer` unit for the image: `knative manifest` reads `image` and fails without it,
so set both when you want to review the manifest before deploying.

The application needs no Knative-specific configuration: the `HttpServer` listens on `$PORT`, answers the
readiness probe on `healthPath` and drains its in-flight requests on `SIGTERM`. With `triggers`, `knative manifest`
prints an `eventing.knative.dev/v1` Trigger per entry after the Service (multi-document YAML), `deploy` applies them
once the Service is Ready and `knative delete` removes them; the events reach the `Webda/CloudEventsReceiver` of
`@webda/cloudevents`. See the [Knative deployment guide](https://webda.io/docs/Deployments/Knative) for the Cloud
Run differences, the cold-start guidance, the stateless rules and the Eventing contract.

## Usage

```typescript
// Workers are dispatched automatically by AsyncJobService.
// KubeRunner translates each AsyncAction into a Kubernetes Job:
//
// 1. AsyncJobService.launchAsAsyncAction("MyService", "runReport", reportId)
//    → saves AsyncAction to store → sends to queue
//
// 2. KubeRunner picks up the queue message and creates a Kubernetes Job:
//    kubectl get jobs
//    NAME                          COMPLETIONS   DURATION
//    kuberunner-abc123             1/1           12s
//
// 3. The Job pod runs: webda async run
//    → calls MyService.runReport(reportId) inside the cluster
```

To run locally (without Kubernetes), switch to `ServiceRunner`:

```jsonc
{
  "services": {
    "asyncJobService": {
      "runners": ["serviceRunner"] // swap in for dev
    }
  }
}
```

### KubernetesStore (models as custom resources)

```json
{
  "services": {
    "tenantStore": {
      "type": "Webda/KubernetesStore",
      "group": "myapp.example.com",
      "namespace": "tenants",
      "models": ["MyApp/Tenant"],
      "labelFields": { "MyApp/Tenant": ["plan"] },
      "statusFields": { "MyApp/Tenant": ["ready"] }
    }
  }
}
```

Each model of `models` is a CustomResourceDefinition `<plural>.<group>`; its subclasses share its resources. The primary
key is the resource name (a lowercase DNS subdomain: a composite key needs `-` or `.` as `PrimaryKeySeparator`), the
stored fields its `spec`, the `statusFields` its `status`. Writes are optimistic (`resourceVersion`, retried on
conflict); `=` and `IN` on `labelFields` are filtered by the API server, the rest of a query in memory.

The `spec` is read as the input of a user: the fields a client cannot write (`@readOnly`, `@serverOnly`, behaviors,
`getProtectedAttributes()`) are stored in the `status` and ignored, with a warning, in the `spec`. Give the right to update
`<plural>/status` to the application only.

`webda kubernetes crd export --target ./crds` writes the definitions to apply; `webda kubernetes crd install` applies them
from a Job, and `installCrds: true` at init (needs the rights on `customresourcedefinitions`).
`webda kubernetes rbac export --target ./rbac.yaml --serviceAccount my-app` writes the service account (`webda` by default),
Roles, ClusterRole and bindings the stores, the operators and the cluster service need. The rights to install the
definitions go to another account (`--installServiceAccount`).

The parameters that `Webda/KubernetesStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: kubernetes Webda/KubernetesStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

`KubernetesClusterService` elects the leaders of the application on `coordination.k8s.io` Leases, in its `namespace`: one
named `leaseName` for the application, and one named `<leaseName>-<name>` per named lease (`<leaseName>-cron` for the
replicas running the crons, `<leaseName>-migration-<store>` for a `MigrationStore` that starts by itself). A replica takes
a named Lease only while it runs the work. The export gives `create` on `leases`, and `get` and `update` on these Leases
by name: the one of the application and one per name that a configured service returns from `getLeaderLeases()`. Export
and apply the rights again when a service using a named lease is added: without them the replicas log
`Cannot acquire or renew the cluster lease <name>` and the work does not run.

These commands, and `webda kubernetes cronExport`, need no service in the configuration: the command line adds
`Webda/KubernetesCrdExporter` and `Webda/KubernetesCronExporter` when the module is installed.

| Parameter                      | Default                           | Description                                                                                 |
| ------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------- |
| `group`                        | — (required)                      | API group of the custom resources                                                           |
| `version`                      | `v1`                              | API version                                                                                 |
| `namespace`                    | `default`                         | Namespace of the resources (ignored for `Cluster` scope)                                    |
| `scope`                        | `Namespaced`                      | `Namespaced` or `Cluster`                                                                   |
| `labelFields`                  | `{}`                              | Fields mirrored as labels, by model                                                         |
| `statusFields`                 | `{}`                              | Fields written through the status subresource, by model                                     |
| `serverFieldsFromSpec`         | `false`                           | Migration only: read the server fields of earlier versions in the spec                      |
| `installCrds`                  | `false`                           | Create or update the definitions at init                                                    |
| `conflictTimeout`              | `30000`                           | Time a read-modify-write is sent again on conflicts, in milliseconds                        |
| `watch`                        | `false`                           | Emit the repository events of the changes made by others (kubectl, GitOps, another replica) |
| `config`, `context`, `timeout` | in-cluster / kubeconfig, 10000 ms | Kubernetes client                                                                           |

Kubernetes is not a database: use it for configuration-like models (tens to thousands of objects, at most ~1.5 MiB
each). A label field must hold label-compatible values; resources created with kubectl need the labels too to be found
by a query on them.

Each page of a query lists the resources of the model, 500 per request to the API server, or the ones a `=` or `IN` on
its `labelFields` keeps: a page costs the whole list, whatever its `LIMIT`. For the query of a client, the resources
listed count in its [limits](../../docs/pages/Modules/core/Stores.md#work-done-for-a-client-query), which the queries of a request share, and
the pages a request reads of one query list once. The query is refused with a `400` when its list goes past what is
left of `maxItems`, or takes longer than
`maxTime`: a list cannot be continued from where it stopped. Filter on a label field to shorten it.

The parameters of `Webda/KubernetesClusterService`:

<!-- webda-parameters: kubernetes Webda/KubernetesClusterService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `config` | string \| object | — | Kubernetes configuration, the pod's service account or the local kubeconfig when unset |
| `context` | string | — | Kubernetes context to use |
| `instanceId` | string | — | Identity of this instance, unique per process: defaults to `<HOSTNAME or hostname()>-<pid>-<random>` |
| `leaseDuration` | number | `15000` | Milliseconds a lease is valid without renewal |
| `leaseName` | string | `"leader"` | Name of the lease of the application, and prefix of its named leases (`<leaseName>-<name>`) |
| `namespace` | string | — | Namespace of the Leases, defaults to `POD_NAMESPACE`, else the namespace of the pod's service account, else `default` |
| `renewInterval` | number | `5000` | Milliseconds between two attempts to acquire or renew the lease, lower than `leaseDuration` |
| `timeout` | number | — | Milliseconds before a request to the Kubernetes API is aborted, no timeout when unset |

<!-- /webda-parameters -->

### KubernetesOperator (reconcile models)

```typescript fragment
class Tenant extends UuidModel implements Reconcilable {
  name!: string;
  ready?: boolean;

  async reconcile() {
    // provision a database, a namespace...
    await (this as Tenant).patch({ ready: true });
    // optional: reconcile again later
    return { requeueAfter: 60_000 };
  }

  async finalize() {
    // clean up before the object is deleted (needs `finalizer`)
  }
}
```

```json
{
  "services": {
    "tenantOperator": {
      "type": "Webda/KubernetesOperator",
      "models": ["MyApp/Tenant"],
      "finalizer": "myapp.example.com/finalizer"
    }
  }
}
```

`webda kubernetes operator` runs it (or `autoStart: true` at init). The models must be stored in a `KubernetesStore`; the
CRD of a model with a `reconcile` method gets a status subresource with `observedGeneration` and `conditions`.

- `reconcile()` is called when the spec changes (`metadata.generation`), on resync (`resyncPeriod`, 5 min) and again
  after a failure (exponential backoff up to `maxBackoff`). Status-only changes, its own included, are not reconciled.
- The status gets `observedGeneration` and a `Ready` condition (`Reconciled` or `ReconcileError`). The
  message has the text of an error made for the user (a `WebdaError` with a 4xx status), else an identifier to find it
  in the log.
- With `finalizer`, it is added to the objects and `finalize()` runs before the API server deletes them.
- The model of a resource is recorded in `status.webdaModel` when it is first seen: changing its `webda.io/model`
  annotation afterwards is reported in a condition and ignored.
- With `leaderElection` (default), only the replica holding the `coordination.k8s.io` Lease reconciles: the service
  account needs `get`, `create` and `update` on `leases`, and `get`, `list`, `watch`, `update` on the resources and
  their status.
- Metrics: `reconcile_total{model,result}`, `reconcile_duration_seconds{model}`, `queue_depth{model}`.

### API clients and informer

```typescript
import * as k8s from "@kubernetes/client-node";
import { getKubernetesApiClient, KubernetesInformer } from "@webda/kubernetes";

// In-cluster service account, else the local kubeconfig; each request aborts after 4s
const core = getKubernetesApiClient({ timeout: 4000 }, k8s.CoreV1Api);
await core.listNamespacedPod({ namespace: "default" });

// List then watch custom resources, restarting with a backoff after any error
const projects = new KubernetesInformer({ timeout: 4000 }, { group: "example.com", version: "v1", plural: "projects" });
projects.on("change", project => console.log("changed", project.metadata?.name));
projects.on("error", err => console.error("informer restarts", err));
await projects.start(); // resolves after the first list, check projects.synced
projects.list();
```

The informer needs the `list` and `watch` verbs on the resource.

## Reference

- API reference: [webda.io/typedoc/kubernetes](https://webda.io/typedoc/kubernetes/)
- Source: [`packages/kubernetes`](https://github.com/loopingz/webda.io/tree/main/packages/kubernetes)
- Related: [`@webda/async`](../async) for the job orchestration layer; [`@webda/aws`](../aws) for `LambdaPackager` and `CloudFormationDeployer` as AWS equivalents; [`@webda/core`](../core) for the `Runner` base class.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)

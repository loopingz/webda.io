# Knative and Cloud Run

`Webda/KnativeDeployer` (`@webda/kubernetes`) deploys the application as a
[Knative Serving](https://knative.dev/docs/serving/) `Service`: a container serving HTTP, scaled on demand
(down to zero), with revisions and traffic splitting. Google Cloud Run implements the same API, so the same
manifest works there with `platform: "cloudrun"`.

The deployer only needs a cluster with Knative Serving installed (and an ingress like Kourier or Istio), or
a Cloud Run project: installing them is out of scope.

## Setup

Declare the deployer as a unit of a deployment, usually after the [`Webda/ContainerDeployer`](./Docker.md)
building the image:

```jsonc title="deployments/production.jsonc"
{
  "units": [
    {
      "name": "image",
      "type": "Webda/ContainerDeployer",
      "image": "ghcr.io/acme/api",
      "tags": ["${git.version}"]
    },
    {
      "name": "knative",
      "type": "Webda/KnativeDeployer",
      "containerDeployer": "image",
      // Used by `knative manifest`; `deploy` replaces it with the pushed digest
      "image": "ghcr.io/acme/api:${git.version}",
      "namespace": "apps",
      "minScale": 1,
      "maxScale": 20,
      "containerConcurrency": 80,
      "env": { "NODE_ENV": "production" },
      "envFrom": [{ "secretRef": { "name": "api-secrets" } }],
      "traffic": [
        { "latestRevision": true, "percent": 90 },
        { "revisionName": "api-4f2a1c3", "percent": 10, "tag": "previous" }
      ]
    }
  ]
}
```

```bash
webda -d production knative manifest   # prints the Service, touches nothing
webda -d production deploy             # pushes the image, applies the Service, waits for Ready
webda -d production knative status     # URL, revisions and traffic
webda -d production knative delete --yes
```

`deploy` runs the `deploy` command of every unit of the deployment: with `containerDeployer` set, the Knative
unit calls the image unit itself and pins the revision to the pushed digest
(`ghcr.io/acme/api@sha256:...`), so leave the `ContainerDeployer` unit first or let the Knative unit push
for it. Without `containerDeployer`, set `image` to the reference to deploy (templates like
`${git.version}` apply). Only `deploy` asks the `containerDeployer` unit for the image: `knative manifest` reads
`image` and fails without it, so set both to review the manifest before deploying.

The Service is created, then [server-side applied](https://kubernetes.io/docs/reference/using-api/server-side-apply/)
with the `webda` field manager: fields set by other tools (a `kubectl annotate`) are kept, the fields of the
manifest are owned by webda. `deploy` then waits for the `Ready` condition of the new generation
(`readyTimeout`, 300s) and prints the URL; a `Ready=False` condition fails the command with its reason and
message (`KNATIVE_NOT_READY`).

## Runtime: what the application does for Knative

Nothing specific is needed in the application:

- **Port**: Knative and Cloud Run inject the `PORT` environment variable; the `HttpServer` listens on it when
  its `port` parameter is not set (the configuration always wins over the environment).
- **Readiness**: the deployer sets `WEBDA_HEALTH_PATH` in the container to `healthPath` (`/healthz`), which
  enables the probe route of the `HttpServer`. It answers `200 {"status":"ok"}` once the application is ready,
  `503 {"status":"starting"}` before, `503 {"status":"unavailable"}` while a store or a service that protects the
  application [has failed to start](../Modules/core/Lifecycle.md#when-a-service-does-not-start), and
  `503 {"status":"stopping"}` while the server drains. Another service that failed keeps `200`. A service in a reduced
  state adds `"degraded":true`, still with a `200`, and is named in the log. The route is
  answered before the routing and needs no authentication: the names of the failed services are only in the log, and in
  `failed` with `webda debug` or `healthDetails: true` (for a path that cannot be reached from outside). Set `healthPath`
  to `""` for a TCP probe instead: it does not see a service that failed.
- **Graceful shutdown**: on `SIGTERM`, the CLI stops the `HttpServer`: it refuses new connections, answers
  `503` on the health path and waits for the requests in the web pipeline up to `shutdownGracePeriod` (10s),
  then closes every connection (idle keep-alive, streams kept open after their handler, gRPC streams) and
  stops the services, then the stores, each within the `stopTimeout` application parameter (30s). Keep the whole
  stop below the revision `timeoutSeconds` (Knative uses it as the pod termination grace period), see
  [Health and graceful stop](./Production.md#health-and-graceful-stop), and expect requests longer than
  `shutdownGracePeriod` to be cut.

```json title="webda.config.json (optional, the environment enables the same)"
{
  "services": {
    "HttpServer": { "healthPath": "/healthz", "shutdownGracePeriod": 10000 }
  }
}
```

## Parameters

Every string accepts the deployment templates (`${package.version}`, `${git.short}`, `${deployment}`,
`${deployer.name}`, `${env.MY_VAR}`, ...).

| Parameter                | Type                                                  | Default                                        | Description                                                                                                                           |
| ------------------------ | ----------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `config` / `context`     | string \| object / string                             | default kubeconfig                             | Cluster access, see [Kubernetes](./Kubernetes/Kubernetes.md); `config` can be encrypted with `webda config encrypt`                   |
| `timeout`                | number                                                | —                                              | Milliseconds before a Kubernetes API request is aborted                                                                               |
| `platform`               | `"knative"` \| `"cloudrun"`                           | `"knative"`                                    | Adjusts the manifest for Cloud Run, see below                                                                                         |
| `namespace`              | string                                                | `"default"`                                    | Namespace of the Service (the project on Cloud Run)                                                                                   |
| `name`                   | string                                                | `"${package.name}"`                            | Name of the Service, sanitized to a DNS-1123 label (`@acme/api` gives `acme-api`)                                                     |
| `image`                  | string                                                | —                                              | Image to deploy, required unless `containerDeployer` provides it; `knative manifest` always needs it                                  |
| `containerDeployer`      | string                                                | —                                              | Name of a `Webda/ContainerDeployer` unit: `deploy` pushes with it and deploys the digest                                              |
| `env`                  | object                                                | `{}`                                           | Environment variables, `WEBDA_HEALTH_PATH` is added from `healthPath`; a value can be a `secretKeyRef`, see [Security](#security)                                                            |
| `envFrom`                | `{ secretRef?, configMapRef?, prefix? }[]`            | `[]`                                           | Secrets and ConfigMaps loaded as environment variables                                                                                |
| `minScale`               | number                                                | `0`                                            | `autoscaling.knative.dev/min-scale`: `0` scales to zero when idle                                                                     |
| `maxScale`               | number                                                | —                                              | `autoscaling.knative.dev/max-scale`                                                                                                   |
| `target`                 | number                                                | —                                              | `autoscaling.knative.dev/target`: concurrent requests per replica the autoscaler aims for                                             |
| `containerConcurrency`   | number                                                | `0`                                            | Hard limit of concurrent requests per replica, `0` for unlimited (Node handles concurrency, do not use `1`)                           |
| `timeoutSeconds`         | number                                                | `300`                                          | Request timeout of the revision                                                                                                       |
| `resources`              | `{ limits?, requests? }`                              | —                                              | Compute resources of the container                                                                                                    |
| `port`                   | number                                                | `8080`                                         | `containerPort`, injected as `PORT`                                                                                                   |
| `healthPath`             | string                                                | `"/healthz"`                                   | Readiness probe path, `""` for a TCP probe (on Cloud Run, see below)                                                                  |
| `cloudRunReadinessProbe` | boolean                                               | `false`                                        | Cloud Run only: also emit a readiness probe on `healthPath` (Preview, see below)                                                      |
| `traffic`                | `{ revisionName?, latestRevision?, percent, tag? }[]` | `[{ "latestRevision": true, "percent": 100 }]` | Traffic split, a `tag` gives the target its own URL                                                                                   |
| `revisionSuffix`         | string                                                | `"${git.short}"`                               | Revision name `<name>-<suffix>`, `""` to let Knative generate it                                                                      |
| `serviceAccountName`     | string                                                | —                                              | Service account of the pods                                                                                                           |
| `automountServiceAccountToken` | boolean                                               | when the application uses the Kubernetes API   | Mount the token of the service account in the pods, see [Security](#security) |
| `securityContext`      | object                                                | unprivileged, see [Security](#security)        | Security context of the container, merged over the default one |
| `visibility`           | `"public"` \| `"cluster-local"`                       | `"public"`                                     | `public` accepts requests from outside the cluster, `cluster-local` keeps the Service off the external ingress                                                                            |
| `annotations`            | object                                                | `{}`                                           | Annotations of the revision template, added to the autoscaling ones (set `autoscaling.knative.dev/class` here for the HPA autoscaler) |
| `labels`                 | object                                                | `{}`                                           | Labels of the revision template                                                                                                       |
| `template`               | object \| string                                      | —                                              | Overrides deep-merged on the generated Service: an object or the path of a YAML/JSON file; arrays replace                             |
| `output`                 | string                                                | —                                              | File the manifest is written to: `knative manifest` writes it instead of printing, `deploy` writes it before applying                 |
| `readyTimeout`           | number                                                | `300`                                          | Seconds `deploy` waits for the Service to be Ready                                                                                    |

### Revisions

With the default `revisionSuffix`, the revision is named after the commit (`api-4f2a1c3`): deploying the
same commit twice applies the same template and creates no new revision. Knative refuses a different template
under an existing revision name, so a configuration change without a new commit needs another suffix
(`"${git.short}-${env.BUILD_NUMBER}"`), or `revisionSuffix: ""` to let Knative generate names (then every
apply with a change creates a revision, identical applies still do not).

### Overrides

`template` is deep-merged on the generated Service, for anything the parameters do not cover:

```jsonc
{
  "type": "Webda/KnativeDeployer",
  "image": "ghcr.io/acme/api:${git.version}",
  "template": {
    "spec": { "template": { "spec": { "nodeSelector": { "kubernetes.io/arch": "arm64" } } } }
  }
}
```

A string is the path of a YAML or JSON file relative to the application, with the same templates. Arrays
(`containers`, `traffic`, `envFrom`) replace the generated ones: a `containers` of yours has no security context unless
you write it.

## Security

**The Service is public by default**: whoever reaches the ingress of the cluster can call it, and `knative manifest` and
`deploy` say so. Set `visibility: "cluster-local"` for an internal application. The routes of the application do their own
authentication.

The container runs with these defaults, which match the `restricted` Pod Security Standard:

```yaml
automountServiceAccountToken: false
containers:
  - securityContext:
      allowPrivilegeEscalation: false
      capabilities: { drop: ["ALL"] }
      runAsNonRoot: true
      runAsUser: 1000
      seccompProfile: { type: RuntimeDefault }
```

- 1000 is the user `node` of the Node.js images, the base of `Webda/ContainerDeployer`. For an image with another user:
  `"securityContext": { "runAsUser": 65532 }`. Each default can be replaced this way.
- The group is the one of the user in the image: Knative accepts `runAsGroup`, and the `fsGroup` of the pod, only with its
  [feature flag](https://knative.dev/docs/serving/configuration/feature-flags/) `kubernetes.podspec-securitycontext`.
- An application that writes in its own folder needs this folder to belong to the user in the image, or an `emptyDir`
  volume. A persistent volume needs its own feature flags, and the `fsGroup` one when it belongs to root:
  `"template": { "spec": { "template": { "spec": { "securityContext": { "fsGroup": 1000 } } } } }`.
- The root file system is writable, as an application can write temporary files. When yours does not, or when it has a
  volume for them, add `"securityContext": { "readOnlyRootFilesystem": true }`.
- The token of the service account is only mounted when the application has a `KubernetesStore`, `KubernetesOperator`,
  `KubernetesClusterService` or `KubeRunner` service without a `config` of its own. If your code calls the Kubernetes API
  another way, set `automountServiceAccountToken: true`.

The values of `env` are in clear in the manifest, for whoever can read the Service. A variable that looks like a secret
(`DB_PASSWORD`, `API_TOKEN`, a URL with a password) gives a warning: reference a Secret instead.

```jsonc
{
  "env": {
    "NODE_ENV": "production",
    "DB_PASSWORD": { "secretKeyRef": { "name": "api-secrets", "key": "db-password" } }
  }
}
```

## Cloud Run

`platform: "cloudrun"` produces a manifest `gcloud run services replace` accepts; applying through the
Google API is not supported, run `gcloud` on the `knative manifest` output:

```bash
webda -d production knative manifest --output service.yaml
gcloud run services replace service.yaml --region europe-west1
```

Differences with the Knative manifest, logged as warnings when a parameter is dropped:

- `namespace` is left out unless set: on Cloud Run it is the project id or number.
- The autoscaling annotations are `autoscaling.knative.dev/minScale` and `maxScale`; `target` is ignored,
  Cloud Run scales on `containerConcurrency`.
- `containerConcurrency` is capped to 1000, and `0` is left out (the Cloud Run default is 80);
  `timeoutSeconds` is capped to 3600.
- `envFrom` is not supported: use a `secretKeyRef` in `env` (the name of the secret in Secret Manager, its version as the
  `key`), or mount the secrets.
- `securityContext` and `automountServiceAccountToken` are left out: Cloud Run has its own sandbox and no Kubernetes token.
- Set `serviceAccountName`: without it Cloud Run uses the default service account of the project, which can have wide
  rights. A warning says so.
- With `visibility: "public"`, the Service accepts requests from the Internet, and IAM (`roles/run.invoker`) decides who
  can call it.
- The deployer emits a TCP `startupProbe` on `port`: a new instance starts, and the deployment succeeds, while a database is
  down. A probe on `healthPath` would restart it in a loop.
- `healthPath` is not probed by default, as the Cloud Run readiness probes are in Preview: until a store answers, the
  instance receives requests, that fail or that a protection such as `Fail2BanService` does not check yet. Set `cloudRunReadinessProbe: true` to emit a `readinessProbe` on `healthPath`,
  with the `run.googleapis.com/launch-stage: BETA` annotation on the Service. The project needs access to the Preview.
- `visibility: "cluster-local"` becomes the `run.googleapis.com/ingress: internal` annotation.

## Scaling and cold starts

A scale-from-zero request waits for the pod scheduling, the image pull (cached after the first one) and the
application startup. The startup of `sample-app` (every Webda module, packaged with `webda package`) was
measured at **2.6s** median (2.4s to 2.7s over 5 runs, one outlier at 4.9s), from the process spawn to the
HTTP port accepting connections, on Node v22.19 and an Apple M-series laptop; unpackaged (`webda serve` with
the module scan) it was 2.8s. Add the pod scheduling (1-3s on an idle node) for the cold start seen by the
first request.

- Keep `minScale: 0` for batch-like or internal services where a few seconds of latency do not matter.
- Set `minScale: 1` for latency-sensitive services: it keeps one replica warm at the cost of its resources.
- `maxScale` bounds the burst; `target` (default 100 concurrent requests per replica) decides when a replica
  is added, `containerConcurrency` is a hard limit the queue proxy enforces.

## Eventing

[Knative Eventing](https://knative.dev/docs/eventing/) delivers CloudEvents from a `Broker` to the services a
`Trigger` selects, over HTTP. `@webda/cloudevents` provides both ends:

- `Webda/CloudEventsReceiver` is the sink: a `POST` route (`url`, `/cloudevents`) accepting the binary
  (`ce-*` headers), structured (`application/cloudevents+json`) and batch (`application/cloudevents-batch+json`)
  content modes, dispatching every event to the handlers registered on its exact `type` or a predicate.
- `Webda/KnativeBrokerPubSub` is a `PubSubService`: `sendMessage` posts a CloudEvent to the Broker ingress,
  `consume` registers on the receiver (Knative pushes, nothing polls) and `size()` is unsupported (0).
- The deployer `triggers` parameter generates the `Trigger`s delivering the Broker events to the receiver.

```jsonc title="webda.config.jsonc"
{
  "services": {
    "CloudEventsReceiver": {
      "type": "Webda/CloudEventsReceiver",
      "url": "/cloudevents",
      "dedupe": true,
      // A Trigger cannot add a header: the route must be reachable by the Broker only
      "allowAnonymous": true
    },
    "Events": { "type": "Webda/KnativeBrokerPubSub", "namespace": "apps", "broker": "default" }
  }
}
```

```jsonc title="deployments/production.jsonc"
{
  "name": "knative",
  "type": "Webda/KnativeDeployer",
  "namespace": "apps",
  "triggers": [
    { "broker": "default", "filter": { "type": "com.acme.order.created" } },
    { "name": "returns", "broker": "default", "filters": [{ "cesql": "type LIKE 'com.acme.return.%'" }] }
  ]
}
```

The receiver refuses to start until it knows who may send events (`bearerToken`, `requireAuthentication`,
`allowedUsers`, or `allowAnonymous`). A Trigger delivers without a credential, so the receiver of a Trigger is
`allowAnonymous`: every event that reaches the route runs the handlers and the `consume` callbacks. Deploy it with
`visibility: "cluster-local"`, or in a Service of its own that is not on the external ingress, so that only the Broker
reaches it.

`knative manifest` prints the Triggers after the Service (one YAML document each), `deploy` applies them once
the Service is Ready (server-side apply, like the Service) and `knative delete --yes` removes them first. A
Trigger subscribes to `broker` (`default`) and delivers the events matching `filter` (exact attributes) or
`filters` (the `new-trigger-filters` feature: `exact`, `prefix`, `suffix`, `all`, `any`, `not`, `cesql`) to the
Service on `path` (`/cloudevents`), so the receiver `url` and the Trigger `path` must match. Cloud Run has no
Knative Eventing: `triggers` are dropped with a warning, use Eventarc.

```ts fragment
import { CloudEventHandler, CloudEventsReceiver, KnativeBrokerPubSub } from "@webda/cloudevents";
import { Service, useDynamicService } from "@webda/core";
import { CloudEvent } from "cloudevents";

class Orders extends Service {
  // Discovered by the receiver when it initializes, like @Route by the Router
  @CloudEventHandler("com.acme.order.created")
  async onCreated(event: CloudEvent<Order>) {
    await Order.ref(event.data.id).patch({ status: "received" });
    // Optional reply, sent back in the response (the Broker delivers it like any event)
    return new CloudEvent({ type: "com.acme.order.received", source: "/orders", data: { id: event.data.id } });
  }
}

// Or at runtime, by type or predicate; the returned function unsubscribes
const receiver = useDynamicService<CloudEventsReceiver>("CloudEventsReceiver");
receiver.subscribe(event => event.type.startsWith("com.acme."), async event => { /* ... */ });
await useDynamicService<KnativeBrokerPubSub>("Events").sendMessage(new CloudEvent({ type: "com.acme.order.created", source: "/orders", data: order }));
```

### Delivery contract

| Answer                  | When                                                                | Knative                       |
| ----------------------- | ------------------------------------------------------------------- | ----------------------------- |
| `202`                   | Every handler succeeded (also: no handler, filtered out, duplicate) | Acknowledged                  |
| `200` with a CloudEvent | A handler returned a reply (binary mode, a batch in batch mode)     | Acknowledged, reply delivered |
| `400`                   | Not a CloudEvent, or an invalid one (`strict` adds the SDK schema)  | Not retried                   |
| `500`                   | A handler threw (a `WebdaError.HttpError` keeps its own status)     | Retried, then dead-lettered   |

A batch is acknowledged as a whole: one failing handler refuses the batch and the sender redelivers it. Delivery
is **at-least-once**: a retry after a lost acknowledgement runs the handler again, so handlers must be idempotent.
`dedupe: true` acknowledges an event already handled with the same `source` and `id` without dispatching it
(`dedupeTtl` 1h, `dedupeSize` 10000 entries); the cache is in memory and per replica, it only catches the
retries reaching the same replica and a failed delivery is never remembered. `filters` (CloudEvents Subscriptions
dialects, CESQL included) acknowledges the events not matching without dispatching them: prefer a Trigger filter,
which keeps them off the network. Configure the Broker delivery (`spec.delivery` on the Broker or Trigger:
`retry`, `backoffPolicy`, `deadLetterSink`) for the retries, Webda does not retry itself.

A `consume` callback of `Webda/KnativeBrokerPubSub` runs in the request of the Trigger with the same contract:
its error answers `500` and the Broker retries. `sendMessage` fails (`KNATIVE_BROKER_REJECTED`) when the Broker
ingress does not answer 2xx, unlike the SDK `httpTransport` which ignores the status.

## Stateless rules

Knative starts and stops replicas at any time: every replica must be disposable.

- No in-memory sessions: use a cookie session or a store-backed `SessionManager`.
- No in-memory locks or caches holding state between requests: use a store, a queue or a shared cache.
- No local files beyond the request: use a `Binary` store.
- Long-running jobs do not belong in a request: a revision times out at `timeoutSeconds`.
- Pull-based queue consumers (a service consuming a queue, `webda async worker` with a queue) belong on a Deployment scaled with
  [KEDA](https://keda.sh/), not on a Knative Service: Knative scales on HTTP traffic and stops idle
  replicas, a consumer polling a queue is never idle from its point of view.

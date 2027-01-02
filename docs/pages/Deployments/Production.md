---
sidebar_label: Running in production
---

# Running in production

What to check before an application takes real traffic. Each point says what the framework does by default and names
the page that describes it.

The [Production Hardening Checklist](../Security/ProductionHardening.md) is the security side of this page: the
defaults to change once a migration is over, the permissions, the authentication and the models that several instances
share. Nothing of it is repeated here: go through both pages.

## Start it with `webda serve`

- [ ] The process runs `webda serve`, not `webda debug` and not `webda serve --devMode`. In debug mode the OpenAPI
      definition and GraphiQL are served, GraphQL introspection is on, the templates are read again at each use, and
      the health answer names the services that failed. See [CLI](../Modules/core/CLI.md#webda-debug).
- [ ] The application is [packaged](./Deployments.md#package-a-deployment) with its deployment
      (`webda -d production package`, or a container, Lambda or Azure deployer): the package holds the merged
      configuration and starts without the deployment files.
- [ ] `NODE_ENV=production` is set. The framework reads it in two places: the
      [debug server](../Debug/DebugDashboard.md) of `@webda/debug`, which serves the configuration, the requests and
      the logs, does not start with it unless `allowInProduction` is set, and `Webda/DebugMailer` and
      `Webda/DebugSmsSender` stop the application start with it unless `allowProduction` is set. Everything else in
      this page depends on the command and the configuration, not on `NODE_ENV`. The images of the
      [`ContainerDeployer`](./Docker.md) set it.

## Secrets and keys

- [ ] No secret of the configuration is in clear text: write `encrypt:<encrypter>:<value>` and run
      `webda config encrypt`. The parameters of a service are not interpolated, so `"${DB_PASSWORD}"` is the literal
      text. See [Configuration secrets](../Security/ConfigurationSecrets.md).
- [ ] CI runs `webda config encrypt --check` for the application and for each deployment: it fails on a secret
      field that is not encrypted, and needs no key. See
      [Checking for unencrypted secrets](../Security/ConfigurationSecrets.md#checking-for-unencrypted-secrets).
- [ ] The keys of the `CryptoService`, which sign the sessions and the tokens and encrypt the `EncryptedField`s, are
      not readable in the database: set `keysEncrypter`, or the `WEBDA_KEYS_SECRET` environment variable (32 characters
      at least) on every instance, or mount them with `keysFile`. Without one of them the service logs
      `The keys are stored in clear in the registry` at each start. See
      [Keys at rest](../Concepts/Services/CryptoService.md#keys-at-rest).
- [ ] A packaged application that keeps the default `Registry` (a `MemoryStore` saved in `.registry`) has
      `WEBDA_REGISTRY_KEY` in its environment: the `Registry` does not start without it. See
      [Registry key of a packaged application](./Deployments.md#registry-key-of-a-packaged-application).

## Origins and proxies

- [ ] `website` lists the origins of the pages that call the API. A request that can change something (any method but
      `GET`, `HEAD` and `OPTIONS`, and any WebSocket upgrade) is refused with a 403 when its `Origin` is not the API
      itself, an origin of `website` or an origin of `csrfOrigins`. See
      [the `website` parameter](../Security/CORS.md#the-website-parameter) and
      [requests sent by another site](../Security/CORS.md#requests-sent-by-another-site).
- [ ] `trustedProxies` of the `HttpServer` lists the load balancer or the ingress in front of the application
      (addresses or CIDR ranges). Without it, a request with `X-Forwarded-*` headers is answered 400, every client has
      the address of the proxy, and the session cookie is not `Secure` because the server sees `http`. See
      [HTTP server](../Security/HttpServer.md#malformed-requests) and [Cookies](../Security/CookieConfiguration.md).

## Limits

- [ ] The limits of the `HttpServer` fit the application: the ones of the connections and of a request body are in
      the [hardening checklist](../Security/ProductionHardening.md#3-http-transport). Set `keepAliveTimeout` (5 s,
      the default of Node.js) above the idle timeout of the load balancer. See
      [Limits and timeouts](../Security/HttpServer.md#limits-and-timeouts).
- [ ] The binary services have their upload limits: `maxFileSize` is 10 MB for an upload through the application, and
      `maxUploadSize`, the limit of an upload sent straight to the bucket, is 100 MB. See
      [Binary](../Concepts/Services/Binary.md#parameters).
- [ ] With `@webda/graphql`, the [limits of a request](../Modules/graphql/README.md#limits-of-a-request) fit the
      queries of your clients.

## Abuse protection

- [ ] `Webda/Fail2BanService` (`@webda/fail2ban`) is configured: without rules of your own it bans an address for 15
      minutes after 10 authentication failures in a minute, on every transport. It counts by client address, so it
      needs `trustedProxies`. See [fail2ban](../Modules/fail2ban/README.md).
- [ ] With more than one instance, `banStorage` is `"store"` and `Webda/Fail2BanEntry` and `Webda/Fail2BanCounter` have
      a store that every instance shares: in memory each instance counts alone, and a ban only holds on the instance
      that set it. See [Storage](../Modules/fail2ban/README.md#storage).

## Several instances

- [ ] What the instances must share is in a store they all reach, not in a `MemoryStore` or a `FileStore` of a local
      disk: the models are listed in
      [Shared state of several instances](../Security/ProductionHardening.md#5-shared-state-of-several-instances).
- [ ] A cluster service is configured (`Webda/StoreClusterService`, or `Webda/KubernetesClusterService`). Without one
      every instance believes it is the leader, and what must run once runs on each of them. See
      [Cluster and leader election](../Modules/core/Cluster.md#backends).
- [ ] Something schedules the `@Cron` operations: `webda serve` does not. Run `webda async scheduler` (an
      `AsyncJobService` with `includeCron`, its default, launches each tick as a job; several schedulers can run, with
      or without a cluster service, because each tick is taken by one of them with a conditional write in the store of
      the actions), or export them as Kubernetes CronJobs with `webda kubernetes cronExport`. See
      [the `@Cron` decorator](../Modules/core/Services.md#the-cron-decorator) and
      [Kubernetes](./Kubernetes/Kubernetes.md).
- [ ] The workers of the queues run as their own processes (`webda async worker`), and each runner lists the job
      types it takes in `actions`. See [`@webda/async`](../Modules/async/README.md#runners).

## Health and graceful stop

- [ ] `healthPath` of the `HttpServer` is set (or the `WEBDA_HEALTH_PATH` environment variable), and the readiness
      probe points at it. It answers 200 once the application is ready, and 503 while it starts, while a store or
      another critical service failed to start, and while it stops. Probe the port, not this path, for the liveness.
      See [Probes](../Modules/core/Lifecycle.md#probes).
- [ ] `healthDetails` stays `false` unless the path cannot be reached from outside: it adds the names of the failed
      services to an answer that needs no authentication.
- [ ] The orchestrator stops the process with `SIGTERM`, and gives it the time of the whole stop before it kills it.
      The stop is three waits in a row, each with its limit:

      1. The server refuses the new connections, answers 503 on `healthPath` and waits for the requests in progress
         for `shutdownGracePeriod` (10 s), then closes their connections (1 s more at most). At the same time the
         consumers of the queues stop their receives and wait for the messages being processed, for the
         `stopTimeout` application parameter at most (30 s). See
         [Stop of a consumer](../Modules/core/Queues.md#stop-of-a-consumer).
      2. The services stop, each within `stopTimeout`: the `CronService` waits that long for the cron runs in
         progress. A service that gives its own work a longer time has that time and 5 s more: a `WorkflowService`
         has its own `stopTimeout` (30 s) for its running attempts, 35 s in all, and a cluster service the time
         to release its leases (see [Cluster](../Modules/core/Cluster.md)).
      3. The stores stop, each within `stopTimeout`.

      A stop lasts the time of the work in progress, a few seconds most of the time. At worst, with the defaults, it
      lasts 71 s for a process that only serves HTTP (11 + 30 + 30), 90 s for one that consumes a queue
      (30 + 30 + 30), and 5 s more with a `WorkflowService`. On Kubernetes `terminationGracePeriodSeconds` is 30 s
      by default: set it above that worst case (`100` with the defaults), or lower `stopTimeout`, in `parameters`
      and on the `WorkflowService`, and `shutdownGracePeriod` until the three waits fit in the time the platform
      gives. A process killed before the end is cut in the middle of a wait: the requests or the messages in
      progress are lost (a message is delivered again after its visibility timeout), and the stores are not
      stopped. See [Knative](./Knative.md) for the same rule with a revision timeout.

## Logs and metrics

- [ ] A logger service writes where your platform collects the logs: `ConsoleLogger` for the standard output of a
      container, at the level of `logLevel` or of the `LOG_LEVEL` environment variable (`INFO` by default). See
      [Logger services](../Modules/core/Logging.md#logger-services).
- [ ] The secrets your application logs under names of its own are covered by the
      [redaction](../Modules/core/Logging.md#redaction) of the log records, which knows the usual ones (`password`,
      `token`, `authorization`, `cookie`, card numbers, JWTs).
- [ ] No `Webda/DebugMailer` or `Webda/DebugSmsSender` is left in the configuration: they send nothing and log the
      messages, with the addresses or phone numbers and the codes and links they carry. With `NODE_ENV=production`
      they stop the application start. See [Authentication](../Security/Authentication.md).
- [ ] The metrics of the `PrometheusService` are scraped from a network of `allowedSubnets` (loopback, private, shared
      and link-local networks by default), on the application port or on a `portNumber` of their own, with a `token`
      if you want one. See [Prometheus](../Monitoring/Prometheus.md#who-can-read-the-metrics).
- [ ] `onUnhandledRejection` of the `HttpServer` is the one you want: `log` (the default) keeps serving after a
      promise rejected without a handler, `exit` stops the process so that the orchestrator restarts it. See
      [Errors that nothing caught](../Security/HttpServer.md#errors-that-nothing-caught).
- [ ] If you must know who did what, the [audit log](../Modules/core/Audit.md) is configured with a store of its own.

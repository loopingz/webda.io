# Kubernetes

Webda runs cleanly on standard Kubernetes (`Deployment` + `Service` + `Ingress`), Knative / Cloud Run (see
[Knative](../Knative.md)), and exports `@Cron` jobs as native Kubernetes `CronJob` manifests.

## Standard Deployment

Build a reproducible OCI image with [`@webda/oci`](../../Modules/oci/README.md) (set its `user` to `"1000:1000"`: by
default the image runs as the user of its base image) or [Docker](../Docker.md), mount your secrets/config, and enable
`healthPath` for readiness probes:

```jsonc
// deployments/production.json
{
  "services": {
    "HttpServer": {
      "healthPath": "/healthz",
      "trustedProxies": ["10.0.0.0/8"]
    },
    "CryptoService": {
      "keysFile": "/var/run/secrets/webda/keys.json"
    }
  }
}
```

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-webda-app
spec:
  replicas: 2
  selector:
    matchLabels:
      app: my-webda-app
  template:
    metadata:
      labels:
        app: my-webda-app
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: ghcr.io/my-org/my-webda-app:1.0.0
          ports:
            - name: http
              containerPort: 18080
          env:
            - name: WEBDA_DEPLOYMENT
              value: production
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          readinessProbe:
            httpGet:
              path: /healthz
              port: http
            initialDelaySeconds: 2
            periodSeconds: 5
          livenessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: 5
            periodSeconds: 15
          volumeMounts:
            - name: webda-keys
              mountPath: /var/run/secrets/webda
              readOnly: true
      volumes:
        - name: webda-keys
          secret:
            secretName: webda-keys
---
apiVersion: v1
kind: Service
metadata:
  name: my-webda-app
spec:
  selector:
    app: my-webda-app
  ports:
    - name: http
      port: 80
      targetPort: http
```

:::tip Multi-replica deployments
When running `replicas > 1`, map `Registry`, `RevokedAccess`, `RefreshToken`, `LoginAttempts`, and (if enabled)
OAuth/Hawk/Fail2Ban models to a shared database. See the
[Production Hardening Checklist](../../Security/ProductionHardening.md#5-shared-state-of-several-instances).
:::

See also:
- [ConfigMap live configuration](./ConfigMap.md)
- [Traefik mTLS client certificates](./Traefik-mTLS.md)

## Crons

The `kubernetes cronExport` command (`Webda/KubernetesCronExporter`) exports every `@Cron` operation, and every cron
registered with `CronService.register`, as a Kubernetes `CronJob`. Each job runs `webda cron run --id <cronId>`,
which calls the cron operation as the system with its input: the input is validated and the operation authorizers
run.

```bash
webda kubernetes cronExport [--template file] [--target ./crons] [--filenameTemplate name] [--image image] \
  [--serviceAccount account] [--automountServiceAccountToken]
```

- The default template names the CronJob `<operation id, dots as dashes, lower case>-<cronId>`, and the default
  file name is `<operation id lower case>-<cronId>.yaml`.
- `cronId` is stable: it hashes the cron expression, the operation id, the input and the description. Renaming the
  method of an operation that keeps its id keeps it.
- A custom template can use the cron fields (`cron.cron`, `cron.operationId`, `cron.description`, `cron.input`,
  `cron.cronId`), `cron.operationName` (the operation id with dashes), `cron.inputJson` and `cron.inputb64` (the
  input as JSON, and base64 encoded), `resources.tag` (the image),
  `resources.serviceAccount`, `resources.automountServiceAccountToken` and `env`. Quote the schedule, `"${cron.cron}"`:
  `*/5 * * * *` is not valid YAML without quotes.
- The default template runs the job as the user 1000, not root, without privilege escalation nor capabilities, with the
  `RuntimeDefault` seccomp profile; volumes belong to the group 1000 (`fsGroup`). The token of the service account (`default` unless `--serviceAccount`) is only mounted
  when the application has a `KubernetesStore`, `KubernetesOperator`, `KubernetesClusterService` or `KubeRunner` service
  without a `config` of its own, or with `--automountServiceAccountToken`. For another user, a volume or a
  `readOnlyRootFilesystem`, use a template of your own: it is written as is, without these defaults.

:::note
The Webda 3 `cron.args`, `cron.argsLine`, `cron.argsLineSingleQuote` and `cron.argsArray` placeholders are gone with
the positional cron arguments: use `cron.inputJson` or `cron.inputb64`.
:::

A CronJob fires once per schedule, so the exported jobs do not need a cluster leader. Inside the application,
`CronService.run()` only runs the ticks on the replica holding the `cron` [lease of the cluster](../../Modules/core/Cluster.md#named-leases),
and the async scheduler takes each tick with a conditional write in its store.

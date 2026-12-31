# Kubernetes

You can deploy directly to Kubernetes.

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

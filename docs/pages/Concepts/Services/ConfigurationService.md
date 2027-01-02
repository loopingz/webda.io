# Configuration Service

ConfigurationService refreshes application parameters from files, configuration stores, or secret providers. It applies an update only when the configuration changes.

## When to use it

Use dynamic configuration for values that can change while the application runs, such as feature settings or integration parameters. Service types remain fixed. A warning names each changed parameter that its service read only at its start, see
[Configuration changes](../../Modules/core/Lifecycle.md#configuration-changes).

## Before you begin

Start with a [configured service](../../QuickStart/FirstService.md) and choose a configuration provider from the list below.

## Configuration values

```json title="local.config.json"
{
  "parameters": {
    "param2": "test"
  },
  "services": {
    "MyService": {
      "param1": "dynamic"
    }
  }
}
```

The `parameters` section supplies shared values; `services` supplies values for individual services.

:::warning Service types stay fixed
Configuration updates cannot change an existing service into another type. Treat route definitions as application code rather than dynamic configuration.
:::

## Dynamic updates

import ConfigurationFlow from "@site/src/components/ConfigurationFlow";

<ConfigurationFlow />

Sources are read and merged in their configured order, starting from the defaults. A provider notification or the polling interval triggers a refresh. If the merged configuration differs from the previous value, encrypted values are decrypted and passed to Core. Core updates changed service parameters while preserving service types.

Each entry of `sources` is `service:id`, or only the `id` when the configuration service reads it itself. The first `:`
ends the name of the service, the id can contain others. A Windows path such as `C:\app\config.json` is an id. The
application does not start when the service does not exist or provides no configuration.

### A configuration that a service refuses

A service can refuse its new parameters: a `parameters.with()` callback that throws, a connection that cannot be
opened, a value that contradicts another service. It keeps its former parameters, while the services that accepted
the configuration run with the new one. The configuration is then not the applied one:

- it is applied again after 1 second, then twice the former delay each time (the check interval at most), `retries`
  times: 5 by default. Each attempt logs an error that names the services:
  `The configuration is refused by Mailer: they keep their former parameters. It is applied again in 2000ms (attempt 2 of 5)`;
- after that it is applied again at each check, and when a source changes, with
  `The configuration is still refused by Mailer after 6 attempts`;
- `getRefusedServices()` of the configuration service returns the services that still run with their former
  parameters, and the `Webda.Configuration.Applied` event has them in `refused`: use one of them for an alert;
- `The configuration is now applied by every service` is logged once a later attempt succeeds;
- when the sources go back to the last configuration that every service accepted, that one is applied again: the
  services that had accepted the refused configuration leave it.

`Core.updateConfiguration()` resolves with `{ refused }`, the names of the services that refused the change, for the
code that applies a configuration itself.

The parameters of `Webda/ConfigurationService`:

<!-- webda-parameters: core Webda/ConfigurationService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `checkInterval` | number \| string | `"1h"` | Check configuration every \{checkInterval\} seconds |
| `default` | any | `{"parameters":{},"services":{}}` | Default configuration to use |
| `retries` | number | `5` | Number of times a configuration that a service refused is applied again before the next check: after 1 second, then twice the former delay each time, the check interval at most |
| `source` | string | — | Format sourceServiceName:sourceId or sourceId if source is this service |
| `sources` | string[] | — | List of sources to load and merge ( in order ) Format sourceServiceName:sourceId or sourceId if source is this service |

<!-- /webda-parameters -->

## Existing Configuration Provider

- `FileConfiguration` loads configuration from a file. The application does not start while the file is missing, since
  it can hold rules that protect it. With a `default` that has `services` or `parameters`, the file is created from it,
  with a warning.
- [KubernetesConfiguration](../../Modules/kubernetes/KubernetesConfiguration.md) loads Kubernetes Secrets or ConfigMaps.
- AWS Secrets Manager (`@webda/aws`) and Azure Key Vault (`@webda/azure`)

The parameters of `Webda/FileConfiguration`:

<!-- webda-parameters: core Webda/FileConfiguration -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `checkInterval` | number \| string | `"1h"` | Check configuration every \{checkInterval\} seconds |
| `default` | any | `{"parameters":{},"services":{}}` | Default configuration to use |
| `retries` | number | `5` | Number of times a configuration that a service refused is applied again before the next check: after 1 second, then twice the former delay each time, the check interval at most |
| `source` | string | — | Format sourceServiceName:sourceId or sourceId if source is this service |
| `sources` | string[] | — | List of sources to load and merge ( in order ) Format sourceServiceName:sourceId or sourceId if source is this service |

<!-- /webda-parameters -->

The parameters of `Webda/KubernetesConfigurationService`, which reads a ConfigMap or a Secret mounted in the pod
(see [KubernetesConfiguration](../../Modules/kubernetes/KubernetesConfiguration.md)):

<!-- webda-parameters: core Webda/KubernetesConfigurationService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `checkInterval` | number \| string | `"1h"` | Check configuration every \{checkInterval\} seconds |
| `default` | any | `{"parameters":{},"services":{}}` | Default configuration to use |
| `retries` | number | `5` | Number of times a configuration that a service refused is applied again before the next check: after 1 second, then twice the former delay each time, the check interval at most |
| `source` | string | — | Format sourceServiceName:sourceId or sourceId if source is this service |
| `sources` | string[] | — | List of sources to load and merge ( in order ) Format sourceServiceName:sourceId or sourceId if source is this service |

<!-- /webda-parameters -->

## Encrypted values

The configuration returned by the sources can contain encrypted values (`crypt:<encrypter>:<data>`): they are
decrypted before being applied, like in `webda.config.jsonc`. See [Configuration Secrets](../../Security/ConfigurationSecrets.md).

## Next steps

- [Protect configuration secrets](../../Security/ConfigurationSecrets.md).
- [Mount Kubernetes configuration](../../Modules/kubernetes/KubernetesConfiguration.md).
- [Understand service startup and shutdown](./Services.md#lifecycle).

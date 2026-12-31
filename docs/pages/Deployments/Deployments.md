---
sidebar_position: 3
---

# Deployments

Choose a deployment target, prepare the application configuration, and package the runtime files.

Deploy to [Azure Container Apps or Functions](./Azure.md), [AWS](./AWS.md), [Docker](./Docker.md),
[Kubernetes](./Kubernetes/Kubernetes.md), or [Knative and Cloud Run](./Knative.md).

Before the application takes real traffic, go through the [production checklist](./Production.md).

## Deployment files

A deployment is a `deployments/<name>.(json|jsonc|yaml|yml)` file. `webdac build` generates its JSON schema in
`.webda/deployment.schema.json` and references it from each deployment file, so editors complete and validate it:

```json title="deployments/production.json"
{
  "$schema": "../.webda/deployment.schema.json",
  "parameters": {},
  "units": []
}
```

A YAML deployment gets a `# yaml-language-server: $schema=../.webda/deployment.schema.json` first line instead.

Other files of the `deployments/` folder, Kubernetes manifests for example, are never modified: the reference is only
added to a file that sits directly in the folder, holds a single document whose root is an object without `apiVersion`
nor `kind`, and is either empty or defines at least one of `parameters`, `services`, `models`, `resources` or `units`.

## Package a deployment

A deployment is applied at runtime with `webda -d <deployment> serve`: the application reads
`webda.config.jsonc` and `deployments/<deployment>.json`, then scans its modules.

`webda -d <deployment> package` applies the deployment once, at build time, and writes a self-contained folder:

```bash
webda -d production package              # writes dist/webda
webda -d production package -o build/app # any empty folder
```

The command is the one of the `Webda/ApplicationPackager` service, which the command line adds to the application for
this run: it takes no parameter and is not to be declared in the configuration, where it is left out of the packaged
one.

The folder contains the application files, its production `node_modules`, the deployed `webda.config.json`
and the `.webda/packaged.json` marker. Run it with `webda serve`, without `-d`: no deployment files are
needed and the modules are not scanned at startup. The deployment units (deployers) are not part of the
package. The command never overwrites a non-empty folder.

To only get the deployed configuration, for example to review or diff it in CI:

```bash
webda -d production package --config-only                    # to read: the secrets are masked
webda -d production package --config-only -o production.json # to run: the secrets are kept
```

Without `-o`, a terminal shows `********` in place of the values of the fields typed `SecretString` or tagged `@secret`. When
the output is not a terminal (a pipe, a redirection, a CI job) and the configuration has such a value, the command writes
nothing and fails with `PACKAGE_MASKED_OUTPUT`: use `-o`. The file and the packages keep the values the application needs to
start. An application refuses to start when the value of a secret field is `********` (`MASKED_SECRET`).

Only the secrets that a schema declares are known: a service whose type has no schema is named in a warning, and a key of
`parameters` that no service declares is shown as it is.

The file is the deployed configuration with its modules cached and the `$packaged` marker, the content of
`.webda/packaged.json` (deployment, package name and version, git information):

```json title="production.json"
{
  "$packaged": {
    "deployment": "production",
    "package": { "name": "my-app", "version": "1.2.3" },
    "git": { "commit": "4f2a...", "version": "1.2.3" }
  },
  "version": 4,
  "parameters": { "apiUrl": "https://api.example.com" },
  "cachedModules": { "...": "..." }
}
```

Its imports stay relative to the application folder, pointing to the `node_modules` it was generated in. Written as
the `webda.config.json` of an application that keeps this layout, `webda serve` (without `-d`) runs it as packaged:
no deployment files, no modules scan, the git information baked at build time. This is how a
[Bazel](./Bazel.md) build runs a Webda application. The startup logs show it:

```
INFO Loading the packaged configuration /app/webda.config.json ($packaged)
```

The configuration file is chosen like any `webda.config` file, the first of `.yaml`, `.yml`, `.jsonc` and `.json`:
a `webda.config.jsonc` next to it takes precedence and the application loads unpacked, with a warning. Without the
marker, the file would be loaded as a source configuration: the defaults and the `$import` would be applied again,
and the git information would be empty.

`--config-only -o` refuses to overwrite the configuration file of the application (a source `webda.config.json`),
which would also switch it to packaged mode: write it to another file, or add `--force`.

### Files left out of a package

The container, Lambda and Azure packages follow the same rules as `webda package`:

- **The usual key files are not packaged**, in any folder of the application and of its workspace packages, whatever the case
  of their name:
  - `keys.json`, `.env*`, `*.env`, `.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, `kubeconfig`;
  - `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `id_rsa` and the other SSH keys, not their `.pub`;
  - `*.pem`, `*.crt` and `*.cer` that hold more than public keys and certificates;
  - any `.json` file with the key of a Google service account (`"type": "service_account"` and a `private_key`);
  - the `.bak`, `.old`, `.orig`, `.save` and `~` copies of these names.

  A warning names each of them. This list is not complete: a password in a file with another name is packaged. The files
  of the published dependencies are not checked.

- **A link that leaves the application is refused** (`PACKAGE_OUTSIDE_PROJECT`), as is an entry of `files` out of it: copy
  the files in the application as a step of the build. In a workspace package, a link must stay in that package.
- **A mode is never widened**: a file that only its owner can read stays so. The packaged configuration is as private as the
  configuration and deployment files. In a container that runs with another `user`, make the files it reads readable by
  everybody (`chmod go+r`) before the build. A machine with a `umask` of `077` creates only private files.

Give the keys to the application at runtime, as a [secret of the platform](../Concepts/Services/CryptoService.md). To package
a key file anyway, name the file itself, not its folder, in the `files` of the `package.json`, or in the `package.keyFiles` of
the deployment unit. Packaging stops when an entry of `keyFiles` is not a file (`PACKAGE_KEY_FILE_NOT_FOUND`):

```json
{
  "units": [{ "name": "image", "type": "Webda/ContainerDeployer", "package": { "keyFiles": ["certs/client.pem"] } }]
}
```

Everything else in the folder of the application is packaged when its `package.json` has no `files`, a `data/` folder with
local stores for example: declare `files`, or `package.ignores` in the unit.

### Registry key of a packaged application

Unpacked, the default `Registry` (a `MemoryStore` persisted in `.registry`, holding the users, refresh tokens and
crypto keys) is encrypted with the id of the machine it runs on. `webda package`, with or without `--config-only`,
never writes that key: the packaged `Registry` gets `persistence.keyEnv: "WEBDA_REGISTRY_KEY"` instead, and reads
its key from that environment variable when it starts. Provide it as a secret of the deployment; the `Registry`
refuses to start without it (`PERSISTENCE_KEY_MISSING`).

A `persistence.key` set explicitly in the configuration or the deployment is packaged as is. A package made before
this change shipped the id of the packaging machine as its key: to keep reading an existing `.registry`, set
`WEBDA_REGISTRY_KEY` to the `key` of the previous packaged configuration.

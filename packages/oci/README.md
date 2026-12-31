# @webda/oci module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/oci)](https://www.npmjs.com/package/@webda/oci)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-oci -->

[![Webda OCI](https://i.ytimg.com/vi/s33Zm-EqgkY/hqdefault.jpg)](https://www.youtube.com/watch?v=s33Zm-EqgkY)
<!-- /webda-video -->

Build and push OCI container images of a Webda application without Docker.

The `Webda/ContainerDeployer` adds one layer to a base image: the packaged application (the package files, its
production dependencies and the deployed configuration). The layer is reproducible, so the same sources give the same
image digest on any machine.

## Installation

```bash
pnpm add -D @webda/oci
```

## Usage

Declare the deployer as a unit of a deployment:

```json title="deployments/production.json"
{
  "units": [
    {
      "name": "Image",
      "type": "Webda/ContainerDeployer",
      "baseImage": "node:26-slim@sha256:<digest>",
      "image": "ghcr.io/my-org/my-app"
    }
  ]
}
```

Then run:

```bash
webda -d production container build   # build into an OCI layout (or a .tar archive)
webda -d production container push    # build and push to the registry
webda -d production deploy            # same as container push, as part of the deployment
```

## Parameters

Every string accepts the deployment templates: `${package.version}`, `${git.commit}`, `${deployment}`,
`${deployer.name}`, `${env.MY_VAR}`, ...

| Parameter                 | Default                                                         | Description                                                                               |
| ------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `baseImage`               | `node:26-slim`                                                  | Base image, `scratch` for none                                                            |
| `image`                   |                                                                 | Repository to push to, without tag; required to push                                      |
| `tags`                    | `["${git.version}"]`                                            | Tags of the image, invalid characters are replaced by `-`                                 |
| `workdir`                 | `/app`                                                          | Folder of the application in the image                                                    |
| `entrypoint`              | `["node", "<workdir>/node_modules/@webda/core/lib/bin/cli.js"]` | Entrypoint of the image                                                                   |
| `cmd`                     | `["serve", "--bind", "0.0.0.0"]`                                | Arguments of the entrypoint                                                               |
| `env`                     | `{ "NODE_ENV": "production" }`                                  | Environment variables                                                                     |
| `labels`                  |                                                                 | Labels added to the default OCI ones                                                      |
| `user`                    | the base image one                                              | User the container runs as                                                                |
| `exposedPorts`            | `["18080/tcp"]`                                                 | Exposed ports                                                                             |
| `platforms`               | `["linux/amd64"]`                                               | Platforms to build, several produce a multi-platform index                                |
| `output`                  | `.webda/oci/${deployer.name}`                                   | OCI layout folder, or a tar archive when ending with `.tar`                               |
| `mtime`                   | `SOURCE_DATE_EPOCH`, or `0`                                     | Modification time of the files and creation time of the image                             |
| `credentials`             |                                                                 | Credentials per registry host, override `~/.docker/config.json`                           |
| `insecureRegistries`      |                                                                 | Registries reached over plain http (`localhost` always is)                                |
| `allowedRegistryHosts`    |                                                                 | Hosts a registry may redirect to or name as its token service, any public host when unset |
| `allowedRegistryNetworks` |                                                                 | Networks those hosts may be in on top of the public addresses (`10.0.0.0/8`)              |

### Addresses named by a registry

A registry is contacted where the configuration says, private network included. The addresses it names in its answers are
not trusted the same way: the target of a redirection (a blob served by a CDN), the token service of its authentication
challenge and an upload location on another host must use https (http when the registry itself is reached over http),
and resolve only to public addresses. A registry that hands its blobs to a storage service of a private network needs
`allowedRegistryNetworks`; `allowedRegistryHosts` narrows the accepted hosts to a list. At most 5 redirections are
followed, only for `GET` and `HEAD`, and the credentials of the registry are never sent to another origin.

The connection is made to the addresses that were checked. When Node uses the proxy of the environment
(`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`, with `HTTPS_PROXY` and `NO_PROXY`), a host named by a registry is reached
through it, like the registry. The proxy resolves the name, so only the scheme, `allowedRegistryHosts` and a host written
as an address are checked here: refusing the names that resolve to a private address is left to the proxy. Set
`allowedRegistryHosts` if it does not. `localhost` and the hosts of `NO_PROXY` are never sent to the proxy, their
addresses are checked. Case, a trailing dot and the Unicode form of a name do not matter in these lists. An entry of `allowedRegistryNetworks` that is not an address or a CIDR network stops the
command before anything is built.

## Registry credentials

Credentials come from `~/.docker/config.json` (including credential helpers), unless the `credentials` parameter sets
them for a host. Read them from the environment with templates, or commit them encrypted with `webda config encrypt`:

```json
{
  "credentials": {
    "ghcr.io": { "username": "${env.GHCR_USER}", "password": "${env.GHCR_TOKEN}" }
  }
}
```

## Reproducible images

- every file of the layer has the same owner, permissions (only the executable bit is kept) and modification time, and
  the files are sorted;
- the creation date and modification time are `SOURCE_DATE_EPOCH` (in seconds), `0` by default;
- the base image must be pinned by digest for the image to stay the same over time: the build warns when it is not;
- `node_modules` comes from your lockfile: install with `--frozen-lockfile`.

## Library

The building blocks are exported for custom tooling: `buildImage`, `pushImage`, `writeLayoutArchive`, `ImageLayout`,
`RegistryClient`, `parseImageReference`, `generateTar`, ...

## See also

- [Docker deployment](https://webda.io/docs/Deployments/Docker)
- [Deployments](https://webda.io/docs/Deployments)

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

# Node.js support

Webda 4 requires the **latest security release of a supported Node.js LTS line**: Node.js 24 or 26 today. Webda 3
accepted any Node.js 22 or later.

The exact range is the `engines.node` field of every `@webda/*` package, for example:

```json
{
  "engines": {
    "node": "^24.24.0 || >=26.15.0"
  }
}
```

The first number of each line is not a feature requirement. It is the most recent release of that line that fixes a
security issue, at the time the Webda version was published.

## What changed

|                                              | Webda 3                       | Webda 4                                              |
| -------------------------------------------- | ----------------------------- | ---------------------------------------------------- |
| Oldest line                                  | Node.js 22                    | Node.js 24                                           |
| Floor inside a line                          | The first release (`22.0.0`)  | The latest security release                          |
| When the floor moves                         | With a major version of Webda | With any release of Webda                            |
| Lines without long-term support (odd majors) | Accepted                      | Refused once they are older than the newest LTS line |

## Why the floor follows security releases

A fixed floor like `>=22.0.0` says that running on Node.js 22.0.0 is supported. That release has known
vulnerabilities, fixed in later releases of the same line. A framework that serves HTTP is directly exposed to them:
Node.js security releases regularly fix the HTTP parser, TLS, the permission model and the bundled dependencies.
Nothing Webda does in its own code protects an application from a flaw in the runtime below it.

The old floor was also a promise nobody verified:

- **It was not tested.** The continuous integration runs the latest release of each supported line. No job ever ran
  on `22.0.0`, or on any other outdated release.
- **Dependencies had already moved.** The MongoDB driver 8 needs Node.js 22.24, `@inquirer/prompts` 10 needs 22.22.
  With a `>=22.0.0` range, the package manager installed Webda without complaint, then skipped or broke those
  dependencies.

Declaring the latest security release keeps the range equal to what is tested and to what is safe to run.

## Why Webda moves to new Node.js lines early

Webda 4 starts at Node.js 24 instead of carrying Node.js 22 until its end of life in April 2027.

- **Less code to work around the runtime.** `@webda/sqlite` relies on the built-in `node:sqlite`. On Node.js 22 it
  prints an `ExperimentalWarning`, binds numbered parameters differently and only exists from 22.13. The compile
  cache of the `webda` CLI only exists from 22.1. Each of these is a version probe or a fallback to maintain.
- **The same line from development to production.** A runtime that Webda picks is a supported line, see
  [Runtimes picked by Webda](#runtimes-picked-by-webda).
- **A major version is the cheap moment.** Moving the oldest line is a breaking change. Doing it with Webda 4 avoids
  a second breaking release a few months later, when Node.js 22 stops receiving fixes.

The range stays open above the newest LTS line, so a Node.js version released after a Webda release is accepted
without waiting for the next one.

## What it means for your application

Moving to the latest release of the line you already use is a patch or minor update of Node.js. Those do not break
applications by design.

```bash
node -v             # compare with the engines range of @webda/core
nvm install 24      # or the installer of your choice: latest release of the line
```

- **The package manager warns, it does not block.** npm and pnpm print an `Unsupported engine` warning when Node.js
  is outside the range. Set `engine-strict=true` in your `.npmrc` (npm) or `engineStrict: true` in `pnpm-workspace.yaml`
  (pnpm) to turn the warning into an error, which is recommended in continuous integration.
- **Upgrading Webda can ask for a newer Node.js.** The floor moves with every Webda release, including patch
  releases. The update is always inside a line you already run.
- **Managed runtimes are patched for you.** AWS Lambda and Azure Functions apply the security releases of a line
  without a deployment.
- **Container images are not.** Rebuild them to pick up the current `node:26-slim`. If the base image is pinned by
  digest, as the [container deployer](../Modules/oci/README.md) expects, refresh the digest when you upgrade.
- **Applications created with `@webda/create`** declare the same `engines.node` range as the Webda version that
  generated them. Update it when you upgrade Webda.

## Runtimes picked by Webda

`engines.node` is the oldest Node.js an application may run on. When Webda itself has to choose a runtime, it takes
the **newest LTS line** instead: Node.js 26 today, Node.js 28 when it becomes LTS. A deployment created today then
stays on a maintained line for as long as possible.

| Where                                                                                               | Default        |
| --------------------------------------------------------------------------------------------------- | -------------- |
| Container base image ([`@webda/oci`](../Modules/oci/README.md), [Docker](../Deployments/Docker.md)) | `node:26-slim` |
| AWS Lambda runtime (CloudFormation deployer)                                                        | `nodejs26.x`   |
| Azure Functions runtime                                                                             | Node.js 24     |

Azure Functions stays on Node.js 24 because Node.js 26 is only available there as a preview. A managed platform
gets the newest line once the provider makes it generally available.

These are defaults: `baseImage` and the Lambda `Runtime` of your deployment keep the value you configured. Upgrading
Webda changes the runtime of a deployment that relies on the default, so set it explicitly to stay on a line.

## For contributors

`scripts/update-node-engines.mjs` reads the Node.js release index and writes the range to every `package.json` of
the repository. The release branches run it with `--check` and fail when the range is behind, so a release is never
published with an outdated floor.

```bash
node scripts/update-node-engines.mjs           # write the current range
node scripts/update-node-engines.mjs --check   # fail if a package.json is behind
```

The runtime defaults are not computed: cloud providers add a Node.js line weeks or months after it becomes LTS.
Update them by hand in `packages/oci/src/container.service.ts`, `packages/aws/src/deployers/cloudformation.service.ts`
and `packages/azure/src/deployers/functions.service.ts`.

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
- **One runtime everywhere.** The default Lambda runtime (`nodejs24.x`), the default Azure Functions runtime and
  the default container base image (`node:24-slim`) follow the same line as the framework. What you run locally is
  what is deployed.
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
  is outside the range. Set `engine-strict=true` in your `.npmrc` to turn the warning into an error, which is
  recommended in continuous integration.
- **Upgrading Webda can ask for a newer Node.js.** The floor moves with every Webda release, including patch
  releases. The update is always inside a line you already run.
- **Managed runtimes are patched for you.** AWS Lambda and Azure Functions apply the security releases of a line
  without a deployment.
- **Container images are not.** Rebuild them to pick up the current `node:24-slim`. If the base image is pinned by
  digest, as the [container deployer](../Modules/oci/README.md) expects, refresh the digest when you upgrade.
- **Applications created with `@webda/create`** declare the same `engines.node` range as the Webda version that
  generated them. Update it when you upgrade Webda.

## For contributors

`scripts/update-node-engines.mjs` reads the Node.js release index and writes the range to every `package.json` of
the repository. The release branches run it with `--check` and fail when the range is behind, so a release is never
published with an outdated floor.

```bash
node scripts/update-node-engines.mjs           # write the current range
node scripts/update-node-engines.mjs --check   # fail if a package.json is behind
```

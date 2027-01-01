---
sidebar_position: 1
---

# Application

An `Application` holds the known model and service types and loads the Webda configuration.
A packaged application reads cached module metadata instead of scanning installed packages.
The core runtime uses this configuration and type registry to create and start services.

Configuration templates allow values to be resolved dynamically.

## UnpackedApplication

The UnpackedApplication has all the module resolution enabled: it reads the `webda.module.json` of the application and of the packages it declares, and loads the package descriptions, instead of reading them from the cachedModule.

Compiling your application and generating the `webda.module.json` is done by `webdac build` (`@webda/compiler`).

## Modules loaded

**A module is loaded when its package is a dependency that the `package.json` of the application declares, or a
dependency declared by a module already loaded.** For the application, `dependencies`, `optionalDependencies`,
`peerDependencies` and `devDependencies` count. For a module, its `devDependencies` do not: they are not installed with
it. Each dependency is resolved like Node.js does from the folder of the package declaring it, so npm, pnpm, workspaces
and linked packages give the same result. A package that is not a Webda module is not followed: to use a module that
only such a package depends on, declare the module in the `package.json` of the application. A package that nobody
declares is never read nor imported, wherever it is installed.

One version of a package installed several times is loaded once. Two versions of a module conflict: align the versions
that the application and its modules depend on.

An application folder without `package.json` (a test fixture) uses the closest one of its parent folders.

The modules of the `devDependencies` are loaded when the application runs from its sources. They are left out of a
packaged application (`webda package`), like the packages themselves. Packaging is refused (`MODULE_NOT_PACKAGED`) when a
service of the packaged configuration comes from one of them: move the package to `dependencies`, or configure the
service only in a deployment that is not packaged.

An optional peer dependency of a module (`peerDependenciesMeta`) counts as well: its module is loaded as soon as the
package is installed, whatever installed it.

`webdac build` and `webdac lint` read the same modules, so a type known when building is known when running.

### One package per type

A modda, model, deployer, bean, behavior or flow belongs to the package declaring it. The name has one owner across all
these sections, with what is under it (`Webda/User.login`). When another package declares it, the application does not start (`MODULE_CONFLICT`) and `webdac build` fails, with a message naming both packages.

Only the application can replace a type of one of its modules, and has to say so in its `package.json`:

```json title="package.json"
{
  "webda": {
    "overrides": ["Webda/User"]
  }
}
```

The definition of the application `webda.module.json` is then used, with its schemas for what is under the type
(`Webda/User.login.input`), and the start logs the replacement. In a test,
`addModda()` and `addModel()` of the application still register a class under any name.

Two sections are shared between packages:

- `schemas`: the schema of a type counts only when the package owning the type writes it, and the schema of an operation
  (`Users.login.input`) when the package declares a type of this short name (`Webda/Users`). The others are ignored, with
  a warning naming the package, or a `DEBUG` line when they are identical. The schema of a type that no package declares
  is the one of the application, or of the package the others depend on, or of the first package by name: it never stops
  the start. Copies that only differ in their annotations (`description`, `title`, `examples`, `$comment`) are identical.
  The schemas that `@webda/core` writes in the `Webda` namespace belong to it.
- `capabilities`: the application decides over its modules (`webda.capabilities` of its `package.json`), and a module
  over the modules it depends on. Two modules that do not depend on each other must agree, or the application chooses.

### What a module can name

The `webda.module.json` of a package is refused (`INVALID_MODULE`), at the build too, when a file it asks to import is not inside the
package: an absolute path, a path with `..`, or a file of another package. The exception is how the compiler writes a
class taken from a dependency, `node_modules/<package>/<path>`, accepted when the package declares `<package>` as a
dependency. A file whose `$schema` is not `https://webda.io/schemas/webda.module.v4.json` is skipped with a warning.
The beans of a module are ignored: only the application has beans.

This check catches mistakes, it does not isolate a module: symbolic links are not followed, and the code of a declared
module can import what it wants.

### Which modules are loaded

`webda config modules` lists them with the dependencies that lead to each one:

```
$ webda config modules
3 module(s) loaded:
  @webda/core@4.0.0: my-app > @webda/core
  @webda/aws@4.0.0: my-app > @webda/aws
  @webda/debug@4.0.0: my-app > @webda/debug (development dependency, not packaged)
```

The same lines are logged at the `DEBUG` level when the application starts (`LOG_LEVEL=DEBUG`), and `webda package`
logs the modules it writes in the package. On a packaged application the command lists the modules it was built with.

## BootCache (Cold-Boot Precomputation)

At cold boot, an `UnpackedApplication` discovers every `webda.module.json`, validates and merges module manifests,
verifies relation symmetry, and eagerly imports every modda declared by installed packages.

`BootCache` precomputes this work ahead of deploy:

- **Packaged deployments (`webda package`, OCI, Lambda, CloudFormation)**: `getDeployedConfiguration()` automatically
  embeds `cachedModules.bootCache` with the minimal `activeModdas` set (only the services configured for that
  deployment plus core framework defaults) and pre-validation flags. Unused moddas from installed packages are skipped
  at boot.
- **Unpacked / CLI deployments**: Run `webda [-d <deployment>] config boot-cache` to write `.webda/boot-cache.json`.
  On startup, `UnpackedApplication` verifies a SHA-256 fingerprint over `webda.config.*`, `$import`s, the active
  deployment file, `package.json`, and every watched `webda.module.json`. When unchanged, it boots directly from the
  snapshot; any edit to a watched file invalidates the cache automatically.
- **What is always loaded**: the types of the services the configuration names when the application loads (even
  when one was added after the list was computed), and `Webda/RelationIntegrity` and `Webda/Mapper`, which `Core`
  runs without configuration. Nothing else is imported on demand: `application.getModda(type)` throws
  `Undefined modda` for a skipped type. The command line calls `app.ensureModda(type)` for the type that declares the
  command it runs; code that adds a service to the configuration once the application is loaded calls
  `await app.ensureConfiguredModdas()` before it creates the `Core`.
- **The deployment is kept**: a cache built with `-d <deployment>` holds the configuration with the deployment
  applied, and is only used with the same `-d`. The deployment file is still read at each start for its `units` and
  `resources`, so the commands of a unit (a deployer, `webda package`) run from the cache as they do without it.
  Running `config boot-cache` or `webda package` from a cached application gives the same result as from a fresh one:
  the cache records the `webda.module.json` files it was built from.
- **The default Registry key is not written**: without a configured `Registry`, its persistence key is the id of
  the machine. The cache does not store it: a cache built in an image is loaded by each container with its own
  machine id. A key you configure is part of your configuration and is written with it, like in `webda.config.json`.
- **Bypass or clear**: Set `WEBDA_NO_BOOT_CACHE=1` to bypass `.webda/boot-cache.json` for a run, or run
  `webda config boot-cache --clear` to remove it.

## TestApplication

Similar to UnpackedApplication with additional test services prebuilt

## See also

- [Core Architecture](../Modules/core/Architecture.md)
- [Core CLI](../Modules/core/CLI.md)
- [Core Service Lifecycle](../Modules/core/Lifecycle.md)

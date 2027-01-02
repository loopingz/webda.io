# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-rc.2...cloudevents-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **cloudevents:** set `bearerToken`, `requireAuthentication`, `allowedUsers` or `allowAnonymous: true` on the receiver, and override `getSinkPolicy()` for an `http` or an internal sink.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **cloudevents:** authenticate senders, isolate subscriptions and bound their filters ([#1321](https://github.com/loopingz/webda.io/issues/1321)) ([a6ee1e8](https://github.com/loopingz/webda.io/commit/a6ee1e855d644e8bf8e311564d289d42aff5d4d2))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **models,core:** let correct application code compile without a cast ([#1419](https://github.com/loopingz/webda.io/issues/1419)) ([d51cda5](https://github.com/loopingz/webda.io/commit/d51cda5f21c217bb5afae2ef3e9146e8e8830f99))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-rc.1...cloudevents-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.14...cloudevents-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/decorators bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.13...cloudevents-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.12...cloudevents-v4.0.0-beta.13) (2026-11-04)


### Features

* **cloudevents:** CloudEventsReceiver, KnativeBrokerPubSub and Knative Trigger manifests ([#1025](https://github.com/loopingz/webda.io/issues/1025)) ([2f82dde](https://github.com/loopingz/webda.io/commit/2f82ddeec99c9d8247f9e5fe2fa911dc6050641a))


### Bug Fixes

* **cloudevents,graphql:** add CloudEvents receiver authentication and authorize GraphQL service events ([#1045](https://github.com/loopingz/webda.io/issues/1045)) ([0e14475](https://github.com/loopingz/webda.io/commit/0e144758240b012e49cd26512083bbca39bd893e))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/decorators bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.11...cloudevents-v4.0.0-beta.12) (2026-10-22)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.10...cloudevents-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.9...cloudevents-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.8...cloudevents-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.7...cloudevents-v4.0.0-beta.8) (2026-10-12)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.6...cloudevents-v4.0.0-beta.7) (2026-10-11)


### Bug Fixes

* publish webda.module.json with debug, models, cloudevents and compiler ([#849](https://github.com/loopingz/webda.io/issues/849)) ([db9e967](https://github.com/loopingz/webda.io/commit/db9e967c2da4dc5d2e116a2a6d62c9cb46853fac))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.5...cloudevents-v4.0.0-beta.6) (2026-10-09)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.4...cloudevents-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.3...cloudevents-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* @webda/ts-plugin and the `tsc-esm` binary are removed, and applications now build with TypeScript 7.1. Generated code changes where TypeScript 6 was wrong, each verified against the shipped output:
    - AuditEntry.timestamp, declared `number`, is no longer coerced to Date;
    - AbstractOwnerModel no longer emits `new ModelLink(T)`, a ReferenceError
      on first raw-uuid assignment;
    - sample-app's `User extends WebdaUser` is now treated as a model (TS6's
      base-chain guard was keyed on class name), so its relations are
      initialised and coerced;
    - imports use the specifier the author wrote, not monorepo-relative paths
      that only resolve inside this repository;
    - the emitted .d.ts is valid (TS6 referenced PrimaryKeyType unimported and
      wrote BelongTo without its type argument).
    A build that cannot write its module now fails; under TS6 a strict
    file-naming violation was logged and the build still reported success.
* remove node 18 support

### Features

* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add option to register filter type ([8fb4670](https://github.com/loopingz/webda.io/commit/8fb46708b0f3b3c74c28f87a30f24f6949419eaf))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **cloudevents:** add index exporter ([2794fb1](https://github.com/loopingz/webda.io/commit/2794fb10a86bd911a8db532a596c1d0394c68202))
* **cloudevents:** add isCloudEvent() duck-typing validation ([#746](https://github.com/loopingz/webda.io/issues/746)) ([afcdf66](https://github.com/loopingz/webda.io/commit/afcdf668f50f6ea85e331453bea966d81912badb))
* **cloudevents:** add module ([562f4a9](https://github.com/loopingz/webda.io/commit/562f4a929e6cb3931a07d9db23d3e1b596272d16))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))


### Bug Fixes

* codeql warn ([9aa445f](https://github.com/loopingz/webda.io/commit/9aa445fa052dc434df6d8eb04bc1bb2d484f1f2d))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Continuous Integration

* update additional modules ([77b32e9](https://github.com/loopingz/webda.io/commit/77b32e9dbd950ddaebe11cda22c20d71ab7f309a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.2...cloudevents-v4.0.0-beta.3) (2026-10-05)


### ⚠ BREAKING CHANGES

* @webda/ts-plugin and the `tsc-esm` binary are removed, and applications now build with TypeScript 7.1. Generated code changes where TypeScript 6 was wrong, each verified against the shipped output:
    - AuditEntry.timestamp, declared `number`, is no longer coerced to Date;
    - AbstractOwnerModel no longer emits `new ModelLink(T)`, a ReferenceError
      on first raw-uuid assignment;
    - sample-app's `User extends WebdaUser` is now treated as a model (TS6's
      base-chain guard was keyed on class name), so its relations are
      initialised and coerced;
    - imports use the specifier the author wrote, not monorepo-relative paths
      that only resolve inside this repository;
    - the emitted .d.ts is valid (TS6 referenced PrimaryKeyType unimported and
      wrote BelongTo without its type argument).
    A build that cannot write its module now fails; under TS6 a strict
    file-naming violation was logged and the build still reported success.
* remove node 18 support

### Features

* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add option to register filter type ([8fb4670](https://github.com/loopingz/webda.io/commit/8fb46708b0f3b3c74c28f87a30f24f6949419eaf))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **cloudevents:** add isCloudEvent() duck-typing validation ([#746](https://github.com/loopingz/webda.io/issues/746)) ([afcdf66](https://github.com/loopingz/webda.io/commit/afcdf668f50f6ea85e331453bea966d81912badb))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3

## [4.0.0-beta.2](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-beta.1...cloudevents-v4.0.0-beta.2) (2024-08-14)


### Features

* **cloudevents:** add index exporter ([2794fb1](https://github.com/loopingz/webda.io/commit/2794fb10a86bd911a8db532a596c1d0394c68202))

## 4.0.0-beta.1 (2024-08-14)


### Features

* **cloudevents:** add module ([562f4a9](https://github.com/loopingz/webda.io/commit/562f4a929e6cb3931a07d9db23d3e1b596272d16))


### Bug Fixes

* codeql warn ([9aa445f](https://github.com/loopingz/webda.io/commit/9aa445fa052dc434df6d8eb04bc1bb2d484f1f2d))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Continuous Integration

* update additional modules ([77b32e9](https://github.com/loopingz/webda.io/commit/77b32e9dbd950ddaebe11cda22c20d71ab7f309a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/tsc-esm bumped from 1.3.0 to 4.0.0-beta.1

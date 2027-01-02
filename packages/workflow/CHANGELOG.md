# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-rc.2...workflow-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** keys set to undefined were ignored, they have to be left out.
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **workflow:** the code that sends a signal by its key alone must name its target: update the senders first. Launching a flow asks for a signed-in user or application, unless the flow is `public`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core,workflow,graphql:** apply a rolled-back configuration, wait for the stop time a service declares, refuse actions without input schema ([#1440](https://github.com/loopingz/webda.io/issues/1440)) ([5819cc7](https://github.com/loopingz/webda.io/commit/5819cc7df53835985fd0afc353c96008e75d73ec))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** dry run, parameters, configuration, mapper and operations behave the same in every path ([#1417](https://github.com/loopingz/webda.io/issues/1417)) ([570e567](https://github.com/loopingz/webda.io/commit/570e567b675a2aed2536b48ff0a7fce9330bd985))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse to register an operation with a permissionQuery ([0654b0c](https://github.com/loopingz/webda.io/commit/0654b0c26dd7be1b6be4c88723a3138f1b1b53fb))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **workflow:** keep the rights of the launcher and name the target of a signal ([#1372](https://github.com/loopingz/webda.io/issues/1372)) ([64b1dca](https://github.com/loopingz/webda.io/commit/64b1dcad0e7181ad4e5586b1e3668118e2a49927))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-rc.1...workflow-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/content-mapper bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-beta.14...workflow-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/content-mapper bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-beta.13...workflow-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-beta.12...workflow-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))
* **workflow:** preserve caller scopes/clientId across workflow steps and bound expressions ([#1035](https://github.com/loopingz/webda.io/issues/1035)) ([0eed388](https://github.com/loopingz/webda.io/commit/0eed388f8c274c2c873fb934d17dfe06a77a6c2d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/content-mapper bumped to 4.0.0-beta.11
    * @webda/test bumped to 4.0.0-beta.9

## Changelog

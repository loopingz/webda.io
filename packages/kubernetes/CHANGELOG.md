# Changelog

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.4 to ^3.0.5
    * @webda/core bumped from ^3.1.1 to ^3.1.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.5 to ^3.0.6
    * @webda/core bumped from ^3.1.2 to ^3.2.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.6 to ^3.0.7
    * @webda/core bumped from ^3.2.0 to ^3.2.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.7 to ^3.0.8
    * @webda/core bumped from ^3.2.1 to ^3.2.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.9 to ^3.0.10
    * @webda/core bumped from ^3.3.0 to ^3.4.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.2.0 to ^3.2.1
    * @webda/core bumped from ^3.7.0 to ^3.8.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.2.1 to ^3.2.2
    * @webda/core bumped from ^3.8.0 to ^3.8.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.2.2 to ^3.2.3
    * @webda/core bumped from ^3.8.1 to ^3.9.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.2.3 to ^3.2.4
    * @webda/core bumped from ^3.9.0 to ^3.9.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.2.4 to ^3.3.0
    * @webda/core bumped from ^3.9.1 to ^3.10.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.3.0 to ^3.3.1
    * @webda/core bumped from ^3.10.0 to ^3.11.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.1.0 to ^1.1.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.3.1 to ^3.4.0
    * @webda/core bumped from ^3.11.0 to ^3.11.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.4.0 to ^3.4.1
    * @webda/core bumped from ^3.11.1 to ^3.11.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.5.0 to ^3.5.1
    * @webda/core bumped from ^3.12.0 to ^3.13.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.2.0 to ^1.3.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.5.1 to ^3.5.2
    * @webda/core bumped from ^3.13.0 to ^3.13.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.5.2 to ^3.5.3
    * @webda/core bumped from ^3.13.1 to ^3.13.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.5.3 to ^3.6.0
    * @webda/core bumped from ^3.13.2 to ^3.14.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.7.0 to ^3.7.1
    * @webda/core bumped from ^3.15.0 to ^3.15.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.7.1 to ^3.7.2
    * @webda/core bumped from ^3.15.1 to ^3.16.0

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-rc.2...kubernetes-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **async:** a custom runner that executes the jobs inside the worker returns `true` from `runsInWorker()`. Stop the workers of the previous version before the update.
* **kubernetes:** apply the new definitions, stop the earlier version, then start this one with
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **core,models:** an application whose persistence file cannot be read no longer starts, and the file is left as it is.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **kubernetes:** opt-in Cloud Run readiness probe, startup probe documented as the deployer's choice ([#1271](https://github.com/loopingz/webda.io/issues/1271)) ([e5e4fe0](https://github.com/loopingz/webda.io/commit/e5e4fe0e0cf4a19ed68ccf2e5965f6200a8c9a4a))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** run a queued job once and end the ones whose worker is lost ([#1374](https://github.com/loopingz/webda.io/issues/1374)) ([5fa1dd6](https://github.com/loopingz/webda.io/commit/5fa1dd649c0df7914a78e6b9f2a58961e3c9c95b))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,kubernetes:** lead crons and migrations with a named lease on a replica that runs them ([#1421](https://github.com/loopingz/webda.io/issues/1421)) ([524a816](https://github.com/loopingz/webda.io/commit/524a8160eef9cc7ec20f3a0453f325b62b68ccbc))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,models:** refuse ambiguous primary keys and unreadable persistence files ([#1359](https://github.com/loopingz/webda.io/issues/1359)) ([c93c737](https://github.com/loopingz/webda.io/commit/c93c737a4089b8d1bd6e7ec1c83e2139d17b1f2b))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **kubernetes:** treat a resource as user input and reduce the rights of the workloads ([#1370](https://github.com/loopingz/webda.io/issues/1370)) ([3c40505](https://github.com/loopingz/webda.io/commit/3c40505aed201af2294ecfebe122010aad09778c))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-rc.1...kubernetes-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **core:** resolve short service types when loading capabilities ([303a075](https://github.com/loopingz/webda.io/commit/303a0759527f269d3449d4b07581fcbe21df7fed))
* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))
* warn on store key collisions; Cosmos bulk delete/update ([#1095](https://github.com/loopingz/webda.io/issues/1095)) ([07c934b](https://github.com/loopingz/webda.io/commit/07c934ba117f35d4457ffa2c5dc310d4f75ad955))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-rc.2
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.14...kubernetes-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-rc.1
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.13...kubernetes-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.14
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.12...kubernetes-v4.0.0-beta.13) (2026-11-04)


### Features

* **cloudevents:** CloudEventsReceiver, KnativeBrokerPubSub and Knative Trigger manifests ([#1025](https://github.com/loopingz/webda.io/issues/1025)) ([2f82dde](https://github.com/loopingz/webda.io/commit/2f82ddeec99c9d8247f9e5fe2fa911dc6050641a))
* **core,kubernetes:** ClusterService with leader election and whenLeader() ([#1004](https://github.com/loopingz/webda.io/issues/1004)) ([095a497](https://github.com/loopingz/webda.io/commit/095a497dbd1c12629ac32c32f6fc38127c6c85f8))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **kubernetes:** KnativeDeployer with Cloud Run support, HttpServer $PORT, health route and graceful drain ([#1021](https://github.com/loopingz/webda.io/issues/1021)) ([c000a3c](https://github.com/loopingz/webda.io/commit/c000a3c454ae0afe8914c9af59da423ca9f698c7))


### Bug Fixes

* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.13
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.11...kubernetes-v4.0.0-beta.12) (2026-10-22)


### Features

* **kubernetes:** land the KubernetesStore and KubernetesOperator stack ([#956](https://github.com/loopingz/webda.io/issues/956)) ([946be83](https://github.com/loopingz/webda.io/commit/946be839881d712328e5be1bb5328d2802675fa9))
* **kubernetes:** request timeout and typed API clients ([#945](https://github.com/loopingz/webda.io/issues/945)) ([d1f21bf](https://github.com/loopingz/webda.io/commit/d1f21bff93bd8ac413650343cb09fce8c6be8ef2))
* **kubernetes:** store watch mode emitting the changes made by others ([#969](https://github.com/loopingz/webda.io/issues/969)) ([09d4a09](https://github.com/loopingz/webda.io/commit/09d4a09646b466bbf71296a9c8c732d6bb3c5800)), closes [#884](https://github.com/loopingz/webda.io/issues/884)
* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.12
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.10...kubernetes-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.11
    * @webda/core bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.9...kubernetes-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.10
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.8...kubernetes-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.9
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.7...kubernetes-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.8
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.6...kubernetes-v4.0.0-beta.7) (2026-10-11)


### Features

* **core:** config encrypt encrypts every secret field, --check fails on unencrypted secrets ([#854](https://github.com/loopingz/webda.io/issues/854)) ([8926a02](https://github.com/loopingz/webda.io/commit/8926a024a527b4f5271cfa2b1e8a4e4535167620))
* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.7
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.5...kubernetes-v4.0.0-beta.6) (2026-10-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.6
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.4...kubernetes-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.5
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.3...kubernetes-v4.0.0-beta.4) (2026-10-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.4
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-beta.1...kubernetes-v4.0.0-beta.3) (2026-10-05)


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
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **kubernetes:** re-enable module and migrate to current core API ([a2e9cdc](https://github.com/loopingz/webda.io/commit/a2e9cdc9cc5992c3901c77f84aaeeac2cbeb4334))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-beta.3
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3

## [4.0.0-beta.1](https://github.com/loopingz/webda.io/compare/kubernetes-v3.4.2...kubernetes-v4.0.0-beta.1) (2024-08-14)


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.7.2 to ^4.0.0-beta.1
    * @webda/core bumped from ^3.16.0 to ^4.0.0-beta.1
  * devDependencies
    * @webda/tsc-esm bumped from ^1.3.0 to ^4.0.0-beta.1

## [3.4.0](https://github.com/loopingz/webda.io/compare/kubernetes-v3.3.4...kubernetes-v3.4.0) (2024-04-12)


### Features

* update to latest otel ([db00927](https://github.com/loopingz/webda.io/commit/db00927fa3bc442b21aac2a970b0da33b6c845b6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.6.0 to ^3.7.0
    * @webda/core bumped from ^3.14.0 to ^3.15.0

## [3.3.0](https://github.com/loopingz/webda.io/compare/kubernetes-v3.2.8...kubernetes-v3.3.0) (2024-01-09)


### Features

* add mutations on graphql ([fa3d647](https://github.com/loopingz/webda.io/commit/fa3d647eea8883ecf20bfd4d947f3f99ad05a0f3))
* add subscription system ([b4f625c](https://github.com/loopingz/webda.io/commit/b4f625c44a306f57c7cc44b3aae805b1e6537c52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.4.1 to ^3.5.0
    * @webda/core bumped from ^3.11.2 to ^3.12.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.1.1 to ^1.2.0

## [3.2.0](https://github.com/loopingz/webda.io/compare/kubernetes-v3.1.1...kubernetes-v3.2.0) (2023-11-12)


### Features

* drop node16 as it is EOL ([a6b795a](https://github.com/loopingz/webda.io/commit/a6b795a76e5089a0cf81269c49e00131bc17c1a9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.1.1 to ^3.2.0
    * @webda/core bumped from ^3.6.0 to ^3.7.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.6 to ^1.1.0

## [3.1.1](https://github.com/loopingz/webda.io/compare/kubernetes-v3.1.0...kubernetes-v3.1.1) (2023-10-07)


### Bug Fixes

* display help command ([3d0b790](https://github.com/loopingz/webda.io/commit/3d0b79090f1fc23e3d02a7e7b0c3ce023f85f586))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.1.0 to ^3.1.1
    * @webda/core bumped from ^3.5.0 to ^3.6.0

## [3.1.0](https://github.com/loopingz/webda.io/compare/kubernetes-v3.0.10...kubernetes-v3.1.0) (2023-10-04)


### Features

* add filenameTemplate to allow customize cronExport ([102092b](https://github.com/loopingz/webda.io/commit/102092b42fde28271e0ec5165000686522319d1a))
* update CronReplace for kubernetes cron generation ([7117c6b](https://github.com/loopingz/webda.io/commit/7117c6b74451c2f4501ecb44cfd317848a3d53ec))


### Bug Fixes

* default toLowerCase for k8s resources name ([aaa0d58](https://github.com/loopingz/webda.io/commit/aaa0d5844f12532d2eb3a5813968a730deb4d4d0))
* set devMode prior to initialization ([cb62746](https://github.com/loopingz/webda.io/commit/cb627464a23c9f0741a2353654f30b700676823c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.10 to ^3.1.0
    * @webda/core bumped from ^3.4.0 to ^3.5.0

## [3.0.9](https://github.com/loopingz/webda.io/compare/kubernetes-v3.0.8...kubernetes-v3.0.9) (2023-08-30)


### Bug Fixes

* update in metadata.size type ([9638683](https://github.com/loopingz/webda.io/commit/9638683d18a642474d14a51ec3bab3a2ba7efeb3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.8 to ^3.0.9
    * @webda/core bumped from ^3.2.2 to ^3.3.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.5 to ^1.0.6

## [3.0.4](https://github.com/loopingz/webda.io/compare/kubernetes-v3.0.3...kubernetes-v3.0.4) (2023-06-30)


### Bug Fixes

* add explicit dependencies declaration ([#411](https://github.com/loopingz/webda.io/issues/411)) ([4d8cbae](https://github.com/loopingz/webda.io/commit/4d8cbae4d6d31b62df98832591bc97ca77ae6a69))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.3 to ^3.0.4
    * @webda/core bumped from ^3.1.0 to ^3.1.1
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.4 to ^1.0.5

## [3.0.3](https://github.com/loopingz/webda.io/compare/kubernetes-v3.0.2...kubernetes-v3.0.3) (2023-06-30)


### Bug Fixes

* @types/ws version ([f63b002](https://github.com/loopingz/webda.io/commit/f63b0025b72f96f4282fbd30232f02164134ed5e))
* improve error message for unsupported diagrams ([03238b0](https://github.com/loopingz/webda.io/commit/03238b072ad3525ed463212fc77463f958259f90))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped from ^3.0.2 to ^3.0.3
    * @webda/core bumped from ^3.0.2 to ^3.1.0

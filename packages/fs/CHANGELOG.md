# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-rc.2...fs-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **fs,fail2ban,auth,core:** CaptchaService.minScore has no default and requires a score when set.
* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** an application framed by another site must change `X-Frame-Options`, and a stream silent for 5 minutes needs a heartbeat or a higher `connectionTimeout`.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** answer malformed requests with 400, send security headers and bound the connections ([#1319](https://github.com/loopingz/webda.io/issues/1319)) ([1ebb077](https://github.com/loopingz/webda.io/commit/1ebb07743b1c5721e1db9bf4aca4c83cda4c41cc))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs,fail2ban,auth,core:** binary folders, CAPTCHA scores and one SMS per challenge ([#1431](https://github.com/loopingz/webda.io/issues/1431)) ([57aba55](https://github.com/loopingz/webda.io/commit/57aba553dd6801194b9974defc733cd70300b0ee))
* **fs:** validate the binary hash before building a storage path ([#1318](https://github.com/loopingz/webda.io/issues/1318)) ([816b2dc](https://github.com/loopingz/webda.io/commit/816b2dc3975fb3aece9e125a5c58b6a45b57bbc3))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-rc.1...fs-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **fs:** create the FileStore and FileQueue folders recursively ([#1139](https://github.com/loopingz/webda.io/issues/1139)) ([6c417c2](https://github.com/loopingz/webda.io/commit/6c417c2bbeb3b501fe21210ff3046764e4a15944)), closes [#1119](https://github.com/loopingz/webda.io/issues/1119)
* **fs:** stream FileBinary downloads when no url is configured ([#1133](https://github.com/loopingz/webda.io/issues/1133)) ([090343c](https://github.com/loopingz/webda.io/commit/090343c0cf0ff0499c50fbaba41f032753ba860e)), closes [#1113](https://github.com/loopingz/webda.io/issues/1113)


### Performance Improvements

* **models,fs:** optimize MemoryRepository queries and FileQueue message picking ([#1096](https://github.com/loopingz/webda.io/issues/1096)) ([8d7aee5](https://github.com/loopingz/webda.io/commit/8d7aee548741b63cb6b8bf4e45bdd6d7a1975fe8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.2
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.14...fs-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.1
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.13...fs-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.14
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.12...fs-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))


### Bug Fixes

* **fs:** prevent sibling-prefix path traversal and force attachment disposition on binary downloads ([#1040](https://github.com/loopingz/webda.io/issues/1040)) ([30f6f29](https://github.com/loopingz/webda.io/commit/30f6f29c8bd592aef6d80a603b6fa96040dc7c43))
* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.13
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.11...fs-v4.0.0-beta.12) (2026-10-22)


### Features

* **binary:** attach direct uploads on verified client completion ([#944](https://github.com/loopingz/webda.io/issues/944)) ([736942e](https://github.com/loopingz/webda.io/commit/736942eb194f66924ceeaefd14d8515c2d0b84d7))
* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))


### Bug Fixes

* **core:** Queue.consume waits between receives returning no message ([#920](https://github.com/loopingz/webda.io/issues/920)) ([7a41465](https://github.com/loopingz/webda.io/commit/7a41465f0afbc264e5409dfd491f3a3212408bf2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
    * @webda/ql bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.12
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.10...fs-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.11
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.9...fs-v4.0.0-beta.10) (2026-10-15)


### Features

* **bench:** benchmarks for Store, Queue, Pub/Sub and the blog-system application ([#914](https://github.com/loopingz/webda.io/issues/914)) ([#916](https://github.com/loopingz/webda.io/issues/916)) ([aed07ef](https://github.com/loopingz/webda.io/commit/aed07ef3efe25cfd6957eb007a3216e181be7681))
* **core:** URL-addressed getContent / putContent with Readable in and out ([#377](https://github.com/loopingz/webda.io/issues/377)) ([#904](https://github.com/loopingz/webda.io/issues/904)) ([2323103](https://github.com/loopingz/webda.io/commit/2323103b21e5c6b6d3dd31de0398302e9be4ea15))


### Bug Fixes

* **fs:** FileQueue wakes up on new messages instead of sleeping 10s when empty ([#917](https://github.com/loopingz/webda.io/issues/917)) ([4fe2962](https://github.com/loopingz/webda.io/commit/4fe296204c37a61063d27030ce3c816296c9889a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.10
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.8...fs-v4.0.0-beta.9) (2026-10-14)


### ⚠ BREAKING CHANGES

* the unused store parameters modelAliases, defaultModel and forceModel are removed; use @WebdaAlias for renamed models. The runtime MigrationStore is removed: use webda migrate.

### Features

* transparent Webda 3 → 4 data upgrade — legacy types, store migrations (core) ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#890](https://github.com/loopingz/webda.io/issues/890)) ([01d4efb](https://github.com/loopingz/webda.io/commit/01d4efb22e676111318ee28fdc748575e0c85f33))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.7...fs-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ql, oci, fs and auth ([#874](https://github.com/loopingz/webda.io/issues/874)) ([dec29f6](https://github.com/loopingz/webda.io/commit/dec29f657429eea40a21f0cae901af1e2c46074d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.6...fs-v4.0.0-beta.7) (2026-10-11)


### Bug Fixes

* support Windows paths when loading and building modules ([#827](https://github.com/loopingz/webda.io/issues/827)) ([0d88747](https://github.com/loopingz/webda.io/commit/0d8874761196fcf09ac72bf9dc5bb31f8cfb87e1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.5...fs-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))
* store-agnostic aggregations (Model.aggregate, SELECT … GROUP BY) ([#820](https://github.com/loopingz/webda.io/issues/820)) ([9eca947](https://github.com/loopingz/webda.io/commit/9eca947fdd0cbf456690cb61c9a30c66c22be1ad))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
    * @webda/ql bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.4...fs-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
    * @webda/workout bumped to 4.0.0-beta.5
    * @webda/ql bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.3...fs-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-beta.1...fs-v4.0.0-beta.3) (2026-10-05)


### ⚠ BREAKING CHANGES

* **compiler:** the accessors, loadParameters and unserializer modules are removed. They wrote into the sources what webdac build now generates through @webda/content-mapper, or methods nothing calls. The unused webdac build --code flag is removed too.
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
* **compiler:** model relations are now `type: "string"` in Input, Output and Stored schemas instead of an object with no properties, and six services gain the `type` property they inherit from ServiceParameters. Anything generated from these schemas — API validation, client types — changes with them.

### Features

* blog-system Binary/Binaries demo + e2e suite, with framework fixes ([#771](https://github.com/loopingz/webda.io/issues/771)) ([fe7e187](https://github.com/loopingz/webda.io/commit/fe7e18786744134fb29447a9f139689abbbd4950))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* **core:** flat models[] config + internal field migration (PR 1 of 3) ([#776](https://github.com/loopingz/webda.io/issues/776)) ([56d4b01](https://github.com/loopingz/webda.io/commit/56d4b01524be424508b80e2f1ed4f388174d73ad))
* **fs:** unix-socket-based pub/sub for single-host IPC ([#773](https://github.com/loopingz/webda.io/issues/773)) ([d73f63f](https://github.com/loopingz/webda.io/commit/d73f63f804e171c03425b59dfd655c52304e55b6))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* Repository typed events, consumer migration + API positioning (PR 2+3 of 3) ([#777](https://github.com/loopingz/webda.io/issues/777)) ([70b0a75](https://github.com/loopingz/webda.io/commit/70b0a755fbeb430297cc161777a41acc2f8db14b))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3
    * @webda/workout bumped to 4.0.0-beta.3
    * @webda/ql bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3

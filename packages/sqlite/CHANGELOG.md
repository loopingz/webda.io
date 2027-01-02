# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-rc.2...sqlite-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sql:** add RelationalWebdaQL multi-hop LEFT JOIN, ORDER BY, and correlated EXISTS queries ([#1430](https://github.com/loopingz/webda.io/issues/1430)) ([3d37b53](https://github.com/loopingz/webda.io/commit/3d37b53f09d1efcda68a1bf81a083726bf0d2d82))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/sql bumped to 4.0.0-rc.3
    * @webda/sql-schema bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-rc.1...sqlite-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/sql bumped to 4.0.0-rc.2
    * @webda/sql-schema bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.2
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.6...sqlite-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Bug Fixes

* sqlite on Node 22, stable gcp module file, deterministic downloadTo test ([#1070](https://github.com/loopingz/webda.io/issues/1070)) ([d992918](https://github.com/loopingz/webda.io/commit/d992918039c3f7006c8c522ea250d70027a10f99))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/sql bumped to 4.0.0-rc.1
    * @webda/sql-schema bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.1
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.5...sqlite-v4.0.0-beta.6) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/sql bumped to 4.0.0-beta.6
    * @webda/sql-schema bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.14
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.4...sqlite-v4.0.0-beta.5) (2026-11-04)


### Features

* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **postgres,sqlite:** operation-scoped transactions in the SQL stores ([#981](https://github.com/loopingz/webda.io/issues/981)) ([ebe633d](https://github.com/loopingz/webda.io/commit/ebe633d054bceebe4302161ee928dc61374f7ab1))
* **sqlite:** SQLiteRelationalStore on the shared relational layer ([#1012](https://github.com/loopingz/webda.io/issues/1012)) ([9de054d](https://github.com/loopingz/webda.io/commit/9de054d55d07c30ff51c70eff8ed2464bc82bffb))
* **sql:** junction-attribute filters, composite references, ModelsMapped filling and the sealed @Index warning ([#1027](https://github.com/loopingz/webda.io/issues/1027)) ([b2cc2c8](https://github.com/loopingz/webda.io/commit/b2cc2c8876b40822e64eb0093aaeba0246197849)), closes [#1026](https://github.com/loopingz/webda.io/issues/1026)
* **sql:** multi-version schema registry for the relational stores ([#1016](https://github.com/loopingz/webda.io/issues/1016)) ([#1024](https://github.com/loopingz/webda.io/issues/1024)) ([1a895d0](https://github.com/loopingz/webda.io/commit/1a895d0dcbfe6dce4c33e1e665e01639f40ada92))


### Bug Fixes

* **postgres,sqlite:** parameterize JSON path segments and validate array indices ([#1041](https://github.com/loopingz/webda.io/issues/1041)) ([6092bd3](https://github.com/loopingz/webda.io/commit/6092bd3bc333de7babcf84aeb0759987b2bfce9a))
* **sql:** relational store polish: review minors, @Index/@Unique, foreignKeysToJsonb, importFromJsonb ([#1023](https://github.com/loopingz/webda.io/issues/1023)) ([277555f](https://github.com/loopingz/webda.io/commit/277555fb450ef1e926cd4ace68be8cab72d116f3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/sql bumped to 4.0.0-beta.5
    * @webda/sql-schema bumped to 4.0.0-beta.2
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.13
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.3...sqlite-v4.0.0-beta.4) (2026-10-22)


### Features

* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/sql bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.12
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.2...sqlite-v4.0.0-beta.3) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/sql bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.11
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.2](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-beta.1...sqlite-v4.0.0-beta.2) (2026-10-15)


### Features

* **bench:** benchmarks for Store, Queue, Pub/Sub and the blog-system application ([#914](https://github.com/loopingz/webda.io/issues/914)) ([#916](https://github.com/loopingz/webda.io/issues/916)) ([aed07ef](https://github.com/loopingz/webda.io/commit/aed07ef3efe25cfd6957eb007a3216e181be7681))
* **sqlite:** SQLiteStore, SQLiteQueue, SQLitePubSub on node:sqlite sharing an extracted @webda/sql layer ([#902](https://github.com/loopingz/webda.io/issues/902)) ([e2cdc49](https://github.com/loopingz/webda.io/commit/e2cdc49da423d623ce82ab02b099653f996485a8))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/sql bumped to 4.0.0-beta.2
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.10
    * @webda/compiler bumped to 4.0.0-beta.10

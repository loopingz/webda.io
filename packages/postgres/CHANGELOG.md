# Changelog

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.2 to ^3.3.0
  * devDependencies
    * @webda/shell bumped from ^3.1.5 to ^3.2.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.3.0 to ^3.4.0
  * devDependencies
    * @webda/shell bumped from ^3.2.0 to ^3.2.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.5.0 to ^3.6.0
  * devDependencies
    * @webda/shell bumped from ^3.3.0 to ^3.4.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.7.0 to ^3.8.0
  * devDependencies
    * @webda/shell bumped from ^3.5.0 to ^3.6.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.8.0 to ^3.8.1
  * devDependencies
    * @webda/shell bumped from ^3.6.0 to ^3.6.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.0 to ^3.9.1
  * devDependencies
    * @webda/shell bumped from ^3.6.2 to ^3.6.3

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.1 to ^3.10.0
  * devDependencies
    * @webda/shell bumped from ^3.6.3 to ^3.7.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.1 to ^3.11.2
  * devDependencies
    * @webda/shell bumped from ^3.8.1 to ^3.8.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.12.0 to ^3.13.0
  * devDependencies
    * @webda/shell bumped from ^3.9.0 to ^3.9.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.0 to ^3.13.1
  * devDependencies
    * @webda/shell bumped from ^3.9.1 to ^3.9.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.14.0 to ^3.15.0
  * devDependencies
    * @webda/shell bumped from ^3.9.4 to ^3.10.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.1 to ^3.16.0
  * devDependencies
    * @webda/shell bumped from ^3.10.1 to ^3.11.0

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-rc.2...postgres-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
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
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **postgres:** support schema-qualified tables and never drop a table for a view ([#1253](https://github.com/loopingz/webda.io/issues/1253)) ([502d706](https://github.com/loopingz/webda.io/commit/502d70618204c09fc452c62d1be603661bb2ddba)), refs [#1236](https://github.com/loopingz/webda.io/issues/1236)
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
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
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-rc.1...postgres-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **postgres:** survive lost connections and reconnect in single-connection mode ([#1092](https://github.com/loopingz/webda.io/issues/1092)) ([f6585a7](https://github.com/loopingz/webda.io/commit/f6585a7aa8244921b0c29b85af50ebc43a5a25c7)), closes [#1091](https://github.com/loopingz/webda.io/issues/1091)
* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))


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
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.14...postgres-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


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
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.13...postgres-v4.0.0-beta.14) (2026-11-10)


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
    * @webda/models bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.12...postgres-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **postgres,sqlite:** operation-scoped transactions in the SQL stores ([#981](https://github.com/loopingz/webda.io/issues/981)) ([ebe633d](https://github.com/loopingz/webda.io/commit/ebe633d054bceebe4302161ee928dc61374f7ab1))
* **postgres:** PostgresRelationalStore – typed tables, foreign keys and junctions from the sql-schema plan ([#1009](https://github.com/loopingz/webda.io/issues/1009)) ([4a823af](https://github.com/loopingz/webda.io/commit/4a823affc982288e86680bedc48198dce294b7d0))
* **sqlite:** SQLiteRelationalStore on the shared relational layer ([#1012](https://github.com/loopingz/webda.io/issues/1012)) ([9de054d](https://github.com/loopingz/webda.io/commit/9de054d55d07c30ff51c70eff8ed2464bc82bffb))
* **sql:** junction-attribute filters, composite references, ModelsMapped filling and the sealed @Index warning ([#1027](https://github.com/loopingz/webda.io/issues/1027)) ([b2cc2c8](https://github.com/loopingz/webda.io/commit/b2cc2c8876b40822e64eb0093aaeba0246197849)), closes [#1026](https://github.com/loopingz/webda.io/issues/1026)
* **sql:** multi-version schema registry for the relational stores ([#1016](https://github.com/loopingz/webda.io/issues/1016)) ([#1024](https://github.com/loopingz/webda.io/issues/1024)) ([1a895d0](https://github.com/loopingz/webda.io/commit/1a895d0dcbfe6dce4c33e1e665e01639f40ada92))


### Bug Fixes

* **postgres,sqlite:** parameterize JSON path segments and validate array indices ([#1041](https://github.com/loopingz/webda.io/issues/1041)) ([6092bd3](https://github.com/loopingz/webda.io/commit/6092bd3bc333de7babcf84aeb0759987b2bfce9a))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))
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
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.11...postgres-v4.0.0-beta.12) (2026-10-22)


### Features

* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))
* **postgres,amqp:** push-based queue consumption (LISTEN/NOTIFY, basic.consume) ([#966](https://github.com/loopingz/webda.io/issues/966)) ([a416c0f](https://github.com/loopingz/webda.io/commit/a416c0f99c685d27d8483f83e2d92b328dd2093b))


### Bug Fixes

* **core:** Queue.consume waits between receives returning no message ([#920](https://github.com/loopingz/webda.io/issues/920)) ([7a41465](https://github.com/loopingz/webda.io/commit/7a41465f0afbc264e5409dfd491f3a3212408bf2))
* **sql:** match an absent field in write conditions with IS NULL ([#936](https://github.com/loopingz/webda.io/issues/936)) ([df61645](https://github.com/loopingz/webda.io/commit/df61645951da9223ca6ca8281297bff086babbbe)), closes [#935](https://github.com/loopingz/webda.io/issues/935)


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

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.10...postgres-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/sql bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.11
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.9...postgres-v4.0.0-beta.10) (2026-10-15)


### Features

* **bench:** benchmarks for Store, Queue, Pub/Sub and the blog-system application ([#914](https://github.com/loopingz/webda.io/issues/914)) ([#916](https://github.com/loopingz/webda.io/issues/916)) ([aed07ef](https://github.com/loopingz/webda.io/commit/aed07ef3efe25cfd6957eb007a3216e181be7681))
* **sqlite:** SQLiteStore, SQLiteQueue, SQLitePubSub on node:sqlite sharing an extracted @webda/sql layer ([#902](https://github.com/loopingz/webda.io/issues/902)) ([e2cdc49](https://github.com/loopingz/webda.io/commit/e2cdc49da423d623ce82ab02b099653f996485a8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/sql bumped to 4.0.0-beta.2
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/bench bumped to 4.0.0-beta.10
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.8...postgres-v4.0.0-beta.9) (2026-10-14)


### ⚠ BREAKING CHANGES

* the unused store parameters modelAliases, defaultModel and forceModel are removed; use @WebdaAlias for renamed models. The runtime MigrationStore is removed: use webda migrate.

### Features

* **postgres:** read and migrate Webda 3 data in place ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#895](https://github.com/loopingz/webda.io/issues/895)) ([2186dc7](https://github.com/loopingz/webda.io/commit/2186dc7f77141e2c1fae72e26d0c08a163f2bca7))
* **ql:** add NOW() time function with duration offset ([#856](https://github.com/loopingz/webda.io/issues/856)) ([#886](https://github.com/loopingz/webda.io/issues/886)) ([653ecd0](https://github.com/loopingz/webda.io/commit/653ecd05327a02c828cae9c7cac02b34af251f67))
* transparent Webda 3 → 4 data upgrade — legacy types, store migrations (core) ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#890](https://github.com/loopingz/webda.io/issues/890)) ([01d4efb](https://github.com/loopingz/webda.io/commit/01d4efb22e676111318ee28fdc748575e0c85f33))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.7...postgres-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* beta runtime — Postgres client, Redirect Location, OpenAPI copy, REST query 400, GraphQL names, module paths ([#876](https://github.com/loopingz/webda.io/issues/876)) ([8e62b1f](https://github.com/loopingz/webda.io/commit/8e62b1f1f746d4002093ce17987f1a1325bb3de9))
* enable strict mode in ql, oci, fs and auth ([#874](https://github.com/loopingz/webda.io/issues/874)) ([dec29f6](https://github.com/loopingz/webda.io/commit/dec29f657429eea40a21f0cae901af1e2c46074d))
* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.6...postgres-v4.0.0-beta.7) (2026-10-11)


### Features

* **core:** config encrypt encrypts every secret field, --check fails on unencrypted secrets ([#854](https://github.com/loopingz/webda.io/issues/854)) ([8926a02](https://github.com/loopingz/webda.io/commit/8926a024a527b4f5271cfa2b1e8a4e4535167620))
* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))


### Bug Fixes

* **postgres:** bind collection items, quote S3 Content-Disposition ([#670](https://github.com/loopingz/webda.io/issues/670)) ([#861](https://github.com/loopingz/webda.io/issues/861)) ([a5a5068](https://github.com/loopingz/webda.io/commit/a5a5068bb435bda82e918c1f26da6f2cc619fe47))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.5...postgres-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))
* store-agnostic aggregations (Model.aggregate, SELECT … GROUP BY) ([#820](https://github.com/loopingz/webda.io/issues/820)) ([9eca947](https://github.com/loopingz/webda.io/commit/9eca947fdd0cbf456690cb61c9a30c66c22be1ad))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/ql bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.4...postgres-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/ql bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
    * @webda/workout bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.3...postgres-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* add @webda/create (npm create [@webda](https://github.com/webda)) with agent guidance ([#799](https://github.com/loopingz/webda.io/issues/799)) ([e29822a](https://github.com/loopingz/webda.io/commit/e29822a82bca2c58043238001c5c817db91af817))
* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-beta.1...postgres-v4.0.0-beta.3) (2026-10-05)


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
* remove node 18 support
* remove expose for Store

### Features

* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* **core:** flat models[] config + internal field migration (PR 1 of 3) ([#776](https://github.com/loopingz/webda.io/issues/776)) ([56d4b01](https://github.com/loopingz/webda.io/commit/56d4b01524be424508b80e2f1ed4f388174d73ad))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* **postgres:** pubsub + queue services and migrate Store to current core API ([#774](https://github.com/loopingz/webda.io/issues/774)) ([408e229](https://github.com/loopingz/webda.io/commit/408e22983861607dd1d3ef6918cd53e8e27915d1))
* **postgres:** share pg.Pool across services with same config ([#775](https://github.com/loopingz/webda.io/issues/775)) ([9f0155f](https://github.com/loopingz/webda.io/commit/9f0155f53a26b918749d8bb332dc1b78c9701ce9))
* remove expose for Store ([c8a36b1](https://github.com/loopingz/webda.io/commit/c8a36b19c81b830e9c03195388b402e53f987e6e))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))
* Repository typed events, consumer migration + API positioning (PR 2+3 of 3) ([#777](https://github.com/loopingz/webda.io/issues/777)) ([70b0a75](https://github.com/loopingz/webda.io/commit/70b0a755fbeb430297cc161777a41acc2f8db14b))
* **stores:** translate IS NULL and IS NOT NULL ([8dc727b](https://github.com/loopingz/webda.io/commit/8dc727b0aff4be2f7052f5c5799049de9819f2b6))


### Bug Fixes

* coalesce on attribute ([f593ab0](https://github.com/loopingz/webda.io/commit/f593ab03db5458cbbeef12c72e0f9b64f0a679b6))
* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* **core:** make audit read operations opt-in and record the saved key on Create ([f1b25f5](https://github.com/loopingz/webda.io/commit/f1b25f571e58ddf514c2ff0b2b67cdd347e52ec0))
* move to nodenext module and update Inject annotation ([d7d85e4](https://github.com/loopingz/webda.io/commit/d7d85e4dc2a73fce5e63429c02663d980515b667))
* post-migration follow-ups (store create uuid, LambdaServer stage, drop workarounds) ([#784](https://github.com/loopingz/webda.io/issues/784)) ([7eead4d](https://github.com/loopingz/webda.io/commit/7eead4d71152c19abaa834817b8bf4a7f89818d1))
* **stores:** escape WebdaQL string values and handle TRUE/FALSE in query translators ([d02f0a2](https://github.com/loopingz/webda.io/commit/d02f0a2307ba8f32ec5d16bb1e214f32aa68dd06))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/ql bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3
    * @webda/workout bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3

## [4.0.0-beta.1](https://github.com/loopingz/webda.io/compare/postgres-v3.4.3...postgres-v4.0.0-beta.1) (2024-08-14)


### Features

* separate WebdaQL module ([69beabb](https://github.com/loopingz/webda.io/commit/69beabb0d1715ab81636338509539ade89c07c6a))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.16.0 to ^4.0.0-beta.1
  * devDependencies
    * @webda/shell bumped from ^3.11.0 to ^4.0.0-beta.1

## [3.4.2](https://github.com/loopingz/webda.io/compare/postgres-v3.4.1...postgres-v3.4.2) (2024-05-19)


### Bug Fixes

* update in otel and json-schema-generator ([c1d9866](https://github.com/loopingz/webda.io/commit/c1d9866ffc6717b622c4e4d72682ef91dc187a12))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.0 to ^3.15.1
  * devDependencies
    * @webda/shell bumped from ^3.10.0 to ^3.10.1

## [3.4.0](https://github.com/loopingz/webda.io/compare/postgres-v3.3.4...postgres-v3.4.0) (2024-02-04)


### Features

* **postgres:** add option to create views for each models ([1830dc4](https://github.com/loopingz/webda.io/commit/1830dc43e76626ca8832b83548034acbff79e73b))


### Bug Fixes

* postgres exports ([d7e0967](https://github.com/loopingz/webda.io/commit/d7e0967fe296dfd78862a202281ed2dbd6c24dc0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.2 to ^3.14.0
  * devDependencies
    * @webda/shell bumped from ^3.9.3 to ^3.9.4

## [3.3.4](https://github.com/loopingz/webda.io/compare/postgres-v3.3.3...postgres-v3.3.4) (2024-01-22)


### Bug Fixes

* **postgres:** use bigint instead of int for big number ([f8b5a13](https://github.com/loopingz/webda.io/commit/f8b5a13f244f58cfb9832ca5d34385a7e62c66c5))

## [3.3.3](https://github.com/loopingz/webda.io/compare/postgres-v3.3.2...postgres-v3.3.3) (2024-01-22)


### Bug Fixes

* numeric equals on postgres ([75f5e36](https://github.com/loopingz/webda.io/commit/75f5e36e1517a29f99c99e7e4af0e4d5da9ba8bd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.1 to ^3.13.2
  * devDependencies
    * @webda/shell bumped from ^3.9.2 to ^3.9.3

## [3.3.0](https://github.com/loopingz/webda.io/compare/postgres-v3.2.5...postgres-v3.3.0) (2024-01-09)


### Features

* add mutations on graphql ([fa3d647](https://github.com/loopingz/webda.io/commit/fa3d647eea8883ecf20bfd4d947f3f99ad05a0f3))
* add subscription system ([b4f625c](https://github.com/loopingz/webda.io/commit/b4f625c44a306f57c7cc44b3aae805b1e6537c52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.2 to ^3.12.0
  * devDependencies
    * @webda/shell bumped from ^3.8.2 to ^3.9.0

## [3.2.4](https://github.com/loopingz/webda.io/compare/postgres-v3.2.3...postgres-v3.2.4) (2023-12-04)


### Bug Fixes

* allow Binaries to define metadata and metadata schema ([2001b1e](https://github.com/loopingz/webda.io/commit/2001b1e9a43b415a25e9e7726e94d351d1749e51))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.0 to ^3.11.1
  * devDependencies
    * @webda/shell bumped from ^3.8.0 to ^3.8.1

## [3.2.3](https://github.com/loopingz/webda.io/compare/postgres-v3.2.2...postgres-v3.2.3) (2023-11-30)


### Bug Fixes

* **tsc-esm:** node module import rewrite .js ([e4a15ae](https://github.com/loopingz/webda.io/commit/e4a15ae90a761620520cb890fa5a9121415c453b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.10.0 to ^3.11.0
  * devDependencies
    * @webda/shell bumped from ^3.7.0 to ^3.8.0

## [3.2.0](https://github.com/loopingz/webda.io/compare/postgres-v3.1.2...postgres-v3.2.0) (2023-11-18)


### Features

* add autoCreate table ([67678bd](https://github.com/loopingz/webda.io/commit/67678bdf0b7e039eeb6909d06c25e7076b0453bb))


### Bug Fixes

* links with __ prefix misplaced with ___ by escapeName ([6a5a8b9](https://github.com/loopingz/webda.io/commit/6a5a8b91ae9e02d65b0a8db6c3647d5108de104f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.8.1 to ^3.9.0
  * devDependencies
    * @webda/shell bumped from ^3.6.1 to ^3.6.2

## [3.1.0](https://github.com/loopingz/webda.io/compare/postgres-v3.0.12...postgres-v3.1.0) (2023-11-12)


### Features

* drop node16 as it is EOL ([a6b795a](https://github.com/loopingz/webda.io/commit/a6b795a76e5089a0cf81269c49e00131bc17c1a9))
* RESTDomainService: add the url info retriever on Binaries ([13fe77c](https://github.com/loopingz/webda.io/commit/13fe77ccd0082432ea79ec9b7c32ac261cebeb01))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.6.0 to ^3.7.0
  * devDependencies
    * @webda/shell bumped from ^3.4.0 to ^3.5.0

## [3.0.11](https://github.com/loopingz/webda.io/compare/postgres-v3.0.10...postgres-v3.0.11) (2023-10-04)


### Bug Fixes

* default toLowerCase for k8s resources name ([aaa0d58](https://github.com/loopingz/webda.io/commit/aaa0d5844f12532d2eb3a5813968a730deb4d4d0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.4.0 to ^3.5.0
  * devDependencies
    * @webda/shell bumped from ^3.2.1 to ^3.3.0

## [3.0.8](https://github.com/loopingz/webda.io/compare/postgres-v3.0.7...postgres-v3.0.8) (2023-07-19)


### Bug Fixes

* make values optional to allow downward compatibility ([c0fec4f](https://github.com/loopingz/webda.io/commit/c0fec4fb21dba5e6c97f3ff87e15bf0abf2334bc))
* use query parameter values ([37cb375](https://github.com/loopingz/webda.io/commit/37cb375fb5b1259b3082e26bda400d47ed1ace70))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.1 to ^3.2.2
  * devDependencies
    * @webda/shell bumped from ^3.1.4 to ^3.1.5

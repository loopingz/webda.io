# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-rc.2...offline-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core:** a client must send the real parent, not a placeholder. Declare the parent optional where an object may have none; the stored objects without their required parent are not found by the nested routes.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **offline:** add `getTombstoneAttributes()` to every synced model, or its clients learn of a deletion at their next resync only.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core,offline,iam:** correct the unknown entries of `models`, after moving their objects from the default store. A markdown text over 262,144 characters is refused unless `maxMarkdownLength` is raised.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **versioning,offline:** patch() refuses a delta that diff() cannot have produced, and documents over the size and depth limits are refused.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,offline,graphql,async:** one authorization per WebSocket call, sync keeps the error of an authorizer ([#1442](https://github.com/loopingz/webda.io/issues/1442)) ([74f90a6](https://github.com/loopingz/webda.io/commit/74f90a618aea7f662d33636dc81b99d146fa297a))
* **core,offline,iam:** report silent misconfigurations, bound the parsing of markdown, and keep offline changes ([#1360](https://github.com/loopingz/webda.io/issues/1360)) ([ea45ea8](https://github.com/loopingz/webda.io/commit/ea45ea84b8e8d5e9e750676f029d6fea43231097))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** drop the keys shadowing an Object.prototype member from client input ([#1266](https://github.com/loopingz/webda.io/issues/1266)) ([d8f0d67](https://github.com/loopingz/webda.io/commit/d8f0d67eca55e02c0ad94ef8e61b207a2df8b0ef))
* **core:** find an object only under the parents of its nested route, require the parent ([#1327](https://github.com/loopingz/webda.io/issues/1327)) ([79ea4ce](https://github.com/loopingz/webda.io/commit/79ea4ce4f432263340398e2fa3f134c82f3d0970))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **offline,core:** a banned sync client keeps its changes and waits, Sync.Watch refused as a call ([#1447](https://github.com/loopingz/webda.io/issues/1447)) ([c506830](https://github.com/loopingz/webda.io/commit/c506830f284a1a0019cce57031c6f6f5d98ad1be))
* **offline,graphql,mcp,core:** sync applies the rules of the model operations, one authorization per subscription ([#1437](https://github.com/loopingz/webda.io/issues/1437)) ([fd15015](https://github.com/loopingz/webda.io/commit/fd150159dbda36b3d9c45219316887ecec49319d))
* **offline:** apply pushed mutations through the model and pull only what the caller may read ([#1322](https://github.com/loopingz/webda.io/issues/1322)) ([fc6bdb1](https://github.com/loopingz/webda.io/commit/fc6bdb19df1ec3b582d3f3b02ac9551b83a51c71))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))
* **versioning,offline:** check a delta against its document and bound its cost ([#1340](https://github.com/loopingz/webda.io/issues/1340)) ([2ff3942](https://github.com/loopingz/webda.io/commit/2ff39422eaf6d5b5d8b566d0b3934dd063e32fd7))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/versioning bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-rc.1...offline-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/versioning bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.14...offline-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** client queries are not HTML-sanitized, their literals are per attribute ([#1081](https://github.com/loopingz/webda.io/issues/1081)) ([83f6be0](https://github.com/loopingz/webda.io/commit/83f6be062cbf954c62e754a5b742181de7b273c0))
* **core:** per-attribute opt-out of input HTML sanitization ([#1076](https://github.com/loopingz/webda.io/issues/1076)) ([3f43c45](https://github.com/loopingz/webda.io/commit/3f43c45d074f1a690860fc46253c179c11e5de3b))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/versioning bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.13...offline-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/versioning bumped to 4.0.0-beta.14
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.12...offline-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** hand the caller context to getProtectedAttributes (per-caller field write rules) ([#1020](https://github.com/loopingz/webda.io/issues/1020)) ([8118f69](https://github.com/loopingz/webda.io/commit/8118f698a2730f207f8e6623a35480d00a37ab47))
* **sealed:** offline decrypt-on-read, sealed-field query warning, escrow kid precondition, set size cap ([#1022](https://github.com/loopingz/webda.io/issues/1022)) ([5be9b53](https://github.com/loopingz/webda.io/commit/5be9b53aafacda210eda0163158273444d5c471a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/versioning bumped to 4.0.0-beta.13
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.11...offline-v4.0.0-beta.12) (2026-10-22)


### Bug Fixes

* **content-mapper:** list Events of an optional [WEBDA_EVENTS]? member under strict ([#978](https://github.com/loopingz/webda.io/issues/978)) ([c303962](https://github.com/loopingz/webda.io/commit/c30396298c8545f9c1ff5d8c4839191afbd7609f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/versioning bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.10...offline-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
    * @webda/versioning bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.9...offline-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/versioning bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.8...offline-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/versioning bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.7...offline-v4.0.0-beta.8) (2026-10-12)


### Features

* **offline:** encrypted local replica (EncryptedStorage, KeyProvider, passkey PRF) ([#881](https://github.com/loopingz/webda.io/issues/881)) ([db1eab7](https://github.com/loopingz/webda.io/commit/db1eab7a28214a81d33f2069c49721beb575f49c))


### Bug Fixes

* enable strict mode in hawk offline and test ([#873](https://github.com/loopingz/webda.io/issues/873)) ([79a83c9](https://github.com/loopingz/webda.io/commit/79a83c981b538176a77207e91d034e81c23478b7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/versioning bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-beta.6...offline-v4.0.0-beta.7) (2026-10-11)


### Features

* **offline:** offline sync of models with conflict management (@webda/offline) ([#833](https://github.com/loopingz/webda.io/issues/833)) ([98df6ee](https://github.com/loopingz/webda.io/commit/98df6eeae0a17cdd984a6bc2c5a393543a58dcdf))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7
    * @webda/versioning bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

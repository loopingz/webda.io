# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-rc.2...content-mapper-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **workflow:** the code that sends a signal by its key alone must name its target: update the senders first. Launching a flow asks for a signed-in user or application, unless the flow is `public`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **content-mapper:** keep the declaration of an attribute that gets an accessor ([#1308](https://github.com/loopingz/webda.io/issues/1308))
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **compiler:** fail the build on a syntax error ([#1303](https://github.com/loopingz/webda.io/issues/1303)) ([6f8289d](https://github.com/loopingz/webda.io/commit/6f8289d4ac7355d0ad816f02dc91939139c00865))
* **compiler:** refuse the permissionQuery option of an operation ([f5c3417](https://github.com/loopingz/webda.io/commit/f5c34172eeb230d802c5a5e4e1a6e817fd7c3b5a))
* **content-mapper:** check the initial value of an attribute against its type ([#1304](https://github.com/loopingz/webda.io/issues/1304)) ([3eec5fa](https://github.com/loopingz/webda.io/commit/3eec5fadc91fde16d3ba4026a24643fd81bd70d2))
* **content-mapper:** document a model that implements its own merged interface ([#1281](https://github.com/loopingz/webda.io/issues/1281)) ([f2e386d](https://github.com/loopingz/webda.io/commit/f2e386d72db938245e2d0352a0b4c8bcb39631cb))
* **content-mapper:** escape a query template after a comma or an assignment ([7c87a67](https://github.com/loopingz/webda.io/commit/7c87a677a0f424ef9b206fa514522973e380b9e7))
* **content-mapper:** escape the query templates written inside of an expression ([e237f92](https://github.com/loopingz/webda.io/commit/e237f92fc637c5758d212e32b3800fd169dac52b))
* **content-mapper:** give Vite the source map of the rewritten sources ([#1306](https://github.com/loopingz/webda.io/issues/1306)) ([fad4271](https://github.com/loopingz/webda.io/commit/fad427111c6b793649511cdc72f8fa2ea12fc5ac))
* **content-mapper:** keep the declaration of an attribute that gets an accessor ([#1308](https://github.com/loopingz/webda.io/issues/1308)) ([c576768](https://github.com/loopingz/webda.io/commit/c576768c9de68cc01ef0982ebb358eea5b63528e))
* **content-mapper:** open the schema of an intersection with an index signature ([#1274](https://github.com/loopingz/webda.io/issues/1274)) ([5a8b8ec](https://github.com/loopingz/webda.io/commit/5a8b8ec8eeb0a71149ddc2b56b9f3af5a3cfa59c)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **content-mapper:** read nullable relations, stored initialisers and same-name types, or fail the build ([#1415](https://github.com/loopingz/webda.io/issues/1415)) ([a3a7c78](https://github.com/loopingz/webda.io/commit/a3a7c78f7476393c47a3ff1cb44dec32cb6e6cfa))
* **content-mapper:** refuse a value interpolated between quotes in a query ([a7f8b9a](https://github.com/loopingz/webda.io/commit/a7f8b9a875b2e3dc9e6bbc5d3f512862d38a22f0))
* **content-mapper:** report build diagnostics at their position in the source ([#1300](https://github.com/loopingz/webda.io/issues/1300)) ([d33fdc0](https://github.com/loopingz/webda.io/commit/d33fdc0930a368029af8087a484c146f2fefd5ba))
* **content-mapper:** type optional relation setter instances without undefined ([#1238](https://github.com/loopingz/webda.io/issues/1238)) ([c3f27ba](https://github.com/loopingz/webda.io/commit/c3f27badc7fc5483688144910aa2bed05e97378c))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,content-mapper:** retry a refused configuration, scope nested calls, bound stop and resolve relations by symbol ([#1438](https://github.com/loopingz/webda.io/issues/1438)) ([56aa031](https://github.com/loopingz/webda.io/commit/56aa0319a3b4db396f7f61c0a14747c3fb0b4316))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse to register an operation with a permissionQuery ([0654b0c](https://github.com/loopingz/webda.io/commit/0654b0c26dd7be1b6be4c88723a3138f1b1b53fb))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **models,core,content-mapper:** constructors, relations and toDTO without a cast, private attributes server-only ([#1433](https://github.com/loopingz/webda.io/issues/1433)) ([76aa1a8](https://github.com/loopingz/webda.io/commit/76aa1a89defac8e283f940bf0a3d951c04b5c1bb))
* **models:** accept the key of the linked object in the items of a list of links ([#1403](https://github.com/loopingz/webda.io/issues/1403)) ([6a3e791](https://github.com/loopingz/webda.io/commit/6a3e791f0c235cd9f2011d53c4ce58335a13ced9)), refs [#1110](https://github.com/loopingz/webda.io/issues/1110)
* **workflow:** keep the rights of the launcher and name the target of a signal ([#1372](https://github.com/loopingz/webda.io/issues/1372)) ([64b1dca](https://github.com/loopingz/webda.io/commit/64b1dcad0e7181ad4e5586b1e3668118e2a49927))

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-rc.1...content-mapper-v4.0.0-rc.2) (2026-12-12)


### Features

* **core:** apply relation delete policies with RelationIntegrity ([#1131](https://github.com/loopingz/webda.io/issues/1131)) ([7769898](https://github.com/loopingz/webda.io/commit/776989885c8ec9be7d24805d853db088b109de21)), closes [#1111](https://github.com/loopingz/webda.io/issues/1111)
* **core:** debug mode for webda debug, fixed when the Core is created ([#1230](https://github.com/loopingz/webda.io/issues/1230)) ([237040e](https://github.com/loopingz/webda.io/commit/237040ef0b3b0aae45613051d02cbcb7c70189d2))
* **core:** let [@sanitize](https://github.com/sanitize) cover a free-form attribute; read the keyword next to a $ref ([#1087](https://github.com/loopingz/webda.io/issues/1087)) ([d82fc7b](https://github.com/loopingz/webda.io/commit/d82fc7b428b576e6f575e65fc9824b3f9fe05675))
* **core:** packaging phase, commands that build artifacts skip the configuration sources ([#1226](https://github.com/loopingz/webda.io/issues/1226)) ([d7aa285](https://github.com/loopingz/webda.io/commit/d7aa285f397d1ed257d4466bf2d9224926f76876))


### Bug Fixes

* **content-mapper:** fail emitProject on non-warning generator diagnostics ([7005085](https://github.com/loopingz/webda.io/commit/7005085b6bbe3cbe1b4b8c22b8721c9ad7ffb45e))
* **content-mapper:** preserve | undefined and | null on builtin Date accessors ([#1227](https://github.com/loopingz/webda.io/issues/1227)) ([#1237](https://github.com/loopingz/webda.io/issues/1237)) ([92d5cf0](https://github.com/loopingz/webda.io/commit/92d5cf071519a84ebfd5c271c31067058c21223c))
* **content-mapper:** preserve | undefined on optional property accessors ([6a537b4](https://github.com/loopingz/webda.io/commit/6a537b4c7c7a2432fd64bf41ee921ca3667bdc5e))
* **content-mapper:** resolve node_modules inherited ServiceParameters without .d suffix ([3d3e90d](https://github.com/loopingz/webda.io/commit/3d3e90da098e460af44bf94dbd6b42c25ab71759))

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.11...content-mapper-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** per-attribute opt-out of input HTML sanitization ([#1076](https://github.com/loopingz/webda.io/issues/1076)) ([3f43c45](https://github.com/loopingz/webda.io/commit/3f43c45d074f1a690860fc46253c179c11e5de3b))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Bug Fixes

* sqlite on Node 22, stable gcp module file, deterministic downloadTo test ([#1070](https://github.com/loopingz/webda.io/issues/1070)) ([d992918](https://github.com/loopingz/webda.io/commit/d992918039c3f7006c8c522ea250d70027a10f99))


### Performance Improvements

* cache compiler queries and git information, stop the file configuration watcher ([#1066](https://github.com/loopingz/webda.io/issues/1066)) ([93d432f](https://github.com/loopingz/webda.io/commit/93d432fc1e040a701433d53db560b8b6ff7e4c4c))

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.10...content-mapper-v4.0.0-beta.11) (2026-11-04)


### ⚠ BREAKING CHANGES

* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **compiler,models:** record delete policies on relations ([#982](https://github.com/loopingz/webda.io/issues/982)) ([7cd83af](https://github.com/loopingz/webda.io/commit/7cd83afd16fa5af6b6c5816bbb2f05257362bd89))
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **core:** validate symmetry of model relations and store routing ([#458](https://github.com/loopingz/webda.io/issues/458)) ([#905](https://github.com/loopingz/webda.io/issues/905)) ([3754359](https://github.com/loopingz/webda.io/commit/37543596ca25bbea2a2c1f83d0f438f047b884ec))
* **models:** add permission-aware polymorphic links ([#997](https://github.com/loopingz/webda.io/issues/997)) ([004562e](https://github.com/loopingz/webda.io/commit/004562e14b3bf47d61b29dcee5a430ae8082f4b5))
* **sealed:** offline decrypt-on-read, sealed-field query warning, escrow kid precondition, set size cap ([#1022](https://github.com/loopingz/webda.io/issues/1022)) ([5be9b53](https://github.com/loopingz/webda.io/commit/5be9b53aafacda210eda0163158273444d5c471a))
* **sql:** junction-attribute filters, composite references, ModelsMapped filling and the sealed @Index warning ([#1027](https://github.com/loopingz/webda.io/issues/1027)) ([b2cc2c8](https://github.com/loopingz/webda.io/commit/b2cc2c8876b40822e64eb0093aaeba0246197849)), closes [#1026](https://github.com/loopingz/webda.io/issues/1026)


### Bug Fixes

* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **sql:** relational store polish: review minors, @Index/@Unique, foreignKeysToJsonb, importFromJsonb ([#1023](https://github.com/loopingz/webda.io/issues/1023)) ([277555f](https://github.com/loopingz/webda.io/commit/277555fb450ef1e926cd4ace68be8cab72d116f3))

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.9...content-mapper-v4.0.0-beta.10) (2026-10-22)


### ⚠ BREAKING CHANGES

* **core:** instance actions declaring non-context parameters now receive them instead of the operation context. Take the context with a context-typed parameter or useContext().

### Features

* **auth:** track MFA verification time and enforce step-up freshness (maxMfaAge) ([#963](https://github.com/loopingz/webda.io/issues/963)) ([86cda56](https://github.com/loopingz/webda.io/commit/86cda56d06e3812c3e80a34d2b93488b2254a934))
* **binary:** attach direct uploads on verified client completion ([#944](https://github.com/loopingz/webda.io/issues/944)) ([736942e](https://github.com/loopingz/webda.io/commit/736942eb194f66924ceeaefd14d8515c2d0b84d7))
* **core:** model actions receive their typed parameters ([#946](https://github.com/loopingz/webda.io/issues/946), phase 1) ([#955](https://github.com/loopingz/webda.io/issues/955)) ([7e8eebd](https://github.com/loopingz/webda.io/commit/7e8eebd47af7748936272c43869152bf1716b485))
* end-to-end encrypted model fields (SealedField, UserKeys, @webda/sealed-client) ([#941](https://github.com/loopingz/webda.io/issues/941)) ([fbc5bd2](https://github.com/loopingz/webda.io/commit/fbc5bd24b1f60c87c53c33f9d1650634834c894e))
* **sql-schema:** relational schema plan built from model metadata ([#937](https://github.com/loopingz/webda.io/issues/937)) ([6f50192](https://github.com/loopingz/webda.io/commit/6f5019210a7a3f84bddad061db931c31d98f4524))


### Bug Fixes

* **content-mapper:** list Events of an optional [WEBDA_EVENTS]? member under strict ([#978](https://github.com/loopingz/webda.io/issues/978)) ([c303962](https://github.com/loopingz/webda.io/commit/c30396298c8545f9c1ff5d8c4839191afbd7609f))
* **content-mapper:** record relation aliases, the ModelRelated attribute and [@enum](https://github.com/enum) values ([#940](https://github.com/loopingz/webda.io/issues/940)) ([6e7e701](https://github.com/loopingz/webda.io/commit/6e7e7018343671a1e4a11de0b447bb4a959a997b))

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.8...content-mapper-v4.0.0-beta.9) (2026-10-15)


### Features

* **auth:** add model-scoped MFA with typed behavior configuration ([#888](https://github.com/loopingz/webda.io/issues/888)) ([ee068e8](https://github.com/loopingz/webda.io/commit/ee068e879ba3b49ccfcd103c3cbb9b72a9a9a9e5))

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.7...content-mapper-v4.0.0-beta.8) (2026-10-14)


### ⚠ BREAKING CHANGES

* the unused store parameters modelAliases, defaultModel and forceModel are removed; use @WebdaAlias for renamed models. The runtime MigrationStore is removed: use webda migrate.

### Features

* **sdk:** typed frontend SDK over REST, GraphQL, gRPC and offline ([#850](https://github.com/loopingz/webda.io/issues/850)) ([#885](https://github.com/loopingz/webda.io/issues/885)) ([4d68a6a](https://github.com/loopingz/webda.io/commit/4d68a6ade4e5a12c3a836979dd04f5184b172b72))
* transparent Webda 3 → 4 data upgrade — legacy types, store migrations (core) ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#890](https://github.com/loopingz/webda.io/issues/890)) ([01d4efb](https://github.com/loopingz/webda.io/commit/01d4efb22e676111318ee28fdc748575e0c85f33))

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.6...content-mapper-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* GraphQL now exposes every non-CRUD operation by default (opt out with exposeOperations: []); titled nested input types are renamed <title>Input; the Object scalar no longer JSON-parses string variables; duplicate GraphQL type/field names are startup errors; operations declaring grpc.streaming: "client" | "bidi" now receive an async iterable of messages instead of a collected array.

### Features

* **core:** config encrypt encrypts every secret field, --check fails on unencrypted secrets ([#854](https://github.com/loopingz/webda.io/issues/854)) ([8926a02](https://github.com/loopingz/webda.io/commit/8926a024a527b4f5271cfa2b1e8a4e4535167620))
* **core:** pki configuration encrypter and default encrypter ([#851](https://github.com/loopingz/webda.io/issues/851)) ([8777e06](https://github.com/loopingz/webda.io/commit/8777e063e1f4ef580cb21b447e63ff6e1d7e973c))
* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))
* streaming operations on gRPC, WebSocket and GraphQL ([#829](https://github.com/loopingz/webda.io/issues/829)) ([e67bfea](https://github.com/loopingz/webda.io/commit/e67bfea1984e32ad7172e486602cb532369e62f5))


### Bug Fixes

* support Windows paths when loading and building modules ([#827](https://github.com/loopingz/webda.io/issues/827)) ([0d88747](https://github.com/loopingz/webda.io/commit/0d8874761196fcf09ac72bf9dc5bb31f8cfb87e1))

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.5...content-mapper-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.4...content-mapper-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-beta.1...content-mapper-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))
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
* the `@webda/schema` package is removed, along with its `webda-schema-generator` CLI. Schema generation lives in `@webda/content-mapper` and is driven by `@webda/compiler`; nothing in the repo imported `@webda/schema` any more after the previous commit.
* **compiler:** model relations are now `type: "string"` in Input, Output and Stored schemas instead of an object with no properties, and six services gain the `type` property they inherit from ServiceParameters. Anything generated from these schemas — API validation, client types — changes with them.

### Features

* add @webda/create (npm create [@webda](https://github.com/webda)) with agent guidance ([#799](https://github.com/loopingz/webda.io/issues/799)) ([e29822a](https://github.com/loopingz/webda.io/commit/e29822a82bca2c58043238001c5c817db91af817))
* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **compiler:** optional TypeScript 7 schema backend, off by default ([b58e72c](https://github.com/loopingz/webda.io/commit/b58e72c7f7dc96d21e0fa7368a8b29fddaf4dab3))
* **content-mapper:** close generator parity with the TypeScript 6 transforms ([807688c](https://github.com/loopingz/webda.io/commit/807688c9673e61dc360eba71e4d0ffb176ab860a))
* **content-mapper:** emit-parity oracle for stage 9; drop loadParameters default ([1a32862](https://github.com/loopingz/webda.io/commit/1a328622ece9edb13502fa345cce84cc44924a22))
* **content-mapper:** generate the whole webda.module.json on TypeScript 7.1 ([1996b85](https://github.com/loopingz/webda.io/commit/1996b8566fd301f53718fd25f446d0c8b0a718fe))
* **content-mapper:** model schemas, every divergence now proven ([4f9cc60](https://github.com/loopingz/webda.io/commit/4f9cc6009b64ce029961da4c16711070a04ed15d))
* **content-mapper:** port model structural metadata, verified byte-for-byte ([234c4b4](https://github.com/loopingz/webda.io/commit/234c4b49327896e788f563e6fd0dda300a545cb1))
* **content-mapper:** port Reflection and Relations, verified byte-for-byte ([69c4bb3](https://github.com/loopingz/webda.io/commit/69c4bb3c1c03ba89fc6efb686ddef55d0fdad905))
* **content-mapper:** port the behaviours transform ([04e8559](https://github.com/loopingz/webda.io/commit/04e855940e8553916073f868780bf79692774314))
* **content-mapper:** port the WebdaQL validator ([4ee7137](https://github.com/loopingz/webda.io/commit/4ee7137e32c17abd01638d801c0065c367accfb9))
* **content-mapper:** port Webda object discovery, verified byte-for-byte ([ce63d08](https://github.com/loopingz/webda.io/commit/ce63d080249f23fc2907b08d1119b6b538da38fa))
* **content-mapper:** report duplicate Webda names instead of keeping the last silently ([9bb1818](https://github.com/loopingz/webda.io/commit/9bb18189d67a4e86cafa163db3b22e9c2bd0a265))
* **content-mapper:** schema converter, service parameters identical ([4b88c7b](https://github.com/loopingz/webda.io/commit/4b88c7be979f99d7c39de43e1af96951c849b33c))
* **content-mapper:** top-level schemas, all three groups identical ([074af29](https://github.com/loopingz/webda.io/commit/074af29fd5be5ffe54068a380487f2affe7a1166))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* **content-mapper:** validate the schema port across the monorepo ([ccff4a5](https://github.com/loopingz/webda.io/commit/ccff4a54d09f0fac16b75ce758fc8b2544aae23b))
* **ql:** bind ? and :name query parameters ([#788](https://github.com/loopingz/webda.io/issues/788)) ([4a8647b](https://github.com/loopingz/webda.io/commit/4a8647bb9e8e7eedb1aeadf5e5bc77749437b440))
* **ql:** support IS NULL and IS NOT NULL ([553d143](https://github.com/loopingz/webda.io/commit/553d143b8513c309ca93f9b071b4029ca2649f5f))
* **schema:** out-of-process schema worker, 22 of 29 schemas identical ([d983846](https://github.com/loopingz/webda.io/commit/d983846b33272eea34f1415e1e3ebc66bd4d8135))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **content-mapper:** close the initialiser and constructor-argument gaps ([447e566](https://github.com/loopingz/webda.io/commit/447e5660d8b0f93a9527738965290217ba571cac))
* **content-mapper:** drop the @webda/compiler devDependency cycle ([#802](https://github.com/loopingz/webda.io/issues/802)) ([8af66d6](https://github.com/loopingz/webda.io/commit/8af66d64cde2d6b611eb9d71627f3d61772e8de1))
* **content-mapper:** follow the model base chain through the checker ([fd84a26](https://github.com/loopingz/webda.io/commit/fd84a26cc464a6fa2a7371564549a743f124302f))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Miscellaneous Chores

* delete @webda/schema ([1fbd1a4](https://github.com/loopingz/webda.io/commit/1fbd1a4343cb24be639e35c776129e8fec78e379))

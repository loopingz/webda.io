# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/models-v4.0.0-rc.2...models-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** keys set to undefined were ignored, they have to be left out.
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **runtime:** the model must implement `canInvite()` and hide the pending invitations with `@serverOnly`. The pending invitations of version 3 must be sent again.
* **core,models:** an application whose persistence file cannot be read no longer starts, and the file is left as it is.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** add getOrNull() to references and links ([#1267](https://github.com/loopingz/webda.io/issues/1267)) ([feeb53d](https://github.com/loopingz/webda.io/commit/feeb53dccc01b4a888aa45c9d59437315e68e1e7)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** load the links of a model with a typed hydrate option ([#1388](https://github.com/loopingz/webda.io/issues/1388)) ([50588b9](https://github.com/loopingz/webda.io/commit/50588b9c8c9866cd498f5f13a0173c6f4fc94149))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,models:** refuse ambiguous primary keys and unreadable persistence files ([#1359](https://github.com/loopingz/webda.io/issues/1359)) ([c93c737](https://github.com/loopingz/webda.io/commit/c93c737a4089b8d1bd6e7ec1c83e2139d17b1f2b))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** copy the key of a link in a ModelsMapped item ([#1411](https://github.com/loopingz/webda.io/issues/1411)) ([2040078](https://github.com/loopingz/webda.io/commit/2040078c95ea033f9ec1fc316c2d6e40a2a70a73))
* **core:** dry run, parameters, configuration, mapper and operations behave the same in every path ([#1417](https://github.com/loopingz/webda.io/issues/1417)) ([570e567](https://github.com/loopingz/webda.io/commit/570e567b675a2aed2536b48ff0a7fce9330bd985))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** send the DTO of a model wherever it is in a result ([7d0c536](https://github.com/loopingz/webda.io/commit/7d0c536d7d01b5f98c8e5a0f6051d6fec7f1a039))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,models:** sort Firestore queries as the store contract says, without a skip ([#1432](https://github.com/loopingz/webda.io/issues/1432)) ([5213260](https://github.com/loopingz/webda.io/commit/52132605cd9f24ca731e3ffc4609a23406019404))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **models,core,content-mapper:** constructors, relations and toDTO without a cast, private attributes server-only ([#1433](https://github.com/loopingz/webda.io/issues/1433)) ([76aa1a8](https://github.com/loopingz/webda.io/commit/76aa1a89defac8e283f940bf0a3d951c04b5c1bb))
* **models,core:** let correct application code compile without a cast ([#1419](https://github.com/loopingz/webda.io/issues/1419)) ([d51cda5](https://github.com/loopingz/webda.io/commit/d51cda5f21c217bb5afae2ef3e9146e8e8830f99))
* **models:** accept the key of the linked object in the items of a list of links ([#1403](https://github.com/loopingz/webda.io/issues/1403)) ([6a3e791](https://github.com/loopingz/webda.io/commit/6a3e791f0c235cd9f2011d53c4ce58335a13ced9)), refs [#1110](https://github.com/loopingz/webda.io/issues/1110)
* **models:** convert a model to its public form whatever its toDTO() returns ([24aba17](https://github.com/loopingz/webda.io/commit/24aba17a0c65f788b48e95657af6200cb04f821f))
* **models:** convert nested models at any depth, whatever the stack of the platform ([d4a65bd](https://github.com/loopingz/webda.io/commit/d4a65bd2078112959f325cf35fe0bb212ccc0720))
* **models:** keep the critical values out of what the patch events show ([#1393](https://github.com/loopingz/webda.io/issues/1393)) ([a14fad5](https://github.com/loopingz/webda.io/commit/a14fad5ddf62baac5f23cd7bef1db9e0763cdb52))
* **models:** remove server-only values stored under a dotted key ([#1293](https://github.com/loopingz/webda.io/issues/1293)) ([ade5825](https://github.com/loopingz/webda.io/commit/ade5825420de044444a048d4a7c7717d08d7e114))
* **models:** remove the server-only attributes of circular models in a linear time ([c413536](https://github.com/loopingz/webda.io/commit/c41353631a3a0df4e29c4a70224e34b797bedcdf))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **runtime:** give an invitation to who proved the address, and repair the runtime services ([#1351](https://github.com/loopingz/webda.io/issues/1351)) ([66dd511](https://github.com/loopingz/webda.io/commit/66dd5116770e4a471586371516405593b017fab5))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/models-v4.0.0-rc.1...models-v4.0.0-rc.2) (2026-12-12)


### Features

* **core:** apply relation delete policies with RelationIntegrity ([#1131](https://github.com/loopingz/webda.io/issues/1131)) ([7769898](https://github.com/loopingz/webda.io/commit/776989885c8ec9be7d24805d853db088b109de21)), closes [#1111](https://github.com/loopingz/webda.io/issues/1111)


### Bug Fixes

* **models:** allow this.patch() on declared fields inside subclass methods ([f602289](https://github.com/loopingz/webda.io/commit/f602289138c82a4ce3b998f4a64d9a3be8786911))
* **models:** call iterator.return() on early exit in EventRepository.iterate ([#1214](https://github.com/loopingz/webda.io/issues/1214)) ([fc39ddb](https://github.com/loopingz/webda.io/commit/fc39ddbb01d294def549c117f945ed7e37227a6e))
* **models:** cast data to InstanceType&lt;T&gt; in MemoryRepository.update ([18b5678](https://github.com/loopingz/webda.io/commit/18b5678b785787455eae7e808d49ac97c72008e5))
* **models:** detect duplicate unregistered model classes in useRepository ([fbbb4c2](https://github.com/loopingz/webda.io/commit/fbbb4c2e17dda6382ecc0203caa56f18486d0ca0))
* **models:** emit the patched object in the Patched event ([#1132](https://github.com/loopingz/webda.io/issues/1132)) ([890d231](https://github.com/loopingz/webda.io/commit/890d231447f9994345b4f9e700dc80f326308a0a)), closes [#1112](https://github.com/loopingz/webda.io/issues/1112)
* **models:** hydrate plain data in MemoryRepository.update ([#1200](https://github.com/loopingz/webda.io/issues/1200)) ([0a9b91e](https://github.com/loopingz/webda.io/commit/0a9b91ebcadd5743291ae4dfa5c72689224f571b))
* **models:** name async generator in event.spec.ts for eslint func-names ([f177db4](https://github.com/loopingz/webda.io/commit/f177db4e3c12753db089ff7834040f777d68f4f2))
* **models:** normalize primary key in ModelRef.update ([#1199](https://github.com/loopingz/webda.io/issues/1199)) ([f49708d](https://github.com/loopingz/webda.io/commit/f49708d7954a9f81d6bf2b08940e00ff7316b475))
* **models:** pass undefined to iterator.return for TS2554 ([0bb5274](https://github.com/loopingz/webda.io/commit/0bb527444085923417ac4d46a8581a16998948c5))
* **models:** remove unused SelfJSONed import ([6efdd20](https://github.com/loopingz/webda.io/commit/6efdd20a441222ac3f1f1ff00bcfb096811c64ee))
* **models:** return all sorted results when ORDER BY has no LIMIT ([9d887ac](https://github.com/loopingz/webda.io/commit/9d887ac2d8a0e9ec0a4777fcd29d148cecbc404b))
* **models:** warn on unregistered ancestor fallback instead of throwing on name collision ([641b7d1](https://github.com/loopingz/webda.io/commit/641b7d1d6ea04f15197b8ff0c2793c7dc526028e))
* **models:** Webda 3 CoreModel rows belong to any table root ([5774263](https://github.com/loopingz/webda.io/commit/577426378332804e5fbf66cc0d3409c55230aa01))
* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))


### Performance Improvements

* **models,fs:** optimize MemoryRepository queries and FileQueue message picking ([#1096](https://github.com/loopingz/webda.io/issues/1096)) ([8d7aee5](https://github.com/loopingz/webda.io/commit/8d7aee548741b63cb6b8bf4e45bdd6d7a1975fe8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.14...models-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.13...models-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.12...models-v4.0.0-beta.13) (2026-11-04)


### Features

* **compiler,models:** record delete policies on relations ([#982](https://github.com/loopingz/webda.io/issues/982)) ([7cd83af](https://github.com/loopingz/webda.io/commit/7cd83afd16fa5af6b6c5816bbb2f05257362bd89))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **models:** add permission-aware polymorphic links ([#997](https://github.com/loopingz/webda.io/issues/997)) ([004562e](https://github.com/loopingz/webda.io/commit/004562e14b3bf47d61b29dcee5a430ae8082f4b5))
* read and migrate Webda 3 types in the MongoDB and DynamoDB stores ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#964](https://github.com/loopingz/webda.io/issues/964)) ([a644d5c](https://github.com/loopingz/webda.io/commit/a644d5c703855869e6d16e55ffb8c3caaadc6c5b))


### Bug Fixes

* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.12
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.11...models-v4.0.0-beta.12) (2026-10-22)


### ⚠ BREAKING CHANGES

* **core:** instance canAct overrides must match canAct(context: CanActContext, action: string).
* **utils:** @webda/tsc-esm is no longer published. Import its types and helpers from @webda/utils, and createClassDecorator, createPropertyDecorator and createMethodDecorator from @webda/decorators.

### Features

* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))


### Bug Fixes

* **content-mapper:** list Events of an optional [WEBDA_EVENTS]? member under strict ([#978](https://github.com/loopingz/webda.io/issues/978)) ([c303962](https://github.com/loopingz/webda.io/commit/c30396298c8545f9c1ff5d8c4839191afbd7609f))
* **core:** body cannot override path params ([#947](https://github.com/loopingz/webda.io/issues/947)); feat(models)!: typed instance canAct ([#948](https://github.com/loopingz/webda.io/issues/948)) ([30d534b](https://github.com/loopingz/webda.io/commit/30d534bddb85ae60389209dbfe465b8a27ed71f6))


### Performance Improvements

* **models:** index MemoryStore storage by stored type ([#977](https://github.com/loopingz/webda.io/issues/977)) ([d4f2ddb](https://github.com/loopingz/webda.io/commit/d4f2ddb5827759ef216bd24fe62a4ebefdfcd0e2)), closes [#922](https://github.com/loopingz/webda.io/issues/922)


### Code Refactoring

* **utils:** merge @webda/tsc-esm into @webda/utils and remove it ([#942](https://github.com/loopingz/webda.io/issues/942)) ([efcf87c](https://github.com/loopingz/webda.io/commit/efcf87c5adb1b697c4cf433545efb09a51459837))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.11

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.10...models-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.9...models-v4.0.0-beta.10) (2026-10-15)


### Features

* **core:** add slow query logger for WebdaQL ([#244](https://github.com/loopingz/webda.io/issues/244)) ([#903](https://github.com/loopingz/webda.io/issues/903)) ([827781d](https://github.com/loopingz/webda.io/commit/827781d30c843e9e0871416f780730eb8ae0ca5d))
* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/utils bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.8...models-v4.0.0-beta.9) (2026-10-14)


### ⚠ BREAKING CHANGES

* the unused store parameters modelAliases, defaultModel and forceModel are removed; use @WebdaAlias for renamed models. The runtime MigrationStore is removed: use webda migrate.

### Features

* **ql:** add NOW() time function with duration offset ([#856](https://github.com/loopingz/webda.io/issues/856)) ([#886](https://github.com/loopingz/webda.io/issues/886)) ([653ecd0](https://github.com/loopingz/webda.io/commit/653ecd05327a02c828cae9c7cac02b34af251f67))
* **ql:** implement WebdaQL code completion and blog-system search ([#685](https://github.com/loopingz/webda.io/issues/685)) ([#894](https://github.com/loopingz/webda.io/issues/894)) ([b89a8ea](https://github.com/loopingz/webda.io/commit/b89a8ea30a5b436f3152b557e8e51b89340c7623))
* transparent Webda 3 → 4 data upgrade — legacy types, store migrations (core) ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#890](https://github.com/loopingz/webda.io/issues/890)) ([01d4efb](https://github.com/loopingz/webda.io/commit/01d4efb22e676111318ee28fdc748575e0c85f33))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.7...models-v4.0.0-beta.8) (2026-10-12)


### Features

* **models:** accept JSON filters in query and iterate ([#883](https://github.com/loopingz/webda.io/issues/883)) ([073ff90](https://github.com/loopingz/webda.io/commit/073ff90993c526023f92eadddc38582a3e58ccfb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
    * @webda/tsc-esm bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.6...models-v4.0.0-beta.7) (2026-10-11)


### Bug Fixes

* **postgres:** bind collection items, quote S3 Content-Disposition ([#670](https://github.com/loopingz/webda.io/issues/670)) ([#861](https://github.com/loopingz/webda.io/issues/861)) ([a5a5068](https://github.com/loopingz/webda.io/commit/a5a5068bb435bda82e918c1f26da6f2cc619fe47))
* publish webda.module.json with debug, models, cloudevents and compiler ([#849](https://github.com/loopingz/webda.io/issues/849)) ([db9e967](https://github.com/loopingz/webda.io/commit/db9e967c2da4dc5d2e116a2a6d62c9cb46853fac))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7
    * @webda/tsc-esm bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/utils bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.5...models-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))
* store-agnostic aggregations (Model.aggregate, SELECT … GROUP BY) ([#820](https://github.com/loopingz/webda.io/issues/820)) ([9eca947](https://github.com/loopingz/webda.io/commit/9eca947fdd0cbf456690cb61c9a30c66c22be1ad))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6
    * @webda/tsc-esm bumped to 4.0.0-beta.6
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.4...models-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5
    * @webda/tsc-esm bumped to 4.0.0-beta.5
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.3...models-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* add @webda/create (npm create [@webda](https://github.com/webda)) with agent guidance ([#799](https://github.com/loopingz/webda.io/issues/799)) ([e29822a](https://github.com/loopingz/webda.io/commit/e29822a82bca2c58043238001c5c817db91af817))
* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))
* deployers as commands (deployment units, CloudFormation/Lambda, daemonless OCI images) ([#796](https://github.com/loopingz/webda.io/issues/796)) ([2539cc9](https://github.com/loopingz/webda.io/commit/2539cc991c29e65a76659a379d72ce7a51ebb1e7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/serialize bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4
  * peerDependencies
    * @webda/utils bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/models-v4.0.0-beta.1...models-v4.0.0-beta.3) (2026-10-05)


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

* add AbstractRepository and Store2Repository concept ([241595d](https://github.com/loopingz/webda.io/commit/241595d42e41590b582f7ee2ac6340f3b767750b))
* add dirty Mixin system ([acf39c5](https://github.com/loopingz/webda.io/commit/acf39c50a2375f922b6c9117ee17b5bd356e4fcd))
* add event repository ([c9106ec](https://github.com/loopingz/webda.io/commit/c9106ece6cd96a9a5f036a7c097c394569ec617f))
* add EventRepository ([52cc09c](https://github.com/loopingz/webda.io/commit/52cc09cd4ac4f456fe06baf7ebacdcaaaa0e0d83))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add metadata plugins ([ffcd62c](https://github.com/loopingz/webda.io/commit/ffcd62caf2990e958682319166a684823609637e))
* add more types ([ab7a7c5](https://github.com/loopingz/webda.io/commit/ab7a7c5da3837fe620aa5befbb712d755baa480a))
* add new models module ([5ce4d89](https://github.com/loopingz/webda.io/commit/5ce4d89771f264439563b68be65602aa70cdf67a))
* add property paths modification ([6e23c2c](https://github.com/loopingz/webda.io/commit/6e23c2c8914cd9757aed53679a4cf3348b050e45))
* add Settable ([ca1e68a](https://github.com/loopingz/webda.io/commit/ca1e68a2e6a9295a235ca2def3947b6c85b6b10d))
* add WebdaQL as peer dependencies and implement query/iterate ([fbf3414](https://github.com/loopingz/webda.io/commit/fbf3414e94f6a01956d7abcf02e94ecb6f87c112))
* allow uid and pk on repository ([9f17f55](https://github.com/loopingz/webda.io/commit/9f17f5521d16b178dfc5aed144502ec929d7a700))
* blog-system Binary/Binaries demo + e2e suite, with framework fixes ([#771](https://github.com/loopingz/webda.io/issues/771)) ([fe7e187](https://github.com/loopingz/webda.io/commit/fe7e18786744134fb29447a9f139689abbbd4950))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* dirty deep detector ([910faf6](https://github.com/loopingz/webda.io/commit/910faf625288abdc2db38719101b58baf8a9096f))
* ensure operation schemas are exported ([301ad65](https://github.com/loopingz/webda.io/commit/301ad6540e490612450ea3b8096285b3063a830d))
* ensure we use UID and reserve UUID for @webda/core ([da289ff](https://github.com/loopingz/webda.io/commit/da289ff94b775c14e7f5b32caf4213692871245a))
* improve caching module ([08b2db5](https://github.com/loopingz/webda.io/commit/08b2db5d96cc4553d5ff2919cbf00287192b4ff6))
* **mock:** add @webda/mock — coherent mock-data generation for models ([#761](https://github.com/loopingz/webda.io/issues/761)) ([c15a9b1](https://github.com/loopingz/webda.io/commit/c15a9b1b301ff42d99eac61affde6874dd78a0e4))
* model Behaviors v1 ([#765](https://github.com/loopingz/webda.io/issues/765)) ([5053245](https://github.com/loopingz/webda.io/commit/5053245440a60318f06fb9aecacf8113c31262a8))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* operation return values, HttpServer routing, and models fixes ([#754](https://github.com/loopingz/webda.io/issues/754)) ([0779301](https://github.com/loopingz/webda.io/commit/0779301fbcf066dcac1362396842b9aae65b6e59))
* **ql:** bind ? and :name query parameters ([#788](https://github.com/loopingz/webda.io/issues/788)) ([4a8647b](https://github.com/loopingz/webda.io/commit/4a8647bb9e8e7eedb1aeadf5e5bc77749437b440))
* Repository typed events, consumer migration + API positioning (PR 2+3 of 3) ([#777](https://github.com/loopingz/webda.io/issues/777)) ([70b0a75](https://github.com/loopingz/webda.io/commit/70b0a755fbeb430297cc161777a41acc2f8db14b))
* update OneToMany ([c0a2fb3](https://github.com/loopingz/webda.io/commit/c0a2fb3af27a969f81aa02eec80ba39358354f54))
* update watchers on service parameter on update ([f3417d7](https://github.com/loopingz/webda.io/commit/f3417d7004babaa6718012a68383bf19301a85fa))
* use symbols for relations ([8e3e0d0](https://github.com/loopingz/webda.io/commit/8e3e0d0ea6df92692b24e5134409e54b1bc55e50))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))


### Bug Fixes

* add index.ts for @webda/models ([a2ed938](https://github.com/loopingz/webda.io/commit/a2ed938e67beb841fa2a7e1a95b85f9d901bb374))
* auto generated uuid ([25a7a28](https://github.com/loopingz/webda.io/commit/25a7a2849ae381e4e7538a1d5b14b5e9d3397ffe))
* back to 100% cov for models ([bae0122](https://github.com/loopingz/webda.io/commit/bae0122b6d151866b19f54dde8749e7c09146d22))
* clean up models ([96c27f0](https://github.com/loopingz/webda.io/commit/96c27f0207823c429d3f7e7bcc99bd71665b7917))
* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* **core:** make audit read operations opt-in and record the saved key on Create ([f1b25f5](https://github.com/loopingz/webda.io/commit/f1b25f571e58ddf514c2ff0b2b67cdd347e52ec0))
* enforce strict mode on @webda/models ([8a6f2c4](https://github.com/loopingz/webda.io/commit/8a6f2c40244c76829d0f277e05400a4b56792029))
* generate Stored schema ([1cd57eb](https://github.com/loopingz/webda.io/commit/1cd57eba922eb3559d02203fb51ecad52e0687d2))
* **models:** filter query results by class to stop subclass leakage ([#770](https://github.com/loopingz/webda.io/issues/770)) ([a58056d](https://github.com/loopingz/webda.io/commit/a58056dfcd970e276c79a152e00e31dc6f546dd7))
* **models:** use the generated primary key when creating without one ([bb1baf0](https://github.com/loopingz/webda.io/commit/bb1baf08f899c8082d68802aab622bb1f96f1e6d))
* move @webda/decorators to strict mode ([532da54](https://github.com/loopingz/webda.io/commit/532da54a2562b1663f404aa3fdf2bf010912b79f))
* post-migration follow-ups (store create uuid, LambdaServer stage, drop workarounds) ([#784](https://github.com/loopingz/webda.io/issues/784)) ([7eead4d](https://github.com/loopingz/webda.io/commit/7eead4d71152c19abaa834817b8bf4a7f89818d1))
* **serialize:** stop persisting OneToMany helpers ([04f3b27](https://github.com/loopingz/webda.io/commit/04f3b2733859c83822253ed036c9447c42008ae9))
* **stores:** escape WebdaQL string values and handle TRUE/FALSE in query translators ([d02f0a2](https://github.com/loopingz/webda.io/commit/d02f0a2307ba8f32ec5d16bb1e214f32aa68dd06))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))
* unit tests ([1d54f9b](https://github.com/loopingz/webda.io/commit/1d54f9b6d94d9c1cb91b8f114d0e728851e3493a))
* update Binary service ([282fcb1](https://github.com/loopingz/webda.io/commit/282fcb12d20428d1bca36b410ee78c6a6b6f2a80))
* update repository to use StorableClass ([f79fc19](https://github.com/loopingz/webda.io/commit/f79fc198bf176ca5baa224ad1c3aab83b5cf9144))
* use getPatch from DirtyState ([aae857e](https://github.com/loopingz/webda.io/commit/aae857e2c0572f38f1b48e0b2999f6001c3dc738))
* use symbols for webda configuration ([a89f640](https://github.com/loopingz/webda.io/commit/a89f64087248c8cae766dd24e92c7b7f176bef98))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/serialize bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3
    * @webda/tsc-esm bumped to 4.0.0-beta.3
  * peerDependencies
    * @webda/ql bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3

# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-rc.2...utils-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core,debug:** in YAML, the real secret replaces the encrypted text that the service used: the sessions end, and what was encrypted with the former text needs it. `webda package --config-only` needs `-o <file>` outside a terminal.
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **core:** declare the package of each service in `dependencies`, and package the applications again. Two packages with the same type stop the start and the build.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **cloudevents:** set `bearerToken`, `requireAuthentication`, `allowedUsers` or `allowAnonymous: true` on the receiver, and override `getSinkPolicy()` for an `http` or an internal sink.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **cloudevents:** authenticate senders, isolate subscriptions and bound their filters ([#1321](https://github.com/loopingz/webda.io/issues/1321)) ([a6ee1e8](https://github.com/loopingz/webda.io/commit/a6ee1e855d644e8bf8e311564d289d42aff5d4d2))
* **core,debug:** mask the secrets, decrypt the YAML ones and debug on this machine only ([#1381](https://github.com/loopingz/webda.io/issues/1381)) ([c58ea93](https://github.com/loopingz/webda.io/commit/c58ea936eb4c034d8d883f7144534b5830e0029a))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** accept behavior attributes whose name does not start with a letter ([#1270](https://github.com/loopingz/webda.io/issues/1270)) ([d4d3cc7](https://github.com/loopingz/webda.io/commit/d4d3cc79dfd3043eb564bc8efab76c6b4d6a8a8a)), refs [#1254](https://github.com/loopingz/webda.io/issues/1254)
* **core:** load only the modules of the declared dependencies ([#1336](https://github.com/loopingz/webda.io/issues/1336)) ([2b04bec](https://github.com/loopingz/webda.io/commit/2b04bec7ca38be02b3a2bf16c107b0ef3fc45797))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **utils,hawk,core,aws,gcp:** bound pattern matching, endpoints, password length and protected list items ([#1436](https://github.com/loopingz/webda.io/issues/1436)) ([bc70331](https://github.com/loopingz/webda.io/commit/bc70331a125e021f0fc44cd5ba56282468faba1b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-rc.1...utils-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **utils,mcp:** resolve the browser entry and declare @webda/utils at runtime ([#1086](https://github.com/loopingz/webda.io/issues/1086)) ([8d10d46](https://github.com/loopingz/webda.io/commit/8d10d46900d0d709a1164520555574d50c3b03c6))
* **utils:** resolve WaitFor when callback returns true ([7fc5bf7](https://github.com/loopingz/webda.io/commit/7fc5bf7768f8adfb103590afb00f5075e98cdbe4))
* **utils:** support spaces and reject invalid tokens in Duration ([b924323](https://github.com/loopingz/webda.io/commit/b924323ddf1a84267ccdc17d5ff4d4d7a679237c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.13...utils-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.12...utils-v4.0.0-beta.13) (2026-11-10)


### ⚠ BREAKING CHANGES

* **utils:** JSONC load and parse helpers now return plain data by default. Pass { edit: true } when comments and formatting must survive edits.

### Performance Improvements

* **utils:** make JSONC editing opt-in ([#1058](https://github.com/loopingz/webda.io/issues/1058)) ([8e03c9f](https://github.com/loopingz/webda.io/commit/8e03c9f1bc1cf4efaf724c0a7f407a7196a85c06))

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.11...utils-v4.0.0-beta.12) (2026-11-04)


### ⚠ BREAKING CHANGES

* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **azure:** add Azure services, Container Apps and Functions deployers ([#998](https://github.com/loopingz/webda.io/issues/998)) ([6c7b1aa](https://github.com/loopingz/webda.io/commit/6c7b1aa386b8930c125ce5c975e74ec0c21e686b))
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))


### Bug Fixes

* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-beta.6
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.10...utils-v4.0.0-beta.11) (2026-10-22)


### ⚠ BREAKING CHANGES

* Webda/Mailer moved to @webda/mailer
* **utils:** @webda/tsc-esm is no longer published. Import its types and helpers from @webda/utils, and createClassDecorator, createPropertyDecorator and createMethodDecorator from @webda/decorators.

### Features

* @webda/templates and @webda/mailer, keep only mailer contracts in core ([#58](https://github.com/loopingz/webda.io/issues/58)) ([#984](https://github.com/loopingz/webda.io/issues/984)) ([58e6ee6](https://github.com/loopingz/webda.io/commit/58e6ee6cddf42f58776d18a4c94fc2528846d6e2))


### Bug Fixes

* enable strict mode in utils and compiler ([#986](https://github.com/loopingz/webda.io/issues/986)) ([887e421](https://github.com/loopingz/webda.io/commit/887e421e273d70e5e22e41a920101d9a1f97eb0a))


### Code Refactoring

* **utils:** merge @webda/tsc-esm into @webda/utils and remove it ([#942](https://github.com/loopingz/webda.io/issues/942)) ([efcf87c](https://github.com/loopingz/webda.io/commit/efcf87c5adb1b697c4cf433545efb09a51459837))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.9...utils-v4.0.0-beta.10) (2026-10-15)


### Features

* **auth:** add model-scoped MFA with typed behavior configuration ([#888](https://github.com/loopingz/webda.io/issues/888)) ([ee068e8](https://github.com/loopingz/webda.io/commit/ee068e879ba3b49ccfcd103c3cbb9b72a9a9a9e5))
* **core:** URL-addressed getContent / putContent with Readable in and out ([#377](https://github.com/loopingz/webda.io/issues/377)) ([#904](https://github.com/loopingz/webda.io/issues/904)) ([2323103](https://github.com/loopingz/webda.io/commit/2323103b21e5c6b6d3dd31de0398302e9be4ea15))
* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))


### Bug Fixes

* **utils:** parse decimal and exponent numbers in JSONCParser ([#915](https://github.com/loopingz/webda.io/issues/915)) ([f6487b0](https://github.com/loopingz/webda.io/commit/f6487b0c3c5e822e285ad7a97bbf3b9f91b8fb81))

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.8...utils-v4.0.0-beta.9) (2026-10-14)


### Features

* **sdk:** typed frontend SDK over REST, GraphQL, gRPC and offline ([#850](https://github.com/loopingz/webda.io/issues/850)) ([#885](https://github.com/loopingz/webda.io/issues/885)) ([4d68a6a](https://github.com/loopingz/webda.io/commit/4d68a6ade4e5a12c3a836979dd04f5184b172b72))

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.7...utils-v4.0.0-beta.8) (2026-10-12)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.6...utils-v4.0.0-beta.7) (2026-10-11)


### Features

* **core:** config encrypt encrypts every secret field, --check fails on unencrypted secrets ([#854](https://github.com/loopingz/webda.io/issues/854)) ([8926a02](https://github.com/loopingz/webda.io/commit/8926a024a527b4f5271cfa2b1e8a4e4535167620))
* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))


### Bug Fixes

* support Windows paths when loading and building modules ([#827](https://github.com/loopingz/webda.io/issues/827)) ([0d88747](https://github.com/loopingz/webda.io/commit/0d8874761196fcf09ac72bf9dc5bb31f8cfb87e1))

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.5...utils-v4.0.0-beta.6) (2026-10-09)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.4...utils-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.3...utils-v4.0.0-beta.4) (2026-10-08)


### Features

* deployers as commands (deployment units, CloudFormation/Lambda, daemonless OCI images) ([#796](https://github.com/loopingz/webda.io/issues/796)) ([2539cc9](https://github.com/loopingz/webda.io/commit/2539cc991c29e65a76659a379d72ce7a51ebb1e7))

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-beta.1...utils-v4.0.0-beta.3) (2026-10-05)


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

### Features

* add a state machine utils ([16ff0ad](https://github.com/loopingz/webda.io/commit/16ff0adce591ed3b6f7d051318f64f06b7886ea6))
* add build hooks ([97016bc](https://github.com/loopingz/webda.io/commit/97016bcb9a7becfa87793fa6cc408784487e7e07))
* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add debounce and move freeze to dedicated file ([f754494](https://github.com/loopingz/webda.io/commit/f754494fba12e4e643c8f5b9d12e79a51ad98cd7))
* add error management in State ([aaa5e05](https://github.com/loopingz/webda.io/commit/aaa5e05806ad31d4b8e6e9d827de3b62a956da39))
* add filesize and duration helper classes ([b2dd2ad](https://github.com/loopingz/webda.io/commit/b2dd2adf338fd580a29481b0e913798227371f87))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add jsonc/yaml edit with comments ([dd137bc](https://github.com/loopingz/webda.io/commit/dd137bc83904c635634acef77cd1a39420fc4669))
* add jsoncparser with proxy ([2dd634e](https://github.com/loopingz/webda.io/commit/2dd634e0ac99f802686ff1da990aef28c866dd3a))
* add runWithCurrentDirectory hook ([5808760](https://github.com/loopingz/webda.io/commit/5808760aac06a37022756e55ecfad2d3118b5aeb))
* add sub property for the tracking ([2c49903](https://github.com/loopingz/webda.io/commit/2c4990310948905d47744dea4de683aed914d665))
* add ts-plugin and the track method ([a061a24](https://github.com/loopingz/webda.io/commit/a061a24b5a5ecde5a09a1ce94ab694142fc38644))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* create @webda/utils module ([7e70111](https://github.com/loopingz/webda.io/commit/7e701118d94751bd70123db9d7892a71b521ec59))
* ensure operation schemas are exported ([301ad65](https://github.com/loopingz/webda.io/commit/301ad6540e490612450ea3b8096285b3063a830d))
* improve caching module ([08b2db5](https://github.com/loopingz/webda.io/commit/08b2db5d96cc4553d5ff2919cbf00287192b4ff6))
* loadConfigurationFile methods ([f883164](https://github.com/loopingz/webda.io/commit/f8831647da93a2503f4062d8998d3b37aef1960a))
* move Dirty mechanism from @webda/models to @webda/utils ([12d1f02](https://github.com/loopingz/webda.io/commit/12d1f02ea64d1a102ebf9df275bfa33b2a7dee2a))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* operations system — decouple operations from transport ([#753](https://github.com/loopingz/webda.io/issues/753)) ([54f3151](https://github.com/loopingz/webda.io/commit/54f3151686b9115221790e90c3ee723fb0b8c873))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* getPath on DirtyState ([2dbc5d2](https://github.com/loopingz/webda.io/commit/2dbc5d2db8b4cf2d1ea64a5473beb0e7e3481939))
* serialize null value as it is valid json ([d9179dd](https://github.com/loopingz/webda.io/commit/d9179dd7fa452820270a7f5d174e55d9a6d522bc))
* state and method override ([90b7725](https://github.com/loopingz/webda.io/commit/90b7725bf62d95b456e1ab850ca08069efd4c40e))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))
* unit tests ([1d54f9b](https://github.com/loopingz/webda.io/commit/1d54f9b6d94d9c1cb91b8f114d0e728851e3493a))
* **utils:** settle CancelablePromise synchronously without touching this before super ([e91d2d2](https://github.com/loopingz/webda.io/commit/e91d2d2d714799387ac20fd80a2132275aab5627))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/test bumped to 4.0.0-beta.3

# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-rc.2...iam-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **iam:** the instances must share their Registry, and the requests are refused after 5 minutes without the store of the policies.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **oidc,iam,auth:** give a `namespace` to each trusted issuer, rename the principals in the attachments and the conditions, the `deny` rules first, and rewrite the `allowedSubjects` that matched a part of the subject.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **iam:** review the policies: a `deny` on an optional attribute refuses the calls without it, the values of different types never compare, and a policy with a bitwise operator does not load.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **core,offline,iam:** correct the unknown entries of `models`, after moving their objects from the default store. A markdown text over 262,144 characters is refused unless `maxMarkdownLength` is raised.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,offline,iam:** report silent misconfigurations, bound the parsing of markdown, and keep offline changes ([#1360](https://github.com/loopingz/webda.io/issues/1360)) ([ea45ea8](https://github.com/loopingz/webda.io/commit/ea45ea84b8e8d5e9e750676f029d6fea43231097))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** ask the operation authorizers for streamed input ([#1287](https://github.com/loopingz/webda.io/issues/1287)) ([86efadf](https://github.com/loopingz/webda.io/commit/86efadf992fa7957555a1bfe364f5611dc4386c5))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** resolve the context client IP through the trusted proxies ([#1245](https://github.com/loopingz/webda.io/issues/1245)) ([8d5a306](https://github.com/loopingz/webda.io/commit/8d5a306dcb1072e35c91d5869aad712ff2208134))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313)) ([6e2861c](https://github.com/loopingz/webda.io/commit/6e2861c6f6d6d8da0f5465589a30de11fd8ab43c))
* **iam:** apply a policy change on every instance within seconds ([#1371](https://github.com/loopingz/webda.io/issues/1371)) ([a6a6543](https://github.com/loopingz/webda.io/commit/a6a654347fe23ee698aefb622e0d2d2fbe17b79a))
* **iam:** fail closed on a condition that cannot be evaluated ([#1330](https://github.com/loopingz/webda.io/issues/1330)) ([f095491](https://github.com/loopingz/webda.io/commit/f09549186dc148a24a8acf053b21ca86372d1d59))
* **oidc,iam,auth:** bind an application principal to the issuer of its token ([#1342](https://github.com/loopingz/webda.io/issues/1342)) ([1419c1f](https://github.com/loopingz/webda.io/commit/1419c1f4005150792b293158595754415f130e1b))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-rc.1...iam-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.14...iam-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.13...iam-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.12...iam-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** Add a dry mode for Operations ([#767](https://github.com/loopingz/webda.io/issues/767)) ([#910](https://github.com/loopingz/webda.io/issues/910)) ([1f445d7](https://github.com/loopingz/webda.io/commit/1f445d76002d83f56cbca5ac11e808763f4d58f1))
* **core:** GlobalOperationContext and useSystem() for system operation calls ([#1003](https://github.com/loopingz/webda.io/issues/1003)) ([b5dc9ef](https://github.com/loopingz/webda.io/commit/b5dc9ef86ce6213c27e186867bdd4b7ba9c323df))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))


### Bug Fixes

* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.11...iam-v4.0.0-beta.12) (2026-10-22)


### Bug Fixes

* **content-mapper:** list Events of an optional [WEBDA_EVENTS]? member under strict ([#978](https://github.com/loopingz/webda.io/issues/978)) ([c303962](https://github.com/loopingz/webda.io/commit/c30396298c8545f9c1ff5d8c4839191afbd7609f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.10...iam-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.9...iam-v4.0.0-beta.10) (2026-10-15)


### Features

* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))
* **oidc:** @webda/oidc workload identity and trust between applications ([#832](https://github.com/loopingz/webda.io/issues/832)) ([#896](https://github.com/loopingz/webda.io/issues/896)) ([51719bf](https://github.com/loopingz/webda.io/commit/51719bf07b9abcc798c9191c385c4e11365561d4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.8...iam-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.7...iam-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-beta.6...iam-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* **iam:** canCallOperation() from @webda/core now returns Promise<boolean> so awaited operation authorizers can run. Callers must await it: a non-awaited Promise is truthy and would allow every operation.

### Features

* **iam:** IAM policies for operations, evaluated with Casbin ([#830](https://github.com/loopingz/webda.io/issues/830)) ([32a84db](https://github.com/loopingz/webda.io/commit/32a84dbbe7b534ecba557fff4c4b6e3ea172ea9b))
* model Behaviors v1 ([#765](https://github.com/loopingz/webda.io/issues/765)) ([5053245](https://github.com/loopingz/webda.io/commit/5053245440a60318f06fb9aecacf8113c31262a8))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

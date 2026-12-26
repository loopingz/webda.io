# Changelog

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.1 to ^3.1.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.2 to ^3.2.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.0 to ^3.2.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.1 to ^3.2.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.2 to ^3.3.0
    * @webda/workout bumped from ^3.0.2 to ^3.0.3
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.5 to ^1.0.6

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.3.0 to ^3.4.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.5.0 to ^3.6.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.7.0 to ^3.8.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.8.0 to ^3.8.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.0 to ^3.9.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.10.0 to ^3.11.0
    * @webda/workout bumped from ^3.1.0 to ^3.1.1
  * devDependencies
    * @webda/tsc-esm bumped from ^1.1.0 to ^1.1.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.12.0 to ^3.13.0
    * @webda/workout bumped from ^3.1.2 to ^3.1.3
  * devDependencies
    * @webda/tsc-esm bumped from ^1.2.0 to ^1.3.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.0 to ^3.13.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.1 to ^3.13.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.0 to ^3.15.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.1 to ^3.16.0

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/async-v4.0.0-rc.2...async-v4.0.0-rc.3) (2026-12-26)


### ⚠ BREAKING CHANGES

* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** keep the application's own operations in operations mode ([#1251](https://github.com/loopingz/webda.io/issues/1251)) ([0405448](https://github.com/loopingz/webda.io/commit/040544895cbee1c4f547404c73bddcc877abb305))
* **async:** only take the known keys of an entry of the operations file ([9384046](https://github.com/loopingz/webda.io/commit/9384046eee5efe3de1a092af05f3eacf9db6e415))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **compiler:** export the actions of an unmarked module for the system only ([34e64a7](https://github.com/loopingz/webda.io/commit/34e64a715ce06a406bb1445df2b69c4c878c04d2))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/async-v4.0.0-rc.1...async-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **async:** do not echo the caller session in launch responses ([dc2b5f7](https://github.com/loopingz/webda.io/commit/dc2b5f7c84d8dbcceb1433fec18dd5a3df7ce556))
* **async:** persist ServiceRunner return values and resolve short service types in loadCapabilities ([402cd72](https://github.com/loopingz/webda.io/commit/402cd72cee54d18664c56283857564adcca19880))
* **core:** resolve short service types when loading capabilities ([303a075](https://github.com/loopingz/webda.io/commit/303a0759527f269d3449d4b07581fcbe21df7fed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.14...async-v4.0.0-rc.1) (2026-11-14)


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
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.13...async-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.12...async-v4.0.0-beta.13) (2026-11-04)


### ⚠ BREAKING CHANGES

* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))


### Bug Fixes

* **async:** enforce HMAC on statusHook and preserve caller identity in async operations ([#1031](https://github.com/loopingz/webda.io/issues/1031)) ([01d8dc9](https://github.com/loopingz/webda.io/commit/01d8dc90a52353fbc7787063a60358d774253b08))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.11...async-v4.0.0-beta.12) (2026-10-22)


### ⚠ BREAKING CHANGES

* **core:** instance actions declaring non-context parameters now receive them instead of the operation context. Take the context with a context-typed parameter or useContext().
* **utils:** @webda/tsc-esm is no longer published. Import its types and helpers from @webda/utils, and createClassDecorator, createPropertyDecorator and createMethodDecorator from @webda/decorators.

### Features

* **core:** model actions receive their typed parameters ([#946](https://github.com/loopingz/webda.io/issues/946), phase 1) ([#955](https://github.com/loopingz/webda.io/issues/955)) ([7e8eebd](https://github.com/loopingz/webda.io/commit/7e8eebd47af7748936272c43869152bf1716b485))


### Bug Fixes

* enable strict mode in async and gcp ([#875](https://github.com/loopingz/webda.io/issues/875)) ([12a6206](https://github.com/loopingz/webda.io/commit/12a6206db1420c510ef96f14b40fce5c6430d850))


### Code Refactoring

* **utils:** merge @webda/tsc-esm into @webda/utils and remove it ([#942](https://github.com/loopingz/webda.io/issues/942)) ([efcf87c](https://github.com/loopingz/webda.io/commit/efcf87c5adb1b697c4cf433545efb09a51459837))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.10...async-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.9...async-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.8...async-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.7...async-v4.0.0-beta.8) (2026-10-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.6...async-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* **iam:** canCallOperation() from @webda/core now returns Promise<boolean> so awaited operation authorizers can run. Callers must await it: a non-awaited Promise is truthy and would allow every operation.

### Features

* **iam:** IAM policies for operations, evaluated with Casbin ([#830](https://github.com/loopingz/webda.io/issues/830)) ([32a84db](https://github.com/loopingz/webda.io/commit/32a84dbbe7b534ecba557fff4c4b6e3ea172ea9b))


### Bug Fixes

* **async:** acknowledge queue events of missing actions ([#828](https://github.com/loopingz/webda.io/issues/828)) ([fb5c345](https://github.com/loopingz/webda.io/commit/fb5c3450c3afeeb658312d1de656f136d706ada6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.5...async-v4.0.0-beta.6) (2026-10-09)


### Features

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

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.4...async-v4.0.0-beta.5) (2026-10-08)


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

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.3...async-v4.0.0-beta.4) (2026-10-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/async-v4.0.0-beta.1...async-v4.0.0-beta.3) (2026-10-05)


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
* remove expose for Store

### Features

* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* **async:** re-enable module and migrate to current core API ([2c38726](https://github.com/loopingz/webda.io/commit/2c3872647144d728b1d7083b9a243660acd0dbf7))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* enhance debug panels ([#759](https://github.com/loopingz/webda.io/issues/759)) ([63e6e0c](https://github.com/loopingz/webda.io/commit/63e6e0c3bd7d72fb06b148c7344eb3021d186ae9))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* operations system — decouple operations from transport ([#753](https://github.com/loopingz/webda.io/issues/753)) ([54f3151](https://github.com/loopingz/webda.io/commit/54f3151686b9115221790e90c3ee723fb0b8c873))
* remove expose for Store ([c8a36b1](https://github.com/loopingz/webda.io/commit/c8a36b19c81b830e9c03195388b402e53f987e6e))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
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

## [4.0.0-beta.1](https://github.com/loopingz/webda.io/compare/async-v3.7.2...async-v4.0.0-beta.1) (2024-08-14)


### Features

* **async:** add errorName to status ([c71a559](https://github.com/loopingz/webda.io/commit/c71a559c9d80560968f8ff92daa359474f7777c5))
* separate WebdaQL module ([69beabb](https://github.com/loopingz/webda.io/commit/69beabb0d1715ab81636338509539ade89c07c6a))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.16.0 to ^4.0.0-beta.1
    * @webda/workout bumped from ^3.2.0 to ^4.0.0-beta.1
  * devDependencies
    * @webda/tsc-esm bumped from ^1.3.0 to ^4.0.0-beta.1

## [3.7.0](https://github.com/loopingz/webda.io/compare/async-v3.6.0...async-v3.7.0) (2024-04-12)


### Features

* update to latest otel ([db00927](https://github.com/loopingz/webda.io/commit/db00927fa3bc442b21aac2a970b0da33b6c845b6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.14.0 to ^3.15.0
    * @webda/workout bumped from ^3.1.3 to ^3.2.0

## [3.6.0](https://github.com/loopingz/webda.io/compare/async-v3.5.3...async-v3.6.0) (2024-02-04)


### Features

* return action on launch ([e39cf50](https://github.com/loopingz/webda.io/commit/e39cf50483857500373e5b48d80d33a8fa8504b4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.2 to ^3.14.0

## [3.5.0](https://github.com/loopingz/webda.io/compare/async-v3.4.1...async-v3.5.0) (2024-01-09)


### Features

* add mutations on graphql ([fa3d647](https://github.com/loopingz/webda.io/commit/fa3d647eea8883ecf20bfd4d947f3f99ad05a0f3))
* add subscription system ([b4f625c](https://github.com/loopingz/webda.io/commit/b4f625c44a306f57c7cc44b3aae805b1e6537c52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.2 to ^3.12.0
    * @webda/workout bumped from ^3.1.1 to ^3.1.2
  * devDependencies
    * @webda/tsc-esm bumped from ^1.1.1 to ^1.2.0

## [3.4.1](https://github.com/loopingz/webda.io/compare/async-v3.4.0...async-v3.4.1) (2023-12-05)


### Bug Fixes

* Action override in subclass ([113f5a6](https://github.com/loopingz/webda.io/commit/113f5a60907f3e6dcea31bf82e0f476fe3b2d085))
* named action execution ([931f4b2](https://github.com/loopingz/webda.io/commit/931f4b2e3362d947fa0ec379a4331b13be2a6db2))
* upload/download util method ([6df18fd](https://github.com/loopingz/webda.io/commit/6df18fd529b2efc8c637e89d67773a0803193b44))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.1 to ^3.11.2

## [3.4.0](https://github.com/loopingz/webda.io/compare/async-v3.3.1...async-v3.4.0) (2023-12-04)


### Features

* allow binaries access by default on AsyncAction ([9d2fad4](https://github.com/loopingz/webda.io/commit/9d2fad4e6abe0858600387d281f07512171b9eb4))


### Bug Fixes

* allow Binaries to define metadata and metadata schema ([2001b1e](https://github.com/loopingz/webda.io/commit/2001b1e9a43b415a25e9e7726e94d351d1749e51))
* remove store reference and use model to retrieve the action ([6ee4f89](https://github.com/loopingz/webda.io/commit/6ee4f89385d864de1f939254fdbadd32b9de2486))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.0 to ^3.11.1

## [3.3.0](https://github.com/loopingz/webda.io/compare/async-v3.2.4...async-v3.3.0) (2023-11-29)


### Features

* add a setModelStore to force model store ([5354f46](https://github.com/loopingz/webda.io/commit/5354f4686fd93f3e573d7b6209f3b38ffce06073))
* add action input validation and openapi definition ([fc0e28c](https://github.com/loopingz/webda.io/commit/fc0e28c30f3ca5866f4accad2ad8be0e2374d2b5))
* async module use AsyncAction model directly ([862d051](https://github.com/loopingz/webda.io/commit/862d0510f0104386459e51f80ef2650f64bdaa67))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.1 to ^3.10.0

## [3.2.3](https://github.com/loopingz/webda.io/compare/async-v3.2.2...async-v3.2.3) (2023-11-18)


### Bug Fixes

* links with __ prefix misplaced with ___ by escapeName ([6a5a8b9](https://github.com/loopingz/webda.io/commit/6a5a8b91ae9e02d65b0a8db6c3647d5108de104f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.8.1 to ^3.9.0

## [3.2.0](https://github.com/loopingz/webda.io/compare/async-v3.1.1...async-v3.2.0) (2023-11-12)


### Features

* add CoreModel listeners system ([977dd9d](https://github.com/loopingz/webda.io/commit/977dd9d8a04f5b3e6d19f09f8755277b26242a18))
* drop node16 as it is EOL ([a6b795a](https://github.com/loopingz/webda.io/commit/a6b795a76e5089a0cf81269c49e00131bc17c1a9))
* RESTDomainService: add the url info retriever on Binaries ([13fe77c](https://github.com/loopingz/webda.io/commit/13fe77ccd0082432ea79ec9b7c32ac261cebeb01))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.6.0 to ^3.7.0
    * @webda/workout bumped from ^3.0.4 to ^3.1.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.6 to ^1.1.0

## [3.1.0](https://github.com/loopingz/webda.io/compare/async-v3.0.10...async-v3.1.0) (2023-10-04)


### Features

* add more cases to transformName for RESTDomainService ([b1071f2](https://github.com/loopingz/webda.io/commit/b1071f20157932ccbd4e0150791300f624a6e25c))


### Bug Fixes

* default toLowerCase for k8s resources name ([aaa0d58](https://github.com/loopingz/webda.io/commit/aaa0d5844f12532d2eb3a5813968a730deb4d4d0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.4.0 to ^3.5.0
    * @webda/workout bumped from ^3.0.3 to ^3.0.4

## [3.0.4](https://github.com/loopingz/webda.io/compare/async-v3.0.3...async-v3.0.4) (2023-06-30)


### Bug Fixes

* add explicit dependencies declaration ([#411](https://github.com/loopingz/webda.io/issues/411)) ([4d8cbae](https://github.com/loopingz/webda.io/commit/4d8cbae4d6d31b62df98832591bc97ca77ae6a69))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.0 to ^3.1.1
    * @webda/workout bumped from ^3.0.1 to ^3.0.2
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.4 to ^1.0.5

## [3.0.3](https://github.com/loopingz/webda.io/compare/async-v3.0.2...async-v3.0.3) (2023-06-30)


### Bug Fixes

* add missing dependencies for pnpm/bazel ([1ec04a3](https://github.com/loopingz/webda.io/commit/1ec04a375998ee7a7a00ea03c30a2960b7778d6b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.0.2 to ^3.1.0
  * devDependencies
    * @webda/tsc-esm bumped from ^1.0.3 to ^1.0.4

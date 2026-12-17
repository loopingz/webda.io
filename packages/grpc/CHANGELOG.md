# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-rc.2...grpc-v4.0.0-rc.3) (2026-12-17)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-rc.1...grpc-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.14...grpc-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** client queries are not HTML-sanitized, their literals are per attribute ([#1081](https://github.com/loopingz/webda.io/issues/1081)) ([83f6be0](https://github.com/loopingz/webda.io/commit/83f6be062cbf954c62e754a5b742181de7b273c0))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.13...grpc-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/core bumped to 4.0.0-beta.14
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.12...grpc-v4.0.0-beta.13) (2026-11-04)


### ⚠ BREAKING CHANGES

* **otel:** @webda/otel no longer honors an incoming traceparent from any caller: list upstream services in trustedTraceSources (default []) or cross-service traces split. traceExporter.sampling now applies to the auto-instrumented HTTP and database spans (ParentBased ratio sampler). The HTTP instrumentation's incoming SERVER spans and the router span are replaced by Webda's SERVER span on every entry point. The Router emits CORS response headers for the origins of the website parameter and the CORS filters; Lambda OPTIONS without Origin no longer gets Access-Control-Max-Age/Allow-Headers. See the Upgrading section of packages/otel/README.md.

### Features

* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **otel:** on-demand web tracing (W3C trace context, X-Webda-Trace token, every entry point) ([#1029](https://github.com/loopingz/webda.io/issues/1029)) ([3d5387b](https://github.com/loopingz/webda.io/commit/3d5387bf5f1a3b505a580637daa83e1a362c23de))


### Bug Fixes

* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.13

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.11...grpc-v4.0.0-beta.12) (2026-10-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.12

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.10...grpc-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11
    * @webda/core bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.9...grpc-v4.0.0-beta.10) (2026-10-15)


### Features

* **auth:** TLS client certificate (mTLS) authentication ([#834](https://github.com/loopingz/webda.io/issues/834)) ([#899](https://github.com/loopingz/webda.io/issues/899)) ([5bf7996](https://github.com/loopingz/webda.io/commit/5bf7996fb9ac76506f8d1f2311f7e4453159e54e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/core bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.8...grpc-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
    * @webda/core bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.7...grpc-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.6...grpc-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* GraphQL now exposes every non-CRUD operation by default (opt out with exposeOperations: []); titled nested input types are renamed <title>Input; the Object scalar no longer JSON-parses string variables; duplicate GraphQL type/field names are startup errors; operations declaring grpc.streaming: "client" | "bidi" now receive an async iterable of messages instead of a collected array.

### Features

* streaming operations on gRPC, WebSocket and GraphQL ([#829](https://github.com/loopingz/webda.io/issues/829)) ([e67bfea](https://github.com/loopingz/webda.io/commit/e67bfea1984e32ad7172e486602cb532369e62f5))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7
    * @webda/core bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.5...grpc-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.4...grpc-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.3...grpc-v4.0.0-beta.4) (2026-10-08)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-beta.1...grpc-v4.0.0-beta.3) (2026-10-05)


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

* add build hooks ([97016bc](https://github.com/loopingz/webda.io/commit/97016bcb9a7becfa87793fa6cc408784487e7e07))
* add grpc module and sample-app webui ([#756](https://github.com/loopingz/webda.io/issues/756)) ([4a7df9a](https://github.com/loopingz/webda.io/commit/4a7df9aacff8ca5e16c57e5fa9f2e2f0dc786e2f))
* blog-system Binary/Binaries demo + e2e suite, with framework fixes ([#771](https://github.com/loopingz/webda.io/issues/771)) ([fe7e187](https://github.com/loopingz/webda.io/commit/fe7e18786744134fb29447a9f139689abbbd4950))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* enhance debug panels ([#759](https://github.com/loopingz/webda.io/issues/759)) ([63e6e0c](https://github.com/loopingz/webda.io/commit/63e6e0c3bd7d72fb06b148c7344eb3021d186ae9))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.3

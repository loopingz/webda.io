# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-rc.2...mcp-v4.0.0-rc.3) (2026-12-26)


### ⚠ BREAKING CHANGES

* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-rc.1...mcp-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))
* **utils,mcp:** resolve the browser entry and declare @webda/utils at runtime ([#1086](https://github.com/loopingz/webda.io/issues/1086)) ([8d10d46](https://github.com/loopingz/webda.io/commit/8d10d46900d0d709a1164520555574d50c3b03c6))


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

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.14...mcp-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** client queries are not HTML-sanitized, their literals are per attribute ([#1081](https://github.com/loopingz/webda.io/issues/1081)) ([83f6be0](https://github.com/loopingz/webda.io/commit/83f6be062cbf954c62e754a5b742181de7b273c0))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.13...mcp-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.12...mcp-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** Add a dry mode for Operations ([#767](https://github.com/loopingz/webda.io/issues/767)) ([#910](https://github.com/loopingz/webda.io/issues/910)) ([1f445d7](https://github.com/loopingz/webda.io/commit/1f445d76002d83f56cbca5ac11e808763f4d58f1))
* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **mcp:** forward allowlisted request headers to the operations a tools/call runs ([#1048](https://github.com/loopingz/webda.io/issues/1048)) ([ae08808](https://github.com/loopingz/webda.io/commit/ae0880835f10ba23510a2c4c9963e781da986e9e)), closes [#1047](https://github.com/loopingz/webda.io/issues/1047)


### Bug Fixes

* **mcp:** bind MCP sessions to authenticated user identity ([#1039](https://github.com/loopingz/webda.io/issues/1039)) ([aed512f](https://github.com/loopingz/webda.io/commit/aed512f02d7a936ecf1faae9cb8cf938a1c9fab2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.12
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.13

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.11...mcp-v4.0.0-beta.12) (2026-10-22)


### Features

* **mcp,oauth:** dynamic client registration, resource-bound tokens and insufficient_scope ([#901](https://github.com/loopingz/webda.io/issues/901)) ([#988](https://github.com/loopingz/webda.io/issues/988)) ([f75c854](https://github.com/loopingz/webda.io/commit/f75c8548791ef77a81bca304e4f5e5f84094b807))


### Bug Fixes

* **mcp:** filter resources/templates/list by Get operation permission ([#958](https://github.com/loopingz/webda.io/issues/958)) ([9a1c09a](https://github.com/loopingz/webda.io/commit/9a1c09a6d455a566c0f28139b15a112140f0c108)), closes [#912](https://github.com/loopingz/webda.io/issues/912)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.12

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.10...mcp-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11
    * @webda/core bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.9...mcp-v4.0.0-beta.10) (2026-10-15)


### Features

* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.8...mcp-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.7...mcp-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.6...mcp-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* GraphQL now exposes every non-CRUD operation by default (opt out with exposeOperations: []); titled nested input types are renamed <title>Input; the Object scalar no longer JSON-parses string variables; duplicate GraphQL type/field names are startup errors; operations declaring grpc.streaming: "client" | "bidi" now receive an async iterable of messages instead of a collected array.
* **iam:** canCallOperation() from @webda/core now returns Promise<boolean> so awaited operation authorizers can run. Callers must await it: a non-awaited Promise is truthy and would allow every operation.

### Features

* **iam:** IAM policies for operations, evaluated with Casbin ([#830](https://github.com/loopingz/webda.io/issues/830)) ([32a84db](https://github.com/loopingz/webda.io/commit/32a84dbbe7b534ecba557fff4c4b6e3ea172ea9b))
* streaming operations on gRPC, WebSocket and GraphQL ([#829](https://github.com/loopingz/webda.io/issues/829)) ([e67bfea](https://github.com/loopingz/webda.io/commit/e67bfea1984e32ad7172e486602cb532369e62f5))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.5...mcp-v4.0.0-beta.6) (2026-10-09)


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

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.4...mcp-v4.0.0-beta.5) (2026-10-08)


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

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.3...mcp-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-beta.1...mcp-v4.0.0-beta.3) (2026-10-05)


### Features

* **mcp:** map model Get/Query operations to MCP resources ([2ddd34b](https://github.com/loopingz/webda.io/commit/2ddd34bdb23738c418cf2daf4f3f35869e9e3754))
* **mcp:** McpService with a Streamable HTTP endpoint and per-user MCP sessions ([d9f30b7](https://github.com/loopingz/webda.io/commit/d9f30b746c1fee94a8816ec0af6234628f9e667d))
* **mcp:** run operations as the caller and convert results to MCP tool results ([363c82f](https://github.com/loopingz/webda.io/commit/363c82ff3dde99810c96dd258d98e4ea1f48e3a2))
* **mcp:** scaffold @webda/mcp with schema inlining and the tool registry ([55a33e5](https://github.com/loopingz/webda.io/commit/55a33e577767d992a482e33414bd09184ae88a11))
* **mcp:** serve MCP tools over stdio with webda mcp --user ([e0896ff](https://github.com/loopingz/webda.io/commit/e0896ff1c5f0f0f9295efeef7a16a8fbf29d5165))
* **mcp:** serve tools and resources through the MCP SDK server ([6830dc0](https://github.com/loopingz/webda.io/commit/6830dc0f0c2e2c9816b58354c50f550e9384b04e))
* **sample-blog-system:** expose the blog over MCP and document @webda/mcp ([cff8244](https://github.com/loopingz/webda.io/commit/cff82447a9a7e9fb6b965b82456d50da8c5d91b1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **mcp:** evict the least recently used MCP session at maxSessions instead of 503 ([b0573c7](https://github.com/loopingz/webda.io/commit/b0573c7f73690b4c1c876bcf2d06b3b90f15704f))
* **mcp:** guard the HTTP endpoint against DNS rebinding, cap MCP sessions, test 401 ([5684bff](https://github.com/loopingz/webda.io/commit/5684bffa35c084d98ebf9b95f27e958fb715c760))
* **mcp:** honor pre-aborted signals and truncate output on a UTF-8 boundary ([78eb3e8](https://github.com/loopingz/webda.io/commit/78eb3e8648251e32441b17f8208b2bec5006680d))
* **mcp:** keep optional wrapped inputs optional and tolerate malformed refs ([345e735](https://github.com/loopingz/webda.io/commit/345e73540b46a78326d7aa834ad99d98d5ddb8b6))
* **mcp:** keep stdout for protocol frames while webda mcp runs ([70574e4](https://github.com/loopingz/webda.io/commit/70574e453be13fcd09319e30420c0af6ae036ea9))
* **mcp:** mask resources/list errors and await progress notifications ([1d80a8e](https://github.com/loopingz/webda.io/commit/1d80a8e9d05fe433260afdf658b0a74220761693))
* **mcp:** parse the request host from the Host/X-Forwarded-Host header ([f399e76](https://github.com/loopingz/webda.io/commit/f399e76893b8e5cd379eb74933cab597dc989b6b))
* **mcp:** stop declaring tool outputSchema, share UTF-8-safe truncation, type-check errors ([0af2ba1](https://github.com/loopingz/webda.io/commit/0af2ba1ed156661dfdccdfd8369ce585df08dabb))
* **mcp:** validate cursor token type, escape only backslash and quote in queryFor, skip Query ops with mcp:false ([31690c2](https://github.com/loopingz/webda.io/commit/31690c29ab7b6ec7e59c667ccef9743f0eff8dc1))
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

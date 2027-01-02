# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-rc.2...sdk-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** export an OpenAPI document that client generators accept ([#1398](https://github.com/loopingz/webda.io/issues/1398))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** a client must send the real parent, not a placeholder. Declare the parent optional where an object may have none; the stored objects without their required parent are not found by the nested routes.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **grpc,sdk:** generate the gRPC clients again with the new `.proto` file. An empty list or map keeps the stored one, unless `update_mask` names it.
* **grpc,aws,core:** an HTTP API or a function URL needs the payload format 1.0, an unknown Lambda event fails the invocation, and a unary gRPC call without a message is `UNIMPLEMENTED`.
* **graphql:** the introspection is off outside the debug mode, a body over 1 MiB is a 413, and a list without `LIMIT` counts for 1,000 objects. Throw a `WebdaError` for a message that the client must read.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** export an OpenAPI document that client generators accept ([#1398](https://github.com/loopingz/webda.io/issues/1398)) ([cd4ecaa](https://github.com/loopingz/webda.io/commit/cd4ecaa36846bd8cdb402bf80b03b6b16864ce8a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sdk:** generate a client in another language with the generator of that language ([#1400](https://github.com/loopingz/webda.io/issues/1400)) ([ea67c17](https://github.com/loopingz/webda.io/commit/ea67c17619f1889498be03c3bbd5188c1e19c9a1))
* **sdk:** upload and download the files of the binary attributes ([#1396](https://github.com/loopingz/webda.io/issues/1396)) ([db786f9](https://github.com/loopingz/webda.io/commit/db786f940465dc073007ba3124e3383e6b669606))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** find an object only under the parents of its nested route, require the parent ([#1327](https://github.com/loopingz/webda.io/issues/1327)) ([79ea4ce](https://github.com/loopingz/webda.io/commit/79ea4ce4f432263340398e2fa3f134c82f3d0970))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **graphql:** bound the work of a request and keep internal errors on the server ([#1348](https://github.com/loopingz/webda.io/issues/1348)) ([6b76d2f](https://github.com/loopingz/webda.io/commit/6b76d2f70a4216e32d4e5be047b96b3a840130b2))
* **graphql:** read through the model operations, with a cross-transport parity test ([#1413](https://github.com/loopingz/webda.io/issues/1413)) ([fc71b1a](https://github.com/loopingz/webda.io/commit/fc71b1a8c04c91b3b55ff9f3c71e9ef37620760d))
* **grpc,aws,core:** never take an interrupted input or an unknown event for a normal request ([#1357](https://github.com/loopingz/webda.io/issues/1357)) ([9c79cc0](https://github.com/loopingz/webda.io/commit/9c79cc0a045fff4f1b2617eedd9503de537805c6))
* **grpc,sdk:** keep the attributes a gRPC client did not send ([#1363](https://github.com/loopingz/webda.io/issues/1363)) ([8e729be](https://github.com/loopingz/webda.io/commit/8e729be87079a4ca530c449517e8945c781e8565))
* **models,core,content-mapper:** constructors, relations and toDTO without a cast, private attributes server-only ([#1433](https://github.com/loopingz/webda.io/issues/1433)) ([76aa1a8](https://github.com/loopingz/webda.io/commit/76aa1a89defac8e283f940bf0a3d951c04b5c1bb))
* **models:** accept the key of the linked object in the items of a list of links ([#1403](https://github.com/loopingz/webda.io/issues/1403)) ([6a3e791](https://github.com/loopingz/webda.io/commit/6a3e791f0c235cd9f2011d53c4ce58335a13ced9)), refs [#1110](https://github.com/loopingz/webda.io/issues/1110)
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/graphql bumped to 4.0.0-rc.3
    * @webda/grpc bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/offline bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-rc.3
    * @webda/grpc bumped to 4.0.0-rc.3
    * @webda/offline bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-rc.1...sdk-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **sdk:** make the body of a parameterless action optional ([b2b25cb](https://github.com/loopingz/webda.io/commit/b2b25cb92a070356b8c97e93bb614f3d84b11995)), closes [#1123](https://github.com/loopingz/webda.io/issues/1123)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/graphql bumped to 4.0.0-rc.2
    * @webda/grpc bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/offline bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-rc.2
    * @webda/grpc bumped to 4.0.0-rc.2
    * @webda/offline bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.7...sdk-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/graphql bumped to 4.0.0-rc.1
    * @webda/grpc bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/offline bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-rc.1
    * @webda/grpc bumped to 4.0.0-rc.1
    * @webda/offline bumped to 4.0.0-rc.1

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.6...sdk-v4.0.0-beta.7) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/graphql bumped to 4.0.0-beta.14
    * @webda/grpc bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/offline bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.14
    * @webda/grpc bumped to 4.0.0-beta.14
    * @webda/offline bumped to 4.0.0-beta.14

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.5...sdk-v4.0.0-beta.6) (2026-11-04)


### ⚠ BREAKING CHANGES

* **otel:** @webda/otel no longer honors an incoming traceparent from any caller: list upstream services in trustedTraceSources (default []) or cross-service traces split. traceExporter.sampling now applies to the auto-instrumented HTTP and database spans (ParentBased ratio sampler). The HTTP instrumentation's incoming SERVER spans and the router span are replaced by Webda's SERVER span on every entry point. The Router emits CORS response headers for the origins of the website parameter and the CORS filters; Lambda OPTIONS without Origin no longer gets Access-Control-Max-Age/Allow-Headers. See the Upgrading section of packages/otel/README.md.
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **compiler,models:** record delete policies on relations ([#982](https://github.com/loopingz/webda.io/issues/982)) ([7cd83af](https://github.com/loopingz/webda.io/commit/7cd83afd16fa5af6b6c5816bbb2f05257362bd89))
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **core:** validate symmetry of model relations and store routing ([#458](https://github.com/loopingz/webda.io/issues/458)) ([#905](https://github.com/loopingz/webda.io/issues/905)) ([3754359](https://github.com/loopingz/webda.io/commit/37543596ca25bbea2a2c1f83d0f438f047b884ec))
* **otel:** on-demand web tracing (W3C trace context, X-Webda-Trace token, every entry point) ([#1029](https://github.com/loopingz/webda.io/issues/1029)) ([3d5387b](https://github.com/loopingz/webda.io/commit/3d5387bf5f1a3b505a580637daa83e1a362c23de))


### Bug Fixes

* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/graphql bumped to 4.0.0-beta.13
    * @webda/grpc bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/offline bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/test bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.13
    * @webda/grpc bumped to 4.0.0-beta.13
    * @webda/offline bumped to 4.0.0-beta.13

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.4...sdk-v4.0.0-beta.5) (2026-10-22)


### ⚠ BREAKING CHANGES

* **core:** instance actions declaring non-context parameters now receive them instead of the operation context. Take the context with a context-typed parameter or useContext().

### Features

* **core:** model actions receive their typed parameters ([#946](https://github.com/loopingz/webda.io/issues/946), phase 1) ([#955](https://github.com/loopingz/webda.io/issues/955)) ([7e8eebd](https://github.com/loopingz/webda.io/commit/7e8eebd47af7748936272c43869152bf1716b485))
* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))
* **sdk:** opt-in query total with a cached total for the next pages ([#968](https://github.com/loopingz/webda.io/issues/968)) ([f764692](https://github.com/loopingz/webda.io/commit/f764692d08a6b99e0c7f34a5518f04fc4d681632))
* **sql-schema:** relational schema plan built from model metadata ([#937](https://github.com/loopingz/webda.io/issues/937)) ([6f50192](https://github.com/loopingz/webda.io/commit/6f5019210a7a3f84bddad061db931c31d98f4524))


### Bug Fixes

* **content-mapper:** record relation aliases, the ModelRelated attribute and [@enum](https://github.com/enum) values ([#940](https://github.com/loopingz/webda.io/issues/940)) ([6e7e701](https://github.com/loopingz/webda.io/commit/6e7e7018343671a1e4a11de0b447bb4a959a997b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/graphql bumped to 4.0.0-beta.12
    * @webda/grpc bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/offline bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/test bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.12
    * @webda/grpc bumped to 4.0.0-beta.12
    * @webda/offline bumped to 4.0.0-beta.12

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.3...sdk-v4.0.0-beta.4) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11
    * @webda/graphql bumped to 4.0.0-beta.11
    * @webda/grpc bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
    * @webda/offline bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.11
    * @webda/grpc bumped to 4.0.0-beta.11
    * @webda/offline bumped to 4.0.0-beta.11

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.2...sdk-v4.0.0-beta.3) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/graphql bumped to 4.0.0-beta.10
    * @webda/grpc bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/offline bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.10
    * @webda/grpc bumped to 4.0.0-beta.10
    * @webda/offline bumped to 4.0.0-beta.10

## [4.0.0-beta.2](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-beta.1...sdk-v4.0.0-beta.2) (2026-10-14)


### Features

* **sdk:** typed frontend SDK over REST, GraphQL, gRPC and offline ([#850](https://github.com/loopingz/webda.io/issues/850)) ([#885](https://github.com/loopingz/webda.io/issues/885)) ([4d68a6a](https://github.com/loopingz/webda.io/commit/4d68a6ade4e5a12c3a836979dd04f5184b172b72))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
    * @webda/graphql bumped to 4.0.0-beta.9
    * @webda/grpc bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
    * @webda/offline bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/graphql bumped to 4.0.0-beta.9
    * @webda/grpc bumped to 4.0.0-beta.9
    * @webda/offline bumped to 4.0.0-beta.9
